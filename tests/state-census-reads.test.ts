// The locks, alpha-dividends and mechanisms stores read from the state
// schema's census once the producer observed it, and from the app tables
// before (src/db/state-census-reads.ts), on a real engine (PGlite).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import { loadAccountLocks } from "../src/account-locks.ts";
import { loadEmissionChanges } from "../src/emission-gate-changes.ts";
import { selectedEmissionChangesStateStore } from "../src/emission-changes-state-store.ts";
import {
  createStateAccountLocksStore,
  createStateEmissionChangesStore,
  createStateSubnetAlphaDividendsStore,
  createStateSubnetMechanismsStore,
} from "../src/db/state-census-reads.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const k = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const ss58 = (n: number) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(k(n).slice(2), "hex")))!;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const read = (block: number) => ({
  block_number: block,
  block_hash: `0x${"ab".repeat(32)}`,
  block_time: T0 + block * 12_000,
  chunk: { index: 0, count: 1 },
});
const fallback = <T>(label: string) => ({
  rows: async () => [label] as unknown as T[],
});

describe("the census-backed stores", () => {
  let db: PGlite;
  const run =
    (runner: PGlite | { query: PGlite["query"] }) =>
    async <T>(text: string, values: unknown[] = []) =>
      (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];
  const state = () => ({ query: run(db) });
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

  beforeEach(async () => {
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

  test("locks answer no rows until the first pass, then from the state", async () => {
    // The app table these replaced was never written: no rows is what it
    // served, and the identity bound it enforced still refuses first.
    const store = createStateAccountLocksStore(state());
    assert.deepEqual(await store.rows(ss58(1)), []);
    // No census pass yet: nothing dates an empty answer.
    assert.equal(await store.capturedAt!(), null);
    await assert.rejects(
      store.rows("not-an-address"),
      /Invalid native account locks identity/,
    );
    const lock = { locked_mass: "5", conviction: "1", last_update: 7 };
    await write({
      family: "stake-locks",
      ...read(100),
      locks: [
        { coldkey: k(1), netuid: 3, hotkey: k(9), ...lock },
        { coldkey: k(1), netuid: 3, hotkey: k(7), ...lock },
        {
          coldkey: k(1),
          netuid: 2,
          hotkey: k(8),
          ...lock,
          locked_mass: "9223372036854775807",
        },
        { coldkey: k(2), netuid: 2, hotkey: k(8), ...lock },
      ],
      hotkey_locks: [],
      decaying: [],
    });
    const at = String(T0 + 100 * 12_000);
    assert.deepEqual(await store.rows(ss58(1)), [
      {
        hotkey: ss58(8),
        netuid: 2,
        kind: "Lock",
        amount: "9223372036854775807",
        maturity_block: null,
        captured_at: at,
      },
      ...[ss58(7), ss58(9)].sort().map((hotkey) => ({
        hotkey,
        netuid: 3,
        kind: "Lock",
        amount: "5",
        maturity_block: null,
        captured_at: at,
      })),
    ]);
    // The pass read every lock: an account it found none for is measured,
    // and the pass's block time dates it.
    assert.equal(await store.capturedAt!(), at);
    assert.deepEqual(await store.rows(ss58(3)), []);
    await assert.rejects(
      store.rows("not-an-address"),
      /Invalid native account locks identity/,
    );
  });

  test("a partial lock refresh cannot change a measured balance or zero", async () => {
    let calls = 0;
    const store = createStateAccountLocksStore({
      query: async <T>(text: string, values?: unknown[]) => {
        calls++;
        return run(db)<T>(text, values);
      },
    });
    const load = (n: number) =>
      loadAccountLocks({ ACCOUNT_LOCKS_STORE: store }, ss58(n));
    const pass = (block: number, owner: number) => ({
      family: "stake-locks",
      ...read(block),
      locks: [
        {
          coldkey: k(owner),
          netuid: 3,
          hotkey: k(9),
          locked_mass: "5",
          conviction: "1",
          last_update: 7,
        },
      ],
      hotkey_locks: [],
      decaying: [],
    });
    await write(pass(100, 1));
    const initial = await load(1);
    assert.equal(initial?.rows[0]?.amount, "5");
    assert.equal(initial?.captured_at, String(read(100).block_time));

    const next = pass(200, 2);
    await write({ ...next, chunk: { index: 0, count: 2 } });
    assert.deepEqual(await load(1), initial);
    assert.deepEqual(await load(2), {
      rows: [],
      captured_at: String(read(100).block_time),
    });

    await write({ ...next, chunk: { index: 1, count: 2 } });
    assert.deepEqual(await load(1), {
      rows: [],
      captured_at: String(read(200).block_time),
    });
    assert.equal((await load(2))?.rows[0]?.amount, "5");
    assert.equal(calls, 5, "one snapshot per load, including empty results");
  });

  test("alpha dividends join both items by hotkey, largest first", async () => {
    const store = createStateSubnetAlphaDividendsStore(
      state(),
      fallback("old"),
    );
    assert.deepEqual(await store.rows(1), ["old"]);
    await assert.rejects(
      store.rows(70_000),
      /Invalid native subnet alpha dividends identity/,
    );
    const body = (block: number, epoch: number, alpha: string[]) => ({
      family: "subnet-accounts",
      ...read(block),
      range: { from: null, to: null },
      subnets: [
        {
          netuid: 1,
          epoch_block: epoch,
          items: [
            {
              name: "alpha_dividends_per_subnet",
              kind: "alpha",
              accounts: [k(3), k(4), k(5)],
              values: alpha,
            },
            {
              name: "root_alpha_dividends_per_subnet",
              kind: "alpha",
              accounts: [k(3), k(6)],
              values: ["7", "8"],
            },
          ],
        },
      ],
    });
    await write(body(100, 90, ["1", "1", "1"]));
    await write(body(200, 190, ["900", "12500", "900"]));
    // A pass holding only the alpha item: hotkey 3's root value stays older.
    await write({
      family: "subnet-accounts",
      ...read(300),
      range: { from: null, to: null },
      subnets: [
        {
          netuid: 1,
          epoch_block: 290,
          items: [
            {
              name: "alpha_dividends_per_subnet",
              kind: "alpha",
              accounts: [k(3), k(4), k(5)],
              values: ["900", "12500", "900"],
            },
          ],
        },
      ],
    });
    const rows = await store.rows(1);
    assert.deepEqual(
      rows.map((row) => [row.hotkey, row.alpha_divs, row.root_alpha_divs]),
      [
        [ss58(4), "12500", null],
        ...[
          [ss58(3), "900", "7"],
          [ss58(5), "900", null],
        ].sort((a, b) => ((a[0] as string) < (b[0] as string) ? -1 : 1)),
        [ss58(6), null, "8"],
      ],
    );
    assert.equal(rows[0].captured_at, String(T0 + 300 * 12_000));
    assert.equal(
      rows.find((row) => row.hotkey === ss58(3))?.captured_at,
      String(T0 + 300 * 12_000),
    );
    assert.deepEqual(await store.rows(2), []);

    const next = body(400, 390, ["5", "10", "15"]);
    await write({
      ...next,
      range: { from: null, to: 1 },
      chunk: { index: 0, count: 2 },
    });
    assert.deepEqual(await store.rows(1), rows);
    await write({
      ...next,
      range: { from: 2, to: null },
      subnets: [],
      chunk: { index: 1, count: 2 },
    });
    assert.equal((await store.rows(1))[0].alpha_divs, "15");
  });

  test("mechanisms come from the subnet's record with the runtime's defaults", async () => {
    const store = createStateSubnetMechanismsStore(state(), fallback("old"));
    assert.deepEqual(await store.rows(1), ["old"]);
    await assert.rejects(
      store.rows(-1),
      /Invalid native subnet mechanisms identity/,
    );
    await write({
      family: "subnet-values",
      ...read(100),
      range: { from: null, to: null },
      subnets: [
        {
          netuid: 1,
          epoch_block: 90,
          values: {
            mechanism_count_current: "2",
            mechanism_emission_split: ["16384", "49151"],
            subnet_epoch_consensus: "Null",
          },
        },
        { netuid: 2, epoch_block: 90, values: {} },
        {
          netuid: 3,
          epoch_block: 90,
          values: { mechanism_count_current: "0" },
        },
        {
          netuid: 4,
          epoch_block: 90,
          values: { mechanism_count_current: "17" },
        },
        {
          netuid: 5,
          epoch_block: 90,
          values: { mechanism_count_current: "1.5" },
        },
      ],
    });
    const at = String(T0 + 100 * 12_000);
    assert.deepEqual(await store.rows(1), [
      {
        mechid: 0,
        emission_split: 16384 / 65535,
        consensus_mode: "null",
        captured_at: at,
      },
      {
        mechid: 1,
        emission_split: 49151 / 65535,
        consensus_mode: "null",
        captured_at: at,
      },
    ]);
    assert.deepEqual(await store.rows(2), [
      { mechid: 0, emission_split: 1, consensus_mode: "yuma", captured_at: at },
    ]);
    assert.deepEqual(await store.rows(3), []);
    assert.deepEqual(await store.rows(4), []);
    assert.deepEqual(await store.rows(5), []);
    assert.deepEqual(await store.rows(6), []);

    // A changed count can overwrite the current record in the same epoch.
    const next = { family: "subnet-values", ...read(110) };
    await write({
      ...next,
      range: { from: null, to: 1 },
      chunk: { index: 0, count: 2 },
      subnets: [
        {
          netuid: 1,
          epoch_block: 90,
          values: {
            mechanism_count_current: "16",
            mechanism_emission_split: [65535],
          },
        },
      ],
    });
    assert.deepEqual(await store.rows(1), []);
    assert.equal((await store.rows(2)).length, 1);
    await write({
      ...next,
      range: { from: 2, to: null },
      chunk: { index: 1, count: 2 },
      subnets: [],
    });
    const updated = await store.rows(1);
    assert.equal(updated.length, 16);
    assert.equal(updated[0].emission_split, 1 / 16);
  });
});

describe("emission changes from the state schema", () => {
  test("parameter and subnet changes read back from the census", async () => {
    const db = new PGlite();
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
    const run =
      (runner: PGlite | { query: PGlite["query"] }) =>
      async <T>(text: string, values: unknown[] = []) =>
        (await runner.query(toPositionalPlaceholders(text), values))
          .rows as T[];
    const write = (body: unknown) =>
      createPgStateSyncStore(
        {
          read: { query: run(db) },
          transaction: (callback) =>
            db.transaction((tx) =>
              callback({ query: run(tx as unknown as PGlite) }),
            ),
        },
        { query: async <T>() => [] as T[] },
      ).write(StateSyncSchema.parse(body));
    const chain = {
      query: async <T>() => [{ block: "200", ms: "1796000000000" }] as T[],
    };
    const store = createStateEmissionChangesStore({ query: run(db) }, chain);
    assert.equal(await store.rows(10, undefined), null);
    assert.equal(await store.observed?.(), null);
    const params = (block: number, bar: string) => ({
      family: "chain-params",
      ...read(block),
      rows: [
        { name: "emission_gate_bar", kind: "u64f64", value: bar },
        { name: "emission_bar_rank", kind: "u16", value: "1" },
        {
          name: "emission_gate_exponent",
          kind: "u64f64",
          value: String(3n << 64n),
        },
      ],
    });
    const recent = Date.now() - 86_400_000;
    const values = (block: number, epoch: number, enabled: boolean) =>
      write({
        family: "subnet-values",
        ...read(block),
        block_time: recent + block * 12_000,
        range: { from: null, to: null },
        subnets: [
          {
            netuid: 7,
            epoch_block: epoch,
            values: { subnet_emission_enabled: enabled },
          },
        ],
      });
    // A flip older than the window is outside the bounded read.
    const old = Date.now() - 40 * 86_400_000;
    for (const [block, enabled] of [
      [10, true],
      [20, false],
    ] as const)
      await write({
        family: "subnet-values",
        ...read(block),
        block_time: old + block * 12_000,
        range: { from: null, to: null },
        subnets: [
          {
            netuid: 7,
            epoch_block: block,
            values: { subnet_emission_enabled: enabled },
          },
        ],
      });
    await write(params(100, String(1n << 63n)));
    await values(100, 90, true);
    await write(params(200, String(1n << 64n)));
    await values(200, 190, true);
    await values(300, 290, false);
    // Each family's last whole pass: its block and that block's time.
    assert.deepEqual(await store.observed?.(), {
      params: { block: 200, ms: T0 + 200 * 12_000 },
      subnets: { block: 300, ms: recent + 300 * 12_000 },
    });
    const captured = await store.rows(10, undefined);
    const latest = await store.rows(1, "param");
    assert.deepEqual(
      latest?.map((row) => row.key),
      ["emission_gate_bar", "emission_bar_rank", "emission_gate_exponent"],
    );
    const baselines = captured?.filter((row) => row.predates_capture);
    assert.deepEqual(
      baselines?.map((row) => [
        row.key,
        row.value,
        row.previous_value,
        row.block_number,
      ]),
      [
        ["emission_bar_rank", 1, null, "100"],
        ["emission_gate_bar", 0.5, null, "100"],
        ["emission_gate_exponent", 3, null, "100"],
      ],
    );
    assert.deepEqual(
      captured?.filter((row) => !row.predates_capture),
      [
        {
          kind: "param",
          block_number: "200",
          key: "emission_gate_bar",
          value: 1,
          previous_value: 0.5,
          observed_at: "1796000000000",
          predates_capture: false,
          source: "runtime_recomputed",
        },
        {
          kind: "subnet",
          block_number: "300",
          netuid: 7,
          observed_at: String(recent + 300 * 12_000),
          enabled: false,
          previous_enabled: true,
          predates_capture: false,
        },
      ],
    );
    assert.deepEqual(await store.rows(10, "flow"), []);
    const timeless = createStateEmissionChangesStore(
      { query: run(db) },
      {
        query: async <T>() => [] as T[],
      },
    );
    assert.equal((await timeless.rows(10, "param"))?.[0]?.observed_at, null);

    const baseline = await store.rows(10, undefined);
    const next = {
      family: "chain-params",
      ...read(400),
      rows: [
        {
          name: "emission_gate_bar",
          kind: "u64f64",
          value: String(1n << 64n),
        },
        { name: "emission_bar_rank", kind: "u16", value: "2" },
      ],
    };
    const flag = {
      family: "subnet-values",
      ...read(400),
      block_time: recent + 400 * 12_000,
    };
    const first = { index: 0, count: 2 };
    const last = { index: 1, count: 2 };
    await write({ ...next, chunk: first });
    await write({
      ...flag,
      range: { from: null, to: 7 },
      chunk: first,
      subnets: [{ netuid: 7, epoch_block: 390, values: {} }],
    });
    assert.deepEqual(await store.rows(10, undefined), baseline);
    await write({ ...next, chunk: last });
    await write({
      ...flag,
      range: { from: 8, to: null },
      chunk: last,
      subnets: [],
    });

    assert.deepEqual(
      (await store.rows(2, "param"))
        ?.slice(0, 2)
        .map((row) => [row.key, row.value, row.previous_value, row.source]),
      [
        ["emission_bar_rank", 2, 1, "governance"],
        ["emission_gate_exponent", null, 3, "governance"],
      ],
    );
    // Absent storage restores the runtime's default enabled flag.
    assert.equal((await store.rows(1, "subnet"))?.[0]?.enabled, true);
    await write(params(500, String(1n << 64n)));
    const restored = await store.rows(2, "param");
    assert.equal(restored?.[1]?.key, "emission_gate_exponent");
    assert.equal(restored?.[1]?.value, 3);
    assert.equal(restored?.[1]?.previous_value, null);
    const settings = (
      block: number,
      rank: string,
      price: string,
      flow: string,
      maturity: bigint,
    ) => {
      const reading = params(block, String(1n << 64n));
      return write({
        ...reading,
        rows: [
          ...reading.rows.filter((row) => row.name !== "emission_bar_rank"),
          { name: "emission_bar_rank", kind: "u16", value: rank },
          { name: "price_gate_enabled", kind: "bool", value: price },
          { name: "flow_gate_enabled", kind: "bool", value: flow },
          {
            name: "flow_price_maturity_lambda",
            kind: "u64f64",
            value: String(maturity),
          },
        ],
      });
    };
    await settings(600, "32", "1", "0", 1n << 62n);
    await settings(700, "0", "0", "1", 1n << 63n);
    assert.deepEqual(
      (await store.rows(4, "param"))
        ?.slice(0, 4)
        .map((row) => [
          row.key,
          row.value,
          row.previous_value,
          row.predates_capture,
        ]),
      [
        ["emission_bar_rank", 0, 32, false],
        ["flow_gate_enabled", 1, 0, false],
        ["flow_price_maturity_lambda", 0.5, 0.25, false],
        ["price_gate_enabled", 0, 1, false],
      ],
    );
    await write(params(800, String(1n << 64n)));
    assert.deepEqual(
      (await store.rows(3, "param", "price_gate_enabled"))?.map((row) => [
        row.block_number,
        row.value,
        row.previous_value,
        row.predates_capture,
      ]),
      [
        ["800", null, 0, false],
        ["700", 0, 1, false],
        ["600", 1, null, false],
      ],
    );
  });

  test("the loader asks the state first, keeps the flow leg, and falls back", async () => {
    const flow = { kind: "flow", observed_at: 5, key: "net_tao_flow_enabled" };
    const db = {
      query: async <T>(text: string) =>
        (text.includes("emission_flow_watch") ? [flow] : []) as T[],
    };
    const state = (rows: Record<string, unknown>[] | null) => ({
      EMISSION_CHANGES_STATE_STORE: { rows: async () => rows },
    });
    assert.deepEqual(
      await loadEmissionChanges(
        db,
        { limit: 2 },
        state([{ kind: "param", observed_at: 9 }]),
      ),
      [{ kind: "param", observed_at: 9 }, flow],
    );
    assert.deepEqual(
      await loadEmissionChanges(
        db,
        { limit: 5, kind: "param" },
        state([{ kind: "param" }]),
      ),
      [{ kind: "param" }],
    );
    assert.deepEqual(
      await loadEmissionChanges(
        null,
        { limit: 5 },
        state([{ kind: "param", observed_at: 1 }]),
      ),
      [{ kind: "param", observed_at: 1 }],
    );
    assert.deepEqual(await loadEmissionChanges(db, { limit: 5 }, state(null)), [
      flow,
    ]);
    assert.equal(
      await loadEmissionChanges(null, { limit: 5 }, state(null)),
      null,
    );
    assert.deepEqual(await loadEmissionChanges(db, { limit: 5 }, {}), [flow]);
    assert.equal(
      await loadEmissionChanges(
        db,
        { limit: 5 },
        {
          EMISSION_CHANGES_STATE_STORE: {
            rows: async () => {
              throw new Error("down");
            },
          },
        },
      ),
      null,
    );
    assert.equal(selectedEmissionChangesStateStore(undefined), null);
    assert.equal(
      selectedEmissionChangesStateStore({ EMISSION_CHANGES_STATE_STORE: {} }),
      null,
    );
  });
});

describe("the emission-changes loader asks the state seam first", () => {
  const db = (rows: Record<string, unknown>[]) => {
    const seen: string[] = [];
    return {
      seen,
      query: async <T>(text: string) => {
        seen.push(text);
        return rows.filter(
          (row) => row.kind !== "flow" || text.includes("emission_flow_watch"),
        ) as T[];
      },
    };
  };
  const stateEnv = (rows: Record<string, unknown>[] | null) => ({
    EMISSION_CHANGES_STATE_STORE: { rows: async () => rows },
  });

  test("the seam is a store only when it can answer rows", () => {
    assert.equal(selectedEmissionChangesStateStore(undefined), null);
    assert.equal(selectedEmissionChangesStateStore({}), null);
    assert.equal(
      selectedEmissionChangesStateStore({ EMISSION_CHANGES_STATE_STORE: {} }),
      null,
    );
    const env = stateEnv([]);
    assert.equal(
      selectedEmissionChangesStateStore(env),
      env.EMISSION_CHANGES_STATE_STORE,
    );
  });

  test("held state rows merge with the flow leg, newest first, under the limit", async () => {
    const flow = db([{ kind: "flow", observed_at: 20 }]);
    const rows = await loadEmissionChanges(
      flow,
      { limit: 2 },
      stateEnv([
        { kind: "param", observed_at: 30 },
        { kind: "subnet", observed_at: 10 },
      ]),
    );
    assert.deepEqual(
      rows?.map((row) => row.observed_at),
      [30, 20],
    );
    assert.equal(flow.seen.length, 2);
    assert.match(flow.seen[1], /emission_flow_watch/);
    // A kind other than flow never reads the flow table.
    const none = db([]);
    assert.deepEqual(
      await loadEmissionChanges(
        none,
        { kind: "param" },
        stateEnv([{ kind: "param", observed_at: 1 }]),
      ),
      [{ kind: "param", observed_at: 1 }],
    );
    assert.equal(none.seen.length, 1);
    assert.doesNotMatch(none.seen[0], /emission_flow_watch/);
    // No table store: the state rows alone, and a missing time sorts last.
    assert.deepEqual(
      await loadEmissionChanges(
        null,
        {},
        stateEnv([{ kind: "param" }, { kind: "param", observed_at: 5 }]),
      ),
      [{ kind: "param", observed_at: 5 }, { kind: "param" }],
    );
  });

  test("before the state is observed the tables answer, and a failure is null", async () => {
    const old = db([{ kind: "param", observed_at: 1 }]);
    assert.deepEqual(await loadEmissionChanges(old, {}, stateEnv(null)), [
      { kind: "param", observed_at: 1 },
    ]);
    assert.equal(await loadEmissionChanges(null, {}, stateEnv(null)), null);
    assert.equal(
      await loadEmissionChanges(
        old,
        {},
        {
          EMISSION_CHANGES_STATE_STORE: {
            rows: async () => {
              throw new Error("down");
            },
          },
        },
      ),
      null,
    );
  });
});
