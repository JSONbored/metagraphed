// What bounds history posts to the state-sync route (src/state-history.ts):
// a bucket of their own, a few writers at once, and the database's size. The
// real limiter, locks and size are tests/state-history.pg18.ts.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import {
  asHistoryWriter,
  isStateHistory,
  STATE_HISTORY_MEASURE_MS,
  stateHistoryDatabaseBytes,
  stateHistoryLimits,
} from "../src/state-history.ts";
import { handleStateSync } from "../src/state-sync-route.ts";
import type {
  StateSyncQuery,
  StateSyncReceipt,
  StateSyncStore,
} from "../src/state-sync-store.ts";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";

const SECRET = "state-secret";
const HASH = `0x${"ab".repeat(32)}`;
const T0 = Date.UTC(2026, 11, 1, 23, 0, 0);
const read = {
  block_number: 5,
  block_hash: HASH,
  block_time: T0,
  chunk: { index: 0, count: 1 },
};
const LIVE = { family: "takes", ...read, delegates: [], childkeys: [] };
const HISTORY = {
  family: "hotkey-alpha",
  historical: true,
  ...read,
  range: { from: null, to: null },
  subnets: [
    {
      netuid: 1,
      epoch_block: 4,
      hotkeys: [`0x${"01".repeat(32)}`],
      total_alpha: ["7"],
      total_shares: ["7"],
    },
  ],
};
const receipt: StateSyncReceipt = {
  family: "hotkey-alpha",
  block_number: 5,
  chunk: 0,
  applied: true,
  complete: true,
  opened: 0,
  closed: 0,
  written: 1,
};
const storeOf = (
  bytes: () => Promise<number> = async () => 10,
  write: StateSyncStore["write"] = async () => receipt,
): StateSyncStore => ({ databaseBytes: bytes, write });

describe("history's bounds", () => {
  test("a post is history by its mark, or by being a walk family's", () => {
    assert.equal(isStateHistory(HISTORY), true);
    assert.equal(isStateHistory({ family: "subnet-history" }), true);
    assert.equal(isStateHistory({ family: "gamma-network-history" }), true);
    for (const body of [LIVE, { historical: "true" }, null, "x", undefined])
      assert.equal(isStateHistory(body), false);
  });

  test("each setting has a default, and a malformed one is refused by name", () => {
    assert.deepEqual(stateHistoryLimits({}), {
      maxBytes: 800_000_000_000,
      maxWriters: 2,
      postCost: 20,
      postsPerMinute: 300,
    });
    assert.deepEqual(
      stateHistoryLimits({
        STATE_HISTORY_MAX_DATABASE_BYTES: "5",
        STATE_HISTORY_MAX_WRITERS: "4",
        STATE_HISTORY_POSTS_PER_MINUTE: "350",
      }),
      // 350 does not divide the ceiling, so the rate rounds down, never up.
      { maxBytes: 5, maxWriters: 4, postCost: 18, postsPerMinute: 333 },
    );
    for (const [name, value] of [
      ["STATE_HISTORY_MAX_DATABASE_BYTES", "800GB"],
      ["STATE_HISTORY_MAX_WRITERS", "33"],
      ["STATE_HISTORY_MAX_WRITERS", "0"],
      ["STATE_HISTORY_POSTS_PER_MINUTE", "601"],
    ])
      assert.throws(
        () => stateHistoryLimits({ [name]: value }),
        new RegExp(`Invalid setting: ${name}`),
      );
  });

  test("the size is measured once a period however many ask, and a failure is not kept", async () => {
    let measures = 0;
    let broken = false;
    const store = storeOf(async () => {
      measures += 1;
      if (broken) throw new Error("no answer");
      return measures * 100;
    });
    const at = (now: number) => stateHistoryDatabaseBytes(store, now);
    assert.deepEqual(await Promise.all([at(0), at(1), at(2)]), [100, 100, 100]);
    assert.equal(await at(STATE_HISTORY_MEASURE_MS - 1), 100);
    assert.equal(await at(STATE_HISTORY_MEASURE_MS), 200);
    broken = true;
    await assert.rejects(at(3 * STATE_HISTORY_MEASURE_MS), /no answer/);
    broken = false;
    assert.equal(await at(3 * STATE_HISTORY_MEASURE_MS), 400);
    await assert.rejects(
      stateHistoryDatabaseBytes({ write: async () => receipt }, 0),
      /cannot be measured/,
    );
  });

  test("a writer past the share is turned away, and a failed one gives its place back", async () => {
    const store = storeOf();
    let release = () => {};
    const held = asHistoryWriter(
      store,
      1,
      () => new Promise<string>((resolve) => (release = () => resolve("done"))),
    );
    assert.equal(await asHistoryWriter(store, 1, async () => "no"), null);
    release();
    assert.equal(await held, "done");
    await assert.rejects(
      asHistoryWriter(store, 1, async () => {
        throw new Error("write failed");
      }),
      /write failed/,
    );
    assert.equal(await asHistoryWriter(store, 1, async () => "yes"), "yes");
  });
});

