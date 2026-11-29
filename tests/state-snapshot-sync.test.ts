import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  STATE_SNAPSHOT_MAX_BYTES,
  handleStateSnapshotSync,
  stateSnapshotFamily,
} from "../src/state-snapshot-sync.ts";
import { createPgStateSnapshotStore } from "../src/pg-state-snapshot.ts";
import { STATE_SNAPSHOT_STALE } from "../src/state-snapshot-store.ts";
import { StateSnapshotSchema } from "../schemas-src/state-snapshot.ts";
import type { StateSnapshot } from "../schemas-src/state-snapshot.ts";
import type { PgTransaction } from "../src/pg-pool.ts";

const SECRET = "s".repeat(64);
const A = "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9";
const B = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
const READ = {
  block_number: 9_612_400,
  block_hash: `0x${"ab".repeat(32)}`,
  captured_at: 1_795_952_000_000,
};
const proxies = {
  family: "proxies",
  ...READ,
  rows: [
    {
      delegator: A,
      delegate: B,
      proxy_type: "Staking",
      delay: 0,
      deposit: "1",
    },
  ],
};
const coldkeySwaps = {
  family: "coldkey-swaps",
  ...READ,
  policy: { announcement_delay: 7200, reannouncement_delay: 36000 },
  announcements: [
    {
      coldkey: A,
      new_coldkey: B,
      announcement_hash: `0x${"cd".repeat(32)}`,
      execute_at: 9_620_000,
      disputed: false,
      disputed_at: null,
      policy_snapshot: true,
    },
  ],
  successors: [
    { key: A, kind: "coldkey", netuid: null, successor: B, root: null },
    { key: B, kind: "hotkey", netuid: 7, successor: null, root: A },
  ],
};

function post(
  family: string,
  body: unknown,
  headers: Record<string, string> = { "x-state-snapshot-sync-token": SECRET },
) {
  return new Request(
    `https://api.metagraph.sh/api/v1/internal/state-snapshot-sync/${family}`,
    { method: "POST", headers, body: JSON.stringify(body) },
  );
}

function recordingStore() {
  const written: StateSnapshot[] = [];
  return {
    written,
    store: {
      async replace(snapshot: StateSnapshot) {
        written.push(snapshot);
        return {
          family: snapshot.family,
          block_number: snapshot.block_number,
          rows: { proxies: 1 },
        };
      },
    },
  };
}

