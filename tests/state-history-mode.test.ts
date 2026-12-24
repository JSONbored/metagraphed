// The walk of older blocks (src/db/state-history.ts, migrations 0145 to 0147)
// on PGlite: the shared cases (tests/helpers/state-history-cases.ts, which
// PostgreSQL 18 runs too), the contract's own refusals, and the names a walk
// and a live pass both number.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, test } from "vitest";
import {
  parseStateHistory,
  STATE_HISTORY_MAX_BONDS,
  STATE_HISTORY_MAX_ROWS,
} from "../schemas-src/state-history.ts";
import { STATE_SYNC_MAX_ROWS } from "../schemas-src/state-sync.ts";
import {
  readStateHistory,
  writeStateHistory,
} from "../src/db/state-history.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { handleStateSync } from "../src/state-sync-route.ts";
import type {
  StateSyncDatabase,
  StateSyncQuery,
} from "../src/state-sync-store.ts";
import {
  chain,
  HISTORY_CASES,
  historyHarness,
  type Harness,
  seedLive,
  STATE_HISTORY_MIGRATIONS,
} from "./helpers/state-history-cases.ts";

const k = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
/** The post a body parses to, or null. */
const postOf = (family: string, value: unknown) => {
  const read = parseStateHistory(family, value);
  return read && "post" in read ? read.post : null;
};

describe("the walk of older blocks (PGlite)", () => {
  let snapshot: Blob | undefined;
  let db: PGlite;
  let h: Harness;

  beforeEach(async () => {
    // The seeded schema is made once and reopened for each case.
    db = snapshot ? new PGlite({ loadDataDir: snapshot }) : new PGlite();
    const run =
      (runner: Pick<PGlite, "query">) =>
      async <T>(text: string, values: unknown[] = []) =>
        (await runner.query(toPositionalPlaceholders(text), values))
          .rows as T[];
    if (!snapshot)
      for (const name of STATE_HISTORY_MIGRATIONS)
        await db.exec(
          readFileSync(
            new URL(`../migrations/postgres/${name}`, import.meta.url),
            "utf8",
          ),
        );
    await db.exec("SET search_path TO state");
    const state: StateSyncDatabase = {
      read: { query: run(db) },
      transaction: (callback) =>
        db.transaction((tx) => callback({ query: run(tx as never) })),
    };
    h = historyHarness(state, run(db));
    if (!snapshot) {
      await seedLive(h);
      snapshot = await db.dumpDataDir("none");
    }
  });

  afterEach(() => db.close());

  for (const [name, run] of HISTORY_CASES) test(name, () => run(h));
});