describe("the state-sync route holds history to them", () => {
  const post = (body: object, token = SECRET) =>
    new Request("https://api.test/api/v1/internal/state-sync/x", {
      method: "POST",
      headers: {
        "x-state-snapshot-sync-token": token,
        "cf-connecting-ip": "203.0.113.9",
      },
      body: JSON.stringify(body),
    });
  const send = (
    body: { family: string },
    env: object,
    onError?: (error: unknown) => Promise<unknown>,
    token = SECRET,
  ) =>
    handleStateSync(
      post(body, token),
      { STATE_SNAPSHOT_SYNC_SECRET: SECRET, ...env },
      body.family,
      { onError },
    );
  const answer = async (response: Response) => ({
    status: response.status,
    retry: response.headers.get("retry-after"),
    body: (await response.json()) as Record<string, unknown>,
  });

  test("history spends its own bucket and a live post the shared one", async () => {
    const spent: unknown[] = [];
    let open = true;
    const limiter = (name: string) => ({
      limit: async (options: object) => {
        spent.push([name, options]);
        return { success: open };
      },
    });
    const env = {
      STATE_SYNC_STORE: storeOf(),
      INTERNAL_SYNC_RATE_LIMITER: limiter("live"),
      STATE_HISTORY_RATE_LIMITER: limiter("history"),
      STATE_HISTORY_POSTS_PER_MINUTE: "600",
    };
    assert.equal((await send(HISTORY, env)).status, 200);
    assert.equal((await send(LIVE, env)).status, 200);
    open = false;
    const history = await send(HISTORY, env);
    assert.equal(history.headers.get("x-ratelimit-limit"), "600");
    const refused = await answer(history);
    assert.deepEqual(
      [refused.status, refused.retry, refused.body.code],
      [429, "5", "state_history_rate_limited"],
    );
    const live = await answer(await send(LIVE, env));
    assert.deepEqual(
      [live.status, live.retry, live.body.code],
      [429, "60", "internal_sync_rate_limited"],
    );
    // An unverified claim to be history spends the live bucket, unread.
    assert.equal(
      (await send(HISTORY, env, undefined, "wrong")).status,
      429,
      "a refused token is still limited",
    );
    const get = await handleStateSync(
      new Request("https://api.test/", {
        headers: { "x-state-snapshot-sync-token": SECRET },
      }),
      { STATE_SNAPSHOT_SYNC_SECRET: SECRET, ...env },
      "subnets",
    );
    assert.equal(get.status, 429);
    const liveKey = { key: "internal-sync:203.0.113.9" };
    const historyKey = { key: "state-history:203.0.113.9", cost: 10 };
    assert.deepEqual(spent, [
      ["history", historyKey],
      ["live", liveKey],
      ["history", historyKey],
      ["live", liveKey],
      ["live", liveKey],
      ["live", { key: "internal-sync:anonymous" }],
    ]);
  });

  test("past the size, history alone is refused, with a code of its own", async () => {
    const written: string[] = [];
    const store = storeOf(
      async () => 1_001,
      async (body) => {
        written.push(body.family);
        return receipt;
      },
    );
    const env = {
      STATE_SYNC_STORE: store,
      STATE_HISTORY_MAX_DATABASE_BYTES: "1000",
    };
    const full = await answer(await send(HISTORY, env));
    assert.equal(full.status, 507);
    assert.equal(full.body.code, "state_history_storage_full");
    assert.match(String(full.body.error), /1001 bytes, past the 1000/);
    assert.equal((await send(LIVE, env)).status, 200);
    assert.deepEqual(written, ["takes"]);
    // At the size exactly, history still lands.
    assert.equal(
      (
        await send(HISTORY, {
          ...env,
          STATE_HISTORY_MAX_DATABASE_BYTES: "1001",
        })
      ).status,
      200,
    );
  });

  test("a size that cannot be read, or a malformed setting, stops history and not live", async () => {
    const errors: string[] = [];
    const onError = async (error: unknown) => errors.push(String(error));
    const unread = {
      STATE_SYNC_STORE: storeOf(async () => {
        throw new Error("no size");
      }),
    };
    assert.equal((await send(HISTORY, unread, onError)).status, 503);
    assert.equal((await send(LIVE, unread, onError)).status, 200);
    const malformed = {
      STATE_SYNC_STORE: storeOf(),
      STATE_HISTORY_MAX_WRITERS: "many",
    };
    const refused = await answer(await send(HISTORY, malformed, onError));
    assert.deepEqual(
      [refused.status, refused.body.error],
      [503, "state history settings are invalid"],
    );
    assert.equal((await send(LIVE, malformed, onError)).status, 200);
    assert.deepEqual(errors, [
      "Error: no size",
      "TypeError: Invalid setting: STATE_HISTORY_MAX_WRITERS",
    ]);
  });

  test("history past its writers, or behind a live pass, is told to come back", async () => {
    let release = () => {};
    let started = () => {};
    const writing = new Promise<void>((resolve) => (started = resolve));
    const store = storeOf(undefined, (body) => {
      if (body.family === "takes") return Promise.resolve(receipt);
      started();
      return new Promise((resolve) => (release = () => resolve(receipt)));
    });
    const env = { STATE_SYNC_STORE: store, STATE_HISTORY_MAX_WRITERS: "1" };
    const first = send(HISTORY, env);
    await writing;
    const second = await answer(await send(HISTORY, env));
    assert.deepEqual(
      [second.status, second.retry, second.body.code],
      [429, "2", "state_history_busy"],
    );
    assert.equal((await send(LIVE, env)).status, 200);
    release();
    assert.equal((await first).status, 200);

    // The writer's own refusal: the family's lock is a live pass's.
    const locks: unknown[] = [];
    const tx: StateSyncQuery = {
      async query<T>(text: string, values: unknown[] = []) {
        if (text.includes("advisory")) locks.push(values[0]);
        return (
          text.includes("pg_try_advisory") ? [{ locked: false }] : []
        ) as T[];
      },
    };
    const behind = createPgStateSyncStore(
      { read: tx, transaction: (callback) => callback(tx) },
      {
        query: async <T>() =>
          [{ block_hash: HASH.slice(2), produced_ms: String(T0) }] as T[],
      },
    );
    await assert.rejects(
      behind.write(StateSyncSchema.parse(HISTORY)),
      /STATE_SYNC_BUSY: a live hotkey-alpha pass/,
    );
    assert.deepEqual(locks, [74_661_696, 74_660_696]);
    const gaveWay = await answer(
      await send(HISTORY, {
        STATE_SYNC_STORE: storeOf(undefined, (body) => behind.write(body)),
      }),
    );
    assert.deepEqual(
      [gaveWay.status, gaveWay.retry, gaveWay.body.code],
      [429, "2", "state_history_busy"],
    );
  });

  test("the store reads its own database's size", async () => {
    const query: StateSyncQuery = {
      query: async <T>() => [{ bytes: "326000000000" }] as T[],
    };
    const store = createPgStateSyncStore(
      { read: query, transaction: (callback) => callback(query) },
      query,
    );
    assert.equal(await store.databaseBytes?.(), 326_000_000_000);
  });
});