describe("POST /api/v1/internal/state-snapshot-sync/{family}", () => {
  test("names its family from the path, and only its own paths", () => {
    assert.equal(
      stateSnapshotFamily("/api/v1/internal/state-snapshot-sync/proxies"),
      "proxies",
    );
    assert.equal(stateSnapshotFamily("/api/v1/internal/proxies-sync"), null);
    assert.equal(
      stateSnapshotFamily("/api/v1/internal/state-snapshot-sync/a/b"),
      null,
    );
  });

  test("writes a complete snapshot through the store and returns its receipt", async () => {
    const { written, store } = recordingStore();
    const res = await handleStateSnapshotSync(
      post("proxies", proxies),
      { STATE_SNAPSHOT_SYNC_SECRET: SECRET, STATE_SNAPSHOT_STORE: store },
      "proxies",
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      family: "proxies",
      block_number: READ.block_number,
      rows: { proxies: 1 },
    });
    assert.equal(written.length, 1);
    assert.deepEqual(written[0], proxies);
  });

  test("refuses an unknown family, a missing secret and a wrong token", async () => {
    const { written, store } = recordingStore();
    const env = {
      STATE_SNAPSHOT_SYNC_SECRET: SECRET,
      STATE_SNAPSHOT_STORE: store,
    };
    assert.equal(
      (await handleStateSnapshotSync(post("nope", proxies), env, "nope"))
        .status,
      404,
    );
    assert.equal(
      (
        await handleStateSnapshotSync(
          post("proxies", proxies),
          { STATE_SNAPSHOT_STORE: store },
          "proxies",
        )
      ).status,
      503,
    );
    const wrong = post("proxies", proxies, {
      "x-state-snapshot-sync-token": "t".repeat(64),
    });
    assert.equal(
      (await handleStateSnapshotSync(wrong, env, "proxies")).status,
      401,
    );
    assert.equal(written.length, 0);
  });

  test("refuses an oversized, unparseable, mismatched or invalid body", async () => {
    const { written, store } = recordingStore();
    const env = {
      STATE_SNAPSHOT_SYNC_SECRET: SECRET,
      STATE_SNAPSHOT_STORE: store,
    };
    const big = new Request(
      "https://api.metagraph.sh/api/v1/internal/state-snapshot-sync/proxies",
      {
        method: "POST",
        headers: {
          "x-state-snapshot-sync-token": SECRET,
          "content-length": String(STATE_SNAPSHOT_MAX_BYTES + 1),
        },
        body: "{}",
      },
    );
    assert.equal(
      (await handleStateSnapshotSync(big, env, "proxies")).status,
      413,
    );
    const garbage = new Request(
      "https://api.metagraph.sh/api/v1/internal/state-snapshot-sync/proxies",
      {
        method: "POST",
        headers: { "x-state-snapshot-sync-token": SECRET },
        body: "{",
      },
    );
    assert.equal(
      (await handleStateSnapshotSync(garbage, env, "proxies")).status,
      400,
    );
    // A coldkey-swaps body posted to the proxies path.
    assert.equal(
      (
        await handleStateSnapshotSync(
          post("proxies", coldkeySwaps),
          env,
          "proxies",
        )
      ).status,
      400,
    );
    const badAddress = {
      ...proxies,
      rows: [{ ...proxies.rows[0], delegate: "not-an-address" }],
    };
    assert.equal(
      (
        await handleStateSnapshotSync(
          post("proxies", badAddress),
          env,
          "proxies",
        )
      ).status,
      400,
    );
    assert.equal(written.length, 0);
  });

  test("a read older than the stored one answers 409, unreported", async () => {
    const errors: unknown[] = [];
    const res = await handleStateSnapshotSync(
      post("proxies", proxies),
      {
        STATE_SNAPSHOT_SYNC_SECRET: SECRET,
        STATE_SNAPSHOT_STORE: {
          async replace() {
            throw new Error(
              `${STATE_SNAPSHOT_STALE}: proxies holds a newer read`,
            );
          },
        },
      },
      "proxies",
      { onError: async (error) => errors.push(error) },
    );
    assert.equal(res.status, 409);
    assert.equal(errors.length, 0);
  });

  test("an empty read of a family that is never empty is refused", () => {
    assert.equal(
      StateSnapshotSchema.safeParse({ ...proxies, rows: [] }).success,
      false,
    );
  });

  test("a store that fails answers 503 and reports the error", async () => {
    const errors: unknown[] = [];
    const res = await handleStateSnapshotSync(
      post("proxies", proxies),
      {
        STATE_SNAPSHOT_SYNC_SECRET: SECRET,
        STATE_SNAPSHOT_STORE: {
          async replace() {
            throw new Error("down");
          },
        },
      },
      "proxies",
      { onError: async (error) => errors.push(error) },
    );
    assert.equal(res.status, 503);
    assert.equal(errors.length, 1);
    assert.equal(
      (
        await handleStateSnapshotSync(
          post("proxies", proxies),
          { STATE_SNAPSHOT_SYNC_SECRET: SECRET },
          "proxies",
        )
      ).status,
      503,
    );
  });
});

describe("the state snapshot schema", () => {
  test("a lineage row's netuid follows its plane, and it names a successor or root", () => {
    assert.ok(StateSnapshotSchema.safeParse(coldkeySwaps).success);
    const plane = structuredClone(coldkeySwaps);
    plane.successors[0]!.netuid = 3 as unknown as null;
    assert.equal(StateSnapshotSchema.safeParse(plane).success, false);
    const empty = structuredClone(coldkeySwaps);
    empty.successors[1]!.root = null as unknown as string;
    assert.equal(StateSnapshotSchema.safeParse(empty).success, false);
  });
});

/** A transaction runner that records each statement and answers the newest
 * capture its table holds. */