describe("a history body", () => {
  const segment = { from: 0, to: 100, interval: 10 };
  const chunk = { index: 0, count: 1 };
  const row = {
    coldkey: k(1),
    hotkey: k(2),
    netuid: 1,
    shares: "1",
    valid_from: 0,
    valid_to: 10,
  };
  const body = (over: object = {}) => ({
    family: "stake-shares",
    historical: true,
    segment,
    chunk,
    rows: [row],
    ...over,
  });
  const taken = (family: string, value: unknown) =>
    postOf(family, value) !== null;

  test("parses as its kind, and as nothing when it contradicts itself", () => {
    assert.equal(postOf("stake-shares", body())?.kind, "ranges");
    for (const over of [
      { family: "weights" },
      { historical: false },
      { scope: "System.Account" },
      { segment: { ...segment, to: 0 } },
      { segment: { ...segment, interval: 0 } },
      { chunk: { index: 1, count: 1 } },
      { rows: [{ ...row, valid_to: 0 }] },
      { rows: [{ ...row, valid_to: 101 }] },
      { rows: [{ ...row, valid_to: null }] },
      { rows: Array.from({ length: STATE_HISTORY_MAX_ROWS + 1 }, () => row) },
      { drop: true },
    ])
      assert.equal(taken("stake-shares", body(over)), false);
    for (const value of [null, [], "x"])
      assert.equal(taken("stake-shares", value), false);
    assert.equal(taken("subnets", { ...body(), family: "subnets" }), false);
  });

  test("a storage family names its item, and the lists of a body share one bound", () => {
    const storage = {
      family: "storage-values",
      historical: true,
      segment,
      chunk,
      entries: [],
    };
    assert.equal(taken("storage-values", storage), false);
    const parsed = postOf("storage-values", {
      ...storage,
      scope: "System.Digest",
    });
    assert.equal(parsed && "scope" in parsed && parsed.scope, "System.Digest");
    const take = { hotkey: k(2), take: 1, valid_from: 0, valid_to: 10 };
    const half = STATE_HISTORY_MAX_ROWS / 2 + 1;
    assert.equal(
      taken("takes", {
        family: "takes",
        historical: true,
        segment,
        chunk,
        delegates: Array.from({ length: half }, () => take),
        childkeys: Array.from({ length: half }, () => ({ ...take, netuid: 1 })),
      }),
      false,
    );
  });

  test("a refused body is told the first path and rule it failed, and no value", () => {
    const failed = (family: string, value: unknown) => {
      const read = parseStateHistory(family, value);
      return read && "failed" in read ? read.failed : null;
    };
    assert.equal(failed("stake-shares", body()), null);
    assert.equal(failed("stake-shares", null), "body: expected an object");
    assert.equal(failed("subnets", body()), null);
    assert.match(
      failed(
        "stake-shares",
        body({ rows: [row, { ...row, netuid: 70_123 }] }),
      )!,
      /^rows\.1\.netuid: Too big/,
    );
    assert.equal(
      failed("stake-shares", body({ rows: [row, { ...row, valid_to: 101 }] })),
      "rows.1: a row's range is inside its segment",
    );
    const take = { hotkey: k(2), take: 1, valid_from: 0, valid_to: 10 };
    assert.equal(
      failed("takes", {
        family: "takes",
        historical: true,
        segment,
        chunk,
        delegates: Array.from({ length: STATE_HISTORY_MAX_ROWS }, () => take),
        childkeys: [{ ...take, netuid: 1 }],
      }),
      `body: the lists hold at most ${STATE_HISTORY_MAX_ROWS} rows together`,
    );
    assert.equal(
      failed("stake-shares", body({ "sent by mistake": "a secret" })),
      "body: Unrecognized key",
    );
    // A key the producer read from the chain is no field's name.
    assert.match(
      failed("subnet-values", {
        family: "subnet-values",
        historical: true,
        block_number: 1,
        block_hash: k(1),
        block_time: 1_700_000_000_000,
        subnets: [{ netuid: 1, epoch_block: 1, values: { "a b": 1 } }],
      })!,
      /^subnets\.0\.values\.\?: /,
    );
  });

  test("an index's older bonds may pass a live pass's bound", async () => {
    const lists = (count: number, uids = count) => ({
      uids: new Array(uids).fill(4_095),
      targets: new Array(count).fill(4_095),
      bonds: new Array(count).fill(65_535),
    });
    const bonds = (over: object, subnet: object) => ({
      family: "bonds",
      block_number: 1,
      block_hash: k(1),
      block_time: 1_700_000_000_000,
      ...over,
      subnets: [{ netuid_index: 1, epoch_block: 1, ...subnet }],
    });
    const history = { historical: true };
    const live = (subnet: object) => bonds({ chunk }, subnet);
    assert.equal(
      postOf("bonds", bonds(history, lists(STATE_HISTORY_MAX_BONDS)))?.kind,
      "epochs",
    );
    const refused = async (body: object) => {
      const secret = "s";
      const response = await handleStateSync(
        new Request("https://api.test/x", {
          method: "POST",
          headers: { "x-state-snapshot-sync-token": secret },
          body: JSON.stringify(body),
        }),
        { STATE_SNAPSHOT_SYNC_SECRET: secret },
        "bonds",
      );
      assert.equal(response.status, 400);
      return ((await response.json()) as { error: string }).error;
    };
    const long = STATE_HISTORY_MAX_BONDS + 1;
    assert.match(
      await refused(
        bonds(history, {
          uids: new Array(long).fill(1),
          targets: [],
          bonds: [],
        }),
      ),
      new RegExp(
        `complete bonds chunk \\(subnets\\.0\\.uids: .*${STATE_HISTORY_MAX_BONDS}`,
      ),
    );
    assert.match(
      await refused(bonds(history, lists(2, 1))),
      /complete bonds chunk \(subnets\.0: the lists align\)/,
    );
    // The live pass keeps its own bound.
    assert.match(
      await refused(live(lists(STATE_SYNC_MAX_ROWS + 1))),
      new RegExp(
        `complete bonds chunk \\(subnets\\.0\\.uids: .*${STATE_SYNC_MAX_ROWS}`,
      ),
    );
  });

  test("block roots are read at every block", () => {
    const roots = {
      family: "block-roots",
      historical: true,
      chunk,
      rows: [[0, k(1), k(2), k(3)]],
    };
    const every = { from: 0, to: 1, interval: 1 };
    assert.equal(
      postOf("block-roots", { ...roots, segment: every })?.kind,
      "roots",
    );
    assert.equal(
      taken("block-roots", { ...roots, segment: { ...every, interval: 2 } }),
      false,
    );
  });

  test("contract state is read at every block and stays within its segment", () => {
    const account = `0x${"11".repeat(20)}`;
    const body = {
      family: "contract-state",
      historical: true,
      segment: { from: 10, to: 20, interval: 1 },
      chunk,
      codes: [{ hash: k(1), code: "0x6000", block_number: 10 }],
      assignments: [
        { account, code_hash: k(1), block_number: 10 },
        { account, code_hash: null, block_number: 19 },
      ],
      storage: [
        { account, slot: k(2), block_number: 10, value: "0x01" },
        { account, slot: k(2), block_number: 19, value: "0x" },
      ],
    };
    assert.equal(postOf("contract-state", body)?.kind, "contracts");
    assert.equal(
      postOf("contract-state", {
        ...body,
        codes: [
          body.codes[0],
          { hash: k(1), code: "0x6000", block_number: 11 },
        ],
      })?.kind,
      "contracts",
    );
    for (const over of [
      { segment: { from: 10, to: 20, interval: 2 } },
      { codes: [{ hash: k(1), code: "0x0", block_number: 10 }] },
      { storage: [{ account, slot: k(2), block_number: 20, value: "0x" }] },
      { assignments: [{ account, code_hash: k(2), block_number: 9 }] },
      {
        codes: [
          { hash: k(1), code: "0x6000", block_number: 10 },
          { hash: k(1), code: "0x6001", block_number: 11 },
        ],
      },
    ])
      assert.equal(taken("contract-state", { ...body, ...over }), false);
  });
});

