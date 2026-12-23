// The child-key detail store reads the state tables once the producer has
// observed each family, and no rows before (src/db/state-child-keys.ts), on a
// real engine (PGlite) holding the state migrations.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import {
  buildChildKeyDetail,
  loadChildKeyDetail,
} from "../src/child-key-detail.ts";
import {
  CHILD_KEYS_HISTORY_ROW_CAP,
  createStateChildKeysStore,
} from "../src/db/state-child-keys.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const k = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const ss58 = (n: number) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(k(n).slice(2), "hex")))!;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const at = (block: number) => T0 + block * 12_000;
const read = (block: number) => ({
  block_number: block,
  block_hash: `0x${"ab".repeat(32)}`,
  block_time: at(block),
  chunk: { index: 0, count: 1 },
});
const U64_HALF = "9223372036854775808";

describe("the state-backed child-keys store", () => {
  let db: PGlite;
  let blocksAsked: unknown[][];
  const run =
    (runner: PGlite | { query: PGlite["query"] }) =>
    async <T>(text: string, values: unknown[] = []) =>
      (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];
  const state = () => ({ query: run(db) });
  /** The chain core, holding every block but 300. */
  const chain = {
    query: async <T>(text: string, values: unknown[] = []) => {
      assert.match(text, /FROM blocks WHERE network_id = 'finney'/);
      blocksAsked.push(values[0] as unknown[]);
      return (values[0] as string[])
        .filter((block) => block !== "300")
        .map((block) => ({ block, ms: String(at(Number(block))) })) as T[];
    },
  };
  const write = (body: unknown) =>
    createPgStateSyncStore(
      {
        read: state(),
        transaction: (callback) =>
          db.transaction((tx) =>
            callback({ query: run(tx as unknown as PGlite) }),
          ),
      },
      { query: async <T>() => [] as T[] },
    ).write(StateSyncSchema.parse(body));
  const store = () => createStateChildKeysStore(state(), chain);

  beforeEach(async () => {
    blocksAsked = [];
    db = new PGlite();
    for (const name of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0089_state_param_scopes.sql",
      "0145_state_history.sql",
    ])
      await db.exec(
        readFileSync(
          new URL(`../migrations/postgres/${name}`, import.meta.url),
          "utf8",
        ),
      );
    await db.exec("SET search_path TO state");
  });

  test("every read answers no rows before its family's first pass", async () => {
    // The app tables these replaced were never written, so no rows is what
    // they served.
    const keys = store();
    for (const method of [
      "takes",
      "pending",
      "threshold",
      "historyByParent",
      "historyByChild",
    ] as const)
      assert.deepEqual(await keys[method](ss58(1)), []);
  });

  test("an address that is not one is refused before anything is read", async () => {
    const keys = store();
    await assert.rejects(
      keys.takes("nope"),
      /Invalid native childkey take identity/,
    );
    await assert.rejects(
      keys.pending("nope"),
      /Invalid native pending child keys identity/,
    );
    await assert.rejects(
      keys.threshold("nope"),
      /Invalid native childkey threshold identity/,
    );
    await assert.rejects(
      keys.historyByParent("nope"),
      /Invalid native child keys history identity/,
    );
    await assert.rejects(
      keys.historyByChild("nope"),
      /Invalid native child keys history identity/,
    );
  });

  test("takes, the pending queue and the threshold carry their pass's stamp", async () => {
    await write({
      family: "takes",
      ...read(10),
      delegates: [{ hotkey: k(1), take: 11796 }],
      childkeys: [
        { hotkey: k(1), netuid: 9, take: 100 },
        { hotkey: k(1), netuid: 3, take: 65535 },
        { hotkey: k(2), netuid: 3, take: 7 },
      ],
    });
    await write({
      family: "child-keys",
      ...read(20),
      children: [],
      pending: [
        {
          parent: k(1),
          netuid: 4,
          child: k(8),
          proportion: U64_HALF,
          cool_down_block: 500,
        },
        {
          parent: k(1),
          netuid: 4,
          child: k(7),
          proportion: "1",
          cool_down_block: 500,
        },
        {
          parent: k(1),
          netuid: 2,
          child: k(9),
          proportion: "0",
          cool_down_block: 60,
        },
        {
          parent: k(2),
          netuid: 2,
          child: k(9),
          proportion: "5",
          cool_down_block: 60,
        },
      ],
    });
    await write({
      family: "childkey-thresholds",
      ...read(30),
      parents: [{ parent: k(1), pending_check: false, suspended: true }],
    });
    const keys = store();
    assert.deepEqual(await keys.takes(ss58(1)), [
      { netuid: 3, take: 65535, captured_at: String(at(10)) },
      { netuid: 9, take: 100, captured_at: String(at(10)) },
    ]);
    const pending = (
      child: number,
      netuid: number,
      proportion: string,
      cool: string,
    ) => ({
      netuid,
      child: ss58(child),
      proportion,
      cool_down_block: cool,
      captured_at: String(at(20)),
    });
    assert.deepEqual(await keys.pending(ss58(1)), [
      pending(9, 2, "0", "60"),
      ...[pending(7, 4, "1", "500"), pending(8, 4, U64_HALF, "500")].sort(
        (a, b) => (a.child < b.child ? -1 : 1),
      ),
    ]);
    assert.deepEqual(await keys.threshold(ss58(1)), [
      { pending_check: false, suspended: true, captured_at: String(at(30)) },
    ]);
    // A parent in neither map holds no row.
    assert.deepEqual(await keys.threshold(ss58(2)), []);
  });

  test("a partial refresh cannot expose new ranges or hide previous ones", async () => {
    const keys = store();
    const passes = (block: number) => {
      const relation = {
        parent: k(1),
        netuid: 4,
        child: k(2),
        proportion: String(block),
      };
      return [
        {
          family: "takes",
          ...read(block),
          delegates: [],
          childkeys: [{ hotkey: k(1), netuid: 4, take: block }],
        },
        {
          family: "child-keys",
          ...read(block),
          children: [relation],
          pending: [{ ...relation, cool_down_block: 500 }],
        },
        {
          family: "childkey-thresholds",
          ...read(block),
          parents: [
            { parent: k(1), pending_check: true, suspended: block > 10 },
          ],
        },
      ];
    };
    const detail = async () => ({
      takes: await keys.takes(ss58(1)),
      pending: await keys.pending(ss58(1)),
      threshold: await keys.threshold(ss58(1)),
      children: await keys.historyByParent(ss58(1)),
      parents: await keys.historyByChild(ss58(2)),
    });
    for (const body of passes(10)) await write(body);
    const previous = await detail();
    for (const body of passes(20))
      await write({ ...body, chunk: { index: 0, count: 2 } });
    assert.deepEqual(await detail(), previous);
    assert.deepEqual(blocksAsked, [["10"], ["10"], ["10"], ["10"]]);

    for (const body of passes(20))
      await write({ ...body, chunk: { index: 1, count: 2 } });
    const latest = await detail();
    assert.equal(latest.takes[0]?.take, 20);
    assert.equal(latest.pending[0]?.proportion, "20");
    assert.equal(latest.threshold[0]?.suspended, true);
    assert.equal(latest.children[0]?.captured_at, String(at(20)));
    assert.deepEqual(latest.parents, latest.children);
  });

  test("the history is one row per change, newest first, with its block's time", async () => {
    const relation = (
      parent: number,
      netuid: number,
      child: number,
      proportion: string,
    ) => ({
      parent: k(parent),
      netuid,
      child: k(child),
      proportion,
    });
    await write({
      family: "child-keys",
      ...read(100),
      children: [
        relation(1, 3, 7, "10"),
        relation(1, 2, 8, "20"),
        relation(5, 3, 7, "1"),
        relation(9, 3, 7, "2"),
      ],
      pending: [],
    });
    // The same relations seen again change nothing.
    await write({
      family: "child-keys",
      ...read(200),
      children: [
        relation(1, 3, 7, "10"),
        relation(1, 2, 8, "20"),
        relation(5, 3, 7, "1"),
        relation(9, 3, 7, "2"),
      ],
      pending: [],
    });
    // A proportion moves, a relation ends; block 300 is not in the core.
    await write({
      family: "child-keys",
      ...read(300),
      children: [
        relation(1, 3, 7, "11"),
        relation(5, 3, 7, "1"),
        relation(9, 3, 7, "2"),
      ],
      pending: [],
    });
    const keys = store();
    const row = (
      parent: number,
      netuid: number,
      child: number,
      proportion: string,
      block: number | null,
    ) => ({
      parent: ss58(parent),
      netuid,
      child: ss58(child),
      proportion,
      captured_at: block === null ? null : String(at(block)),
    });
    assert.deepEqual(await keys.historyByParent(ss58(1)), [
      row(1, 3, 7, "11", null),
      row(1, 2, 8, "20", 100),
      row(1, 3, 7, "10", 100),
    ]);
    assert.deepEqual(await keys.historyByChild(ss58(7)), [
      row(1, 3, 7, "11", null),
      ...[
        row(1, 3, 7, "10", 100),
        row(5, 3, 7, "1", 100),
        row(9, 3, 7, "2", 100),
      ].sort((a, b) => (a.parent < b.parent ? -1 : 1)),
    ]);
    // Each distinct block is asked of the core once.
    assert.deepEqual(blocksAsked[0], ["300", "100"]);
    // No history, no block lookup.
    assert.deepEqual(await keys.historyByChild(ss58(42)), []);
    assert.equal(blocksAsked.length, 2);

    // The children view renders it, the unknown time as null.
    const detail = buildChildKeyDetail({
      takes: [],
      pending: [],
      threshold: [],
      history: await keys.historyByParent(ss58(1)),
    })!;
    assert.equal(detail.history_count, 3);
    assert.equal(
      (detail.history as { captured_at: unknown }[])[0].captured_at,
      null,
    );
    assert.equal(
      (detail.history as { captured_at: unknown }[])[1].captured_at,
      new Date(at(100)).toISOString(),
    );
  });

  test("the history is capped at the store's bound", async () => {
    await write({
      family: "child-keys",
      ...read(99),
      children: Array.from(
        { length: CHILD_KEYS_HISTORY_ROW_CAP + 5 },
        (_, i) => ({
          parent: k(1),
          netuid: i % 65535,
          child: k(1000 + i),
          proportion: "1",
        }),
      ),
      pending: [],
    });
    // Order block numbers numerically before the cap cuts the older rows.
    await write({
      family: "child-keys",
      ...read(100),
      children: [{ parent: k(1), netuid: 4, child: k(2), proportion: "2" }],
      pending: [],
    });
    const rows = await store().historyByParent(ss58(1));
    assert.equal(rows.length, CHILD_KEYS_HISTORY_ROW_CAP);
    assert.equal(rows[0]?.captured_at, String(at(100)));
  });

  test("the routes' loader reads the bound store", async () => {
    await write({
      family: "takes",
      ...read(10),
      delegates: [],
      childkeys: [{ hotkey: k(1), netuid: 1, take: 5 }],
    });
    const env = { CHILD_KEYS_STORE: store() };
    const rows = await loadChildKeyDetail(env, ss58(1), "parents", true);
    assert.deepEqual(rows, {
      takes: [{ netuid: 1, take: 5, captured_at: String(at(10)) }],
      pending: null,
      threshold: null,
      history: [],
    });
  });
});
