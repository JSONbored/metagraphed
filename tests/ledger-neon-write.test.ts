// The flat account-balances ledger's Neon mirror (src/ledger-neon-write.ts,
// infra#336). The hotkey-alpha and validator-nominator-counts plans retired
// with their sync lanes (MET-7467).
//
// This table is the simple case -- a natural key, a few values, a
// captured_at, no prune -- so the tests are about the things that stay
// dangerous when the write itself is easy: the conflict key matching a real
// primary key, the out-of-order guard, and a typo'd lane name costing nothing.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { buildPgUpsert } from "../src/neon-write.ts";
import {
  LEDGER_MIRROR_PLANS,
  mirrorLedgerToNeon,
} from "../src/ledger-neon-write.ts";

const NOW = 1_785_800_000_000;

function fakeSql(fail = false) {
  const calls: { text: string; values: unknown[] }[] = [];
  return {
    calls,
    async unsafe(text: string, values: unknown[] = []) {
      calls.push({ text, values });
      if (fail) throw new Error("relation does not exist");
      return [];
    },
  };
}

function laneSpy() {
  const rows: Record<string, unknown>[] = [];
  return {
    rows,
    db: {
      async query() {
        return [];
      },
      async run(sql: string, values: unknown[] = []) {
        if (sql.startsWith("INSERT")) {
          rows.push({
            lane: values[0],
            verdict: values[1],
            detail: values[3],
          });
        }
        return { changes: 1 };
      },
    },
  };
}

const ctx = { waitUntil() {} };

describe("LEDGER_MIRROR_PLANS", () => {
  test("conflict keys match each table's PRIMARY KEY in Neon", () => {
    // Created 2026-08-07 from D1's own DDL:
    //   account_balances            PRIMARY KEY (ss58)
    assert.deepEqual(Object.keys(LEDGER_MIRROR_PLANS), ["account-balances"]);
    assert.deepEqual(LEDGER_MIRROR_PLANS["account-balances"].conflict, [
      "ss58",
    ]);
  });

  test("every plan's conflict columns are a subset of its own columns", () => {
    // A conflict naming a column the INSERT does not carry is a runtime error
    // that only shows up under real traffic.
    for (const [lane, plan] of Object.entries(LEDGER_MIRROR_PLANS)) {
      for (const key of plan.conflict) {
        assert.ok(
          plan.columns.includes(key),
          `${lane}: ${key} is not in its own column list`,
        );
      }
    }
  });
});