describe("what a walk shares with a live pass", () => {
  const post = postOf("chain-params", {
    family: "chain-params",
    historical: true,
    segment: { from: 0, to: 100, interval: 10 },
    chunk: { index: 0, count: 1 },
    rows: [
      { name: "old_knob", kind: "u16", value: "1", valid_from: 0, valid_to: 5 },
    ],
  })!;

  test("a name to number gives way to a live pass that is numbering", async () => {
    const tx: StateSyncQuery = {
      async query<T>(text: string) {
        if (text.includes("FROM history_floors"))
          return [{ floor: "100", complete_from: "100" }] as T[];
        if (text.includes("pg_try_advisory")) return [{ locked: false }] as T[];
        if (text.includes("family = 'subnets'"))
          return [{ block: 1_000 }] as T[];
        return [] as T[];
      },
    };
    await assert.rejects(
      writeStateHistory(
        { read: tx, transaction: (callback) => callback(tx) },
        chain,
        post,
      ),
      /STATE_SYNC_BUSY: a live pass is naming/,
    );
  });

  test("the reads know their families, and the route its store", async () => {
    const none: StateSyncQuery = { query: async <T>() => [] as T[] };
    assert.equal(
      await readStateHistory(
        { read: none, transaction: (callback) => callback(none) },
        chain,
        "balances",
        "",
        -1,
      ),
      null,
    );
    const secret = "s";
    const ask = (store: unknown, init: RequestInit = {}) =>
      handleStateSync(
        new Request("https://api.test/x", {
          ...init,
          headers: { "x-state-snapshot-sync-token": secret },
        }),
        { STATE_SNAPSHOT_SYNC_SECRET: secret, STATE_SYNC_STORE: store },
        "chain-params",
      );
    const live = { write: async () => ({}), databaseBytes: async () => 1 };
    assert.equal((await ask(live)).status, 503);
    assert.equal(
      (
        await ask({
          ...live,
          history: async () => {
            throw new Error("pool is full");
          },
        })
      ).status,
      503,
    );
    const body = JSON.stringify({
      family: "chain-params",
      historical: true,
      segment: { from: 0, to: 100, interval: 10 },
      chunk: { index: 0, count: 1 },
      rows: [],
    });
    assert.equal((await ask(live, { method: "POST", body })).status, 503);
    // The registrations are a path of their own, and only read.
    const registrations = (store: unknown, method = "GET") =>
      handleStateSync(
        new Request("https://api.test/x", {
          method,
          headers: { "x-state-snapshot-sync-token": secret },
        }),
        { STATE_SNAPSHOT_SYNC_SECRET: secret, STATE_SYNC_STORE: store },
        "subnet-registrations",
      );
    assert.equal((await registrations(live)).status, 503);
    assert.equal((await registrations({})).status, 503);
    assert.equal((await registrations(live, "POST")).status, 404);
  });
});