function runtime(held: number | null) {
  const statements: [string, unknown[]][] = [];
  const tx: PgTransaction = {
    async run(text: string, values: unknown[] = []) {
      statements.push([text, values]);
      return { changes: 1 };
    },
    async first<Row>(text: string, values: unknown[] = []) {
      statements.push([text, values]);
      return { newest: held === null ? null : String(held) } as Row;
    },
    async query<Row>() {
      return [] as Row[];
    },
  };
  return {
    statements,
    transaction: async <T>(callback: (t: PgTransaction) => Promise<T>) =>
      callback(tx),
  };
}

describe("the PostgreSQL state snapshot store", () => {
  test("replaces a family's table under its lock in one pass", async () => {
    const run = runtime(READ.captured_at - 1);
    const receipt = await createPgStateSnapshotStore(run).replace(
      StateSnapshotSchema.parse(proxies),
    );
    assert.deepEqual(receipt, {
      family: "proxies",
      block_number: READ.block_number,
      rows: { proxies: 1 },
    });
    const [lock, newest, deleted, inserted] = run.statements;
    assert.match(lock![0], /pg_advisory_xact_lock/);
    assert.deepEqual(lock![1], ["state-snapshot:proxies"]);
    assert.match(newest![0], /max\(captured_at\).*FROM app\.proxies/);
    assert.equal(deleted![0], "DELETE FROM app.proxies");
    assert.match(inserted![0], /^INSERT INTO app\.proxies \(delegator,/);
    assert.equal(inserted![1][0], READ.captured_at);
    assert.deepEqual(JSON.parse(inserted![1][1] as string), proxies.rows);
  });

  test("the coldkey-swaps family writes its policy row and both planes", async () => {
    const run = runtime(null);
    const receipt = await createPgStateSnapshotStore(run).replace(
      StateSnapshotSchema.parse(coldkeySwaps),
    );
    assert.deepEqual(receipt.rows, {
      coldkey_swap_announcements: 1,
      key_successors: 2,
      coldkey_swap_policy: 1,
    });
    const texts = run.statements.map(([text]) => text);
    assert.ok(
      texts.some((t) => t.startsWith("INSERT INTO app.coldkey_swap_policy")),
    );
    assert.ok(texts.includes("DELETE FROM app.coldkey_swap_announcements"));
    assert.ok(texts.includes("DELETE FROM app.key_successors"));
  });

  test("a capture-series family appends its pass and prunes past its retention", async () => {
    const run = runtime(READ.captured_at - 1);
    const swap = {
      family: "swap",
      ...READ,
      rows: [
        {
          netuid: 7,
          tao_reservoir: "1000",
          alpha_reservoir: "2000",
          fee_rate: 33,
        },
      ],
    };
    const receipt = await createPgStateSnapshotStore(run).replace(
      StateSnapshotSchema.parse(swap),
    );
    assert.deepEqual(receipt.rows, { swap_balancer: 1 });
    const texts = run.statements.map(([text]) => text);
    assert.ok(!texts.includes("DELETE FROM app.swap_balancer"));
    const inserted = run.statements.find(([text]) =>
      text.startsWith("INSERT INTO app.swap_balancer"),
    )!;
    assert.match(inserted[0], /ON CONFLICT DO NOTHING$/);
    const pruned = run.statements.find(([text]) =>
      text.startsWith("DELETE FROM app.swap_balancer WHERE captured_at < ?"),
    )!;
    assert.equal(pruned[1][0], READ.captured_at - 30 * 86_400_000);
    assert.ok(
      StateSnapshotSchema.safeParse({
        family: "alpha-assets",
        ...READ,
        rows: [{ netuid: 7, total_issuance: "5", burned: "1", recycled: null }],
      }).success,
    );
  });

  test("a read older than the one held is refused, writing nothing", async () => {
    const run = runtime(READ.captured_at + 1);
    await assert.rejects(
      createPgStateSnapshotStore(run).replace(
        StateSnapshotSchema.parse(proxies),
      ),
      new RegExp(STATE_SNAPSHOT_STALE),
    );
    assert.ok(run.statements.every(([text]) => !/^(DELETE|INSERT)/.test(text)));
  });
});