describe("mirrorLedgerToNeon", () => {
  const rows = [{ ss58: "5A", free_tao: 1, reserved_tao: 0, captured_at: 9 }];

  test("upserts on the plan's key, guarded against an out-of-order retry", async () => {
    const sql = fakeSql();
    const spy = laneSpy();
    const out = await mirrorLedgerToNeon({}, ctx, "account-balances", rows, {
      sql,
      laneHealthDb: spy.db,
      now: () => NOW,
    });
    assert.equal(out.result?.ok, true);
    assert.match(sql.calls[0].text, /INSERT INTO account_balances/);
    assert.match(sql.calls[0].text, /ON CONFLICT \(ss58\) DO UPDATE/);
    assert.match(
      sql.calls[0].text,
      /WHERE account_balances\.captured_at < EXCLUDED\.captured_at/,
    );
    assert.deepEqual(spy.rows, [
      {
        lane: "neon:account-balances",
        verdict: "ok",
        detail: "1 row(s) in 1 statement(s)",
      },
    ]);
  });

  test("buffered: the base lane waits for the flush, the tally does NOT", async () => {
    // THE INVARIANT THIS LANE HAD AND COULD NOT PROVE. `-pass` passes
    // `oncePerPass: true` in src/ledger-neon-write.ts and nothing pinned it,
    // which is exactly the position the neurons writer was in when #10917
    // dropped the same argument during an unrelated refactor and two lanes
    // read `unknown` for five days.
    //
    // The rule it encodes: a buffered success records nothing, on the
    // assumption that the flush files an honest verdict for the lane later.
    // That holds for the base lane, whose statements carry its name. It is
    // false for `-pass`, which rides under the base lane's tag and so never
    // appears in the flush's per-lane tally under any key -- so if it does not
    // record here, nothing records it ever.
    const spy = laneSpy();
    const sent: unknown[] = [];
    const ns = {
      idFromName: (name: string) => name,
      get: () => ({
        async fetch(request: Request) {
          sent.push(await request.json());
          return new Response("{}", { status: 200 });
        },
      }),
    };
    const out = await mirrorLedgerToNeon(
      {
        NEON_WRITE_BUFFER_LANES: "account-balances",
        NEON_WRITE_BUFFER: ns,
        HYPERDRIVE: { connectionString: "postgresql://x" },
      },
      ctx,
      "account-balances",
      rows,
      { laneHealthDb: spy.db, now: () => NOW },
      {
        capturedAt: NOW,
        expectedRows: rows.length,
        receivedRows: rows.length,
        nowMs: NOW,
      },
    );
    assert.equal(out.attempted, true);
    assert.ok(sent.length >= 1, "statements must enqueue, not connect");
    assert.deepEqual(
      spy.rows.map((r) => r.lane),
      ["neon:account-balances-pass"],
      "the tally records at enqueue; the flush-attributed base lane does not",
    );
    assert.equal(spy.rows[0].verdict, "ok");
    assert.match(String(spy.rows[0].detail), /enqueued/);
  });

  // "a lane the flag does not name writes nothing" retired with the flag
  // (#10051): the write is unconditional now, and the off-arm is gone.

  test("an UNKNOWN lane is a no-op, not a throw", async () => {
    // Callers name lanes in code now (#10051); a name this table lacks is a
    // config defect to surface, not a reason to crash the pass around it.
    const sql = fakeSql();
    assert.deepEqual(
      await mirrorLedgerToNeon({}, ctx, "acount-balances", rows, { sql }),
      { attempted: false },
    );
    assert.equal(sql.calls.length, 0);
  });

  test("a failing write is reported, never thrown", async () => {
    const spy = laneSpy();
    const out = await mirrorLedgerToNeon(
      {},
      ctx,
      "account-balances",
      rows,
      { sql: fakeSql(true), laneHealthDb: spy.db, now: () => NOW },
    );
    assert.equal(out.result?.ok, false);
    assert.equal(spy.rows[0].verdict, "stale");
  });

  test("enabled with no binding records the misconfiguration", async () => {
    const spy = laneSpy();
    const out = await mirrorLedgerToNeon(
      {},
      ctx,
      "account-balances",
      rows,
      { sql: null, laneHealthDb: spy.db, now: () => NOW },
    );
    assert.deepEqual(out, { attempted: true });
    assert.equal(spy.rows[0].lane, "neon:account-balances");
    assert.match(String(spy.rows[0].detail), /missing_store/);
  });

  test("builds its own runner from the binding, and reports a dead origin", async () => {
    const spy = laneSpy();
    const out = await mirrorLedgerToNeon(
      {
        HYPERDRIVE: { connectionString: "postgresql://u:p@127.0.0.1:1/none" },
      },
      ctx,
      "account-balances",
      rows,
      { laneHealthDb: spy.db, now: () => NOW },
    );
    assert.equal(out.attempted, true);
    assert.equal(out.result?.ok, false);
    // The "reports" half of this test's name, which it never checked: the spy
    // used to arrive as `METAGRAPH_HEALTH_DB`, a binding nothing reads, so it
    // collected nothing and no assertion noticed (#11339).
    assert.equal(spy.rows[0]?.lane, "neon:account-balances");
    assert.equal(spy.rows[0]?.verdict, "stale");
  });

  test("a bound Hyperdrive with no ctx declines rather than leaking", async () => {
    const spy = laneSpy();
    const out = await mirrorLedgerToNeon(
      {
        HYPERDRIVE: { connectionString: "postgres://x" },
      },
      null,
      "account-balances",
      rows,
      { laneHealthDb: spy.db, now: () => NOW },
    );
    assert.deepEqual(out, { attempted: true });
    assert.match(String(spy.rows[0].detail), /missing_store/);
  });
});

test("the plan's upsert is the unfiltered form -- it has its type context", () => {
  // account-balances has no filter (the filtered form retired with the
  // hotkey-alpha plan, MET-7467), so its parameters are inferred from the
  // target columns. Adding casts there would be cargo-culted noise.
  const plan = LEDGER_MIRROR_PLANS["account-balances"];
  const sql = buildPgUpsert(plan.table, plan.columns, plan.conflict, 1);
  assert.doesNotMatch(sql, /::/);
  assert.match(sql, /VALUES \(\$1/);
});

// --- account-balances now declares a pass table (#10124) --------------------
test("account-balances writes its tally", async () => {
  // It did not, and nothing failed: writeAccountBalancesToStore takes the pass and
  // writes D1's tally itself, while mirrorLedgerToNeon skips any lane absent
  // from PASS_TABLES -- silently, because a lane with no pass table is a
  // legitimate state. Neon's account_balances_passes sat at ZERO rows while
  // D1's filled normally, and this lane was about to become its only writer.
  const sql = fakeSql();
  await mirrorLedgerToNeon(
    {},
    { waitUntil: () => undefined },
    "account-balances",
    [{ ss58: "5A", free: 1, reserved: 0, captured_at: 9 }],
    { sql, laneHealthDb: null },
    { expectedRows: 1, receivedRows: 1, capturedAt: 9, nowMs: NOW },
  );
  assert.ok(
    sql.calls.some((c) => /INSERT INTO account_balances_passes/.test(c.text)),
    `no tally written; statements were: ${sql.calls.map((c) => c.text).join(" | ")}`,
  );
});
