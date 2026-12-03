// The revived account-balances sync lane (#9478), exercised END TO END against
// a REAL SQLite database through the real Worker fetch handler -- same harness
// and rationale as tests/data-api-validator-nominator-counts.test.ts.
//
// This route answered the dispatcher's no-handler 503 from the box wipe
// (#9193) -- worded `hyperdrive binding unavailable` back then -- until
// migration 0017 gave it a Cloudflare-native store, and it came
// out of that decommission worse off than either lane 0011/0012 revived: those
// had a frozen lakehouse export to fall back on, while `account_balances` had
// no D1 table at all. Its producer never went away -- metagraphed-infra's
// poller Container still walks System::Account exactly as it always did, and
// was writing into a Postgres that no longer exists.
//
// What matters here is the write CONTRACT. A full pass is 542,618 entries, past
// any single request body, so it arrives across ~22 requests -- which is why
// there is no prune on this lane at all, and why the staleness guard rather
// than request ordering is what keeps a replay safe. The prune's absence is
// load-bearing for a second reason the sibling lanes do not share: the producer
// SKIPS an account whose free and reserved are both zero, so "absent from the
// scan" would mean "delete every wallet that emptied" if this lane ever pruned.
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, test, vi } from "vitest";
import { validSyncBatchMessage } from "../src/sync-batch-queue.ts";
import { mockNativeWriters, pgMockEnv } from "./helpers/pg-mock.ts";
import type { Row } from "./row-type.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import type { DataApiWorkerEnv } from "../workers/types.ts";

// The store is Postgres now (#10179), reached through `new Client(...)` inside
// src/neon-write.ts -- which nothing here can inject into, because the consumer
// is reached as `worker.queue(batch, env, ctx)`. Mocking the module is the
// seam; see tests/helpers/pg-mock.ts for why it is a module mock and not a
// production export, and why the controller is built inside vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

const { default: worker } = await import("../workers/data-api.ts");

/**
 * The REAL Neon DDL for the two tables this route writes (#10328).
 *
 * Applied verbatim rather than transliterated. The pass tally this suite
 * asserts on is emitted as `$1::bigint`, and the SQLite path deleted that cast
 * before the engine saw it -- so a typing fault in the tally was unreachable
 * from here even though the tally is what these tests are about.
 */
const MIGRATIONS = [
  "tests/fixtures/neon-schema/0005_remaining_d1_tables.sql",
  "tests/fixtures/neon-schema/0007_hand_created_tables.sql",
].map((f) => fs.readFileSync(path.join(process.cwd(), f), "utf8"));

/** Tables a test may write, emptied between tests. */
const SEEDED_TABLES = ["account_balances", "account_balances_passes"];

const PATH = "/api/v1/internal/account-balances-sync";
const SECRET = "test-account-balances-sync-secret";
const SS58 = "5FyVinYphF6JS5FZHzhMQffxtgbz1WxwUEBAxTRo9nABwb5g";
const SS58_B = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";

let db: PGlite;

// Every message the route enqueued during the current test. The route is
// ENQUEUE-ONLY (metagraphed-infra#353), so this is now the only thing it
// produces -- the write happens at the other end, in the consumer.
let enqueued: Record<string, unknown>[] = [];

function env(overrides: Record<string, unknown> = {}): DataApiWorkerEnv {
  return dataApiEnv({
    ...pgMockEnv(),
    ...mockNativeWriters(),
    // The consumer's write runs through mirrorLedgerToNeon, which is a no-op
    // unless the lane is named here -- so a suite that left this out would
    // assert an empty table and call it a passing write.
    ACCOUNT_BALANCES_SYNC_SECRET: SECRET,
    SYNC_BATCHES: {
      send: async (m: unknown) => {
        enqueued.push(m as Record<string, unknown>);
      },
    },
    ...overrides,
  });
}

/** A ctx with a real `waitUntil`. createPgSql hands the client back through it
 * from a `finally`, so an object without one turns every successful write into
 * a TypeError -- silently, because the rejection replaces the result. */
const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;

/**
 * Post, then drive what was enqueued through the real consumer.
 *
 * THE WRITE MOVED, NOT THE BEHAVIOUR. These assertions -- latest-capture-wins,
 * never-prune, one statement per batch, the whole pass-completeness suite --
 * were written against the route's inline D1 write. That write is now the
 * consumer's, so running them through `worker.queue` keeps them testing the
 * same guarantee against the path that actually runs, rather than quietly
 * becoming assertions about a code path production no longer takes.
 */
async function postAndConsume(
  body: unknown,
  token: string | null = SECRET,
  envOverride?: DataApiWorkerEnv,
) {
  const e = envOverride ?? env();
  const response = await post(body, token, e);
  const messages = enqueued.splice(0);
  if (messages.length) {
    await worker.queue!(
      {
        queue: "sync-batches",
        messages: messages.map((m) => ({
          body: m,
          ack: () => {},
          retry: () => {},
        })),
      } as never,
      e as never,
      ctx as never,
    );
  }
  return response;
}

function post(
  body: unknown,
  token: string | null = SECRET,
  envOverride?: DataApiWorkerEnv,
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (token !== null) headers["x-account-balances-sync-token"] = token;
  return worker.fetch(
    new Request(`https://d${PATH}`, {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    envOverride ?? env(),
    ctx,
  );
}

function balanceRow(overrides: Row = {}): Row {
  return {
    ss58: SS58,
    free_tao: 1000.5,
    reserved_tao: 25.25,
    captured_at: 1_780_000_000_000,
    ...overrides,
  };
}

const rows = async () =>
  (await db.query<Row>("SELECT * FROM account_balances ORDER BY ss58")).rows;

const passes = async () =>
  (
    await db.query<Row>(
      "SELECT * FROM account_balances_passes ORDER BY captured_at",
    )
  ).rows;

// ONE instance for the file, TRUNCATE between tests -- booting pglite is
// ~470ms and the schema never varies.
beforeAll(async () => {
  db = new PGlite();
  for (const sql of MIGRATIONS) await db.exec(sql);
});

beforeEach(async () => {
  enqueued = [];
  await db.exec(`TRUNCATE ${SEEDED_TABLES.join(", ")}`);
  pg.control.queries.length = 0;
  // Handed over VERBATIM. The upsert and the pass tally are emitted as
  // Postgres, `$1::bigint` included, and this is the engine that can judge
  // them -- no placeholder rewrite and no cast stripping in between.
  pg.control.postgres = async (text, values) =>
    (await db.query(text, values as never[])).rows;
});

describe("POST /api/v1/internal/account-balances-sync", () => {
  test("writes a batch to the store and reports what it did", async () => {
    const response = await postAndConsume({
      rows: [
        balanceRow(),
        balanceRow({ ss58: SS58_B, free_tao: 0, reserved_tao: 7 }),
      ],
    });
    assert.equal(response.status, 200);
    // `stores: ["queue"]` and no statement count: the route is enqueue-only
    // (metagraphed-infra#353), so it has nothing of its own to report. The rows
    // below still land -- postAndConsume drives the real consumer, which is
    // where the write moved to.
    assert.deepEqual(await response.json(), {
      ok: true,
      account_balances_written: 2,
      stores: ["queue"],
      // null, not absent: an undeclared pass is reported as undeclared rather
      // than dropped, so a producer can tell the field was understood.
      pass_total: null,
    });
    assert.equal((await rows()).length, 2);
    // A zero free_tao IS stored: the producer only skips an account whose free
    // AND reserved are both zero, so "nothing liquid, some reserved" is a real
    // balance and not a placeholder.
    assert.equal((await rows())[1]!.free_tao, 0);
    assert.equal((await rows())[1]!.reserved_tao, 7);
  });

  test("accepts a bare array as well as {rows:[...]}", async () => {
    // Every other sync route here speaks {rows:[...]}; a producer that posts a
    // bare array must not cost a whole six-hour cycle.
    const response = await postAndConsume([balanceRow()]);
    assert.equal(response.status, 200);
    assert.equal((await rows()).length, 1);
  });

  test("a later capture wins and an older one is a no-op", async () => {
    // The staleness guard is what makes a replayed or out-of-order batch safe.
    // It matters more on this lane than most: the producer chunks one pass
    // across ~22 requests and re-sends on failure.
    await postAndConsume({ rows: [balanceRow({ free_tao: 1000.5 })] });
    await postAndConsume({
      rows: [balanceRow({ free_tao: 2000.75, captured_at: 1_780_000_100_000 })],
    });
    assert.equal((await rows())[0]!.free_tao, 2000.75);

    await postAndConsume({
      rows: [balanceRow({ free_tao: 1, captured_at: 1_779_000_000_000 })],
    });
    assert.equal(
      (await rows())[0]!.free_tao,
      2000.75,
      "an older capture must never walk a balance backwards",
    );
  });

  test("an account absent from a later batch is KEPT, never pruned", async () => {
    // The one behaviour this lane must not borrow from nominator-positions.
    // The producer skips an account whose free and reserved are both zero, so a
    // wallet that emptied simply stops appearing -- pruning on absence would
    // delete exactly those accounts, and this table has always been "every
    // account that has ever held a balance".
    await postAndConsume({
      rows: [balanceRow(), balanceRow({ ss58: SS58_B })],
    });
    assert.equal((await rows()).length, 2);

    await postAndConsume({
      rows: [balanceRow({ captured_at: 1_780_000_100_000 })],
    });
    assert.equal(
      (await rows()).length,
      2,
      "the absent account survived the batch",
    );
    assert.equal(
      (await rows()).find((r) => r.ss58 === SS58_B)!.free_tao,
      1000.5,
    );
  });

  test("rejects a missing or wrong token (401)", async () => {
    assert.equal(
      (await postAndConsume({ rows: [balanceRow()] }, null)).status,
      401,
    );
    assert.equal(
      (await postAndConsume({ rows: [balanceRow()] }, "nope")).status,
      401,
    );
    assert.equal((await rows()).length, 0);
  });

  test("is disabled (503) when the secret is not configured", async () => {
    const response = await postAndConsume(
      { rows: [balanceRow()] },
      SECRET,
      env({ ACCOUNT_BALANCES_SYNC_SECRET: undefined }),
    );
    assert.equal(response.status, 503);
  });

  test("answers 503 with no queue bound -- but only after validating (400 wins)", async () => {
    // A malformed body is a 400 whether or not a binding happens to be present;
    // answering 503 would blame the infrastructure for the caller's payload.
    // The binding this route REQUIRES is the queue and nothing else -- it
    // stopped touching a database of its own when the inline write went
    // (metagraphed-infra#353).
    const unbound = env({ SYNC_BATCHES: undefined });
    assert.equal(
      (await postAndConsume({ rows: [balanceRow()] }, SECRET, unbound)).status,
      503,
    );
    assert.equal(
      (
        await postAndConsume(
          { rows: [balanceRow({ ss58: 1 })] },
          SECRET,
          unbound,
        )
      ).status,
      400,
      "validation runs before the binding check",
    );
  });

  test("rejects a body that is not JSON, or not a row array", async () => {
    assert.equal((await postAndConsume("not json")).status, 400);
    assert.equal((await postAndConsume({ rows: "nope" })).status, 400);
    assert.equal((await postAndConsume({ rows: [] })).status, 400);
  });

  test("rejects rows that do not match the column shape", async () => {
    const bad: Row[] = [
      { ...balanceRow(), unexpected: 1 },
      balanceRow({ ss58: "" }),
      balanceRow({ ss58: 5 }),
      balanceRow({ ss58: "x".repeat(200) }),
      // A negative balance is not a thing System::Account can hold, and
      // src/top-holders.ts's numberOrZero would silently rewrite it to 0.
      balanceRow({ free_tao: -1 }),
      balanceRow({ reserved_tao: -0.5 }),
      // A string balance would bind fine and then sort as text on the one
      // query shape this column exists for.
      balanceRow({ free_tao: "1000.5" }),
      balanceRow({ reserved_tao: null }),
      // NaN/Infinity arrive as null over JSON and would bind NULL against a
      // NOT NULL column, failing the whole 25,000-row batch at the database.
      balanceRow({ free_tao: Number.NaN }),
      balanceRow({ free_tao: Number.POSITIVE_INFINITY }),
      balanceRow({ captured_at: 0 }),
      balanceRow({ captured_at: 1.5 }),
      "not an object" as unknown as Row,
      null as unknown as Row,
      [] as unknown as Row,
    ];
    for (const row of bad) {
      const response = await postAndConsume({ rows: [row] });
      assert.equal(
        response.status,
        400,
        `expected 400 for ${JSON.stringify(row)}`,
      );
    }
    assert.equal(
      (await rows()).length,
      0,
      "no partial write from a rejected batch",
    );
  });

  test("rejects an oversized batch (413) by rows and by bytes", async () => {
    const tooMany = Array.from({ length: 25_001 }, (_unused, i) =>
      balanceRow({ ss58: `acct-${i}` }),
    );
    assert.equal((await postAndConsume({ rows: tooMany })).status, 413);

    // Body bound is checked before a row count exists -- a handful of enormous
    // strings passes the row bound and must still be refused.
    const huge = JSON.stringify({ rows: [balanceRow()] }).padEnd(
      8_000_001,
      " ",
    );
    assert.equal((await postAndConsume(huge)).status, 413);
    assert.equal((await rows()).length, 0);
  });

  test("a whole batch is ONE statement, end to end through the route", async () => {
    // The wall #9157 hit: D1 caps a statement at 100 bound parameters, so four
    // columns put 25 rows in a statement, 60 rows took 3, and a full pass took
    // ~14,600 -- more than the producer's request had 60 seconds to finish.
    // Postgres takes 65,535, so writeRowsToNeon fits 13,107 four-column rows in
    // one statement and the whole limit disappears. Asserted through the REAL
    // route and the REAL consumer, so it is still the end-to-end proof that the
    // rows land rather than a claim about a chunk-size constant.
    const many = Array.from({ length: 60 }, (_unused, i) =>
      balanceRow({ ss58: `acct-${i}` }),
    );
    const response = await postAndConsume({ rows: many });
    assert.equal(response.status, 200);
    assert.equal(
      pg.control.queries.filter((q) =>
        q.text.includes("INSERT INTO account_balances"),
      ).length,
      1,
      "60 rows travelled as one multi-row INSERT",
    );
    assert.deepEqual(await response.json(), {
      ok: true,
      account_balances_written: 60,
      stores: ["queue"],
      pass_total: null,
    });
    assert.equal((await rows()).length, 60, "every row landed");
    // And the values are not shifted a column: pgFlatValues' flattening and
    // pgValuesClause's `$n` numbering have to agree with the writer's own
    // column order, and a silent shift here would write every balance into the
    // wrong field and still succeed.
    const first = (await rows()).find((r) => r.ss58 === "acct-7")!;
    assert.equal(first.free_tao, balanceRow().free_tao);
    assert.equal(first.reserved_tao, balanceRow().reserved_tao);
  });

  test("a failed enqueue is a 502, not a silent success", async () => {
    // The route's only remaining failure mode. A D1 write failure is no longer
    // one of them: the write is the consumer's, and it RETRIES rather than
    // answering the producer -- which is the point of the transport moving.
    // Covered end to end in data-api-sync-queue-consumer.test.ts.
    const response = await post(
      { rows: [balanceRow()] },
      SECRET,
      env({
        SYNC_BATCHES: {
          send: async () => {
            throw new Error("queue unavailable");
          },
        },
      }),
    );
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "enqueue failed" });
    assert.equal(
      (await rows()).length,
      0,
      "no fallback write -- the lane is cut over",
    );
  });
});

// --- pass completeness (#9511) ---------------------------------------------
//
// A partial load is indistinguishable from a complete one by inspection: 147,000
// well-formed rows look exactly like 364,266 well-formed rows, only fewer. The
// producer therefore declares its pass size, and these assert the accounting.
describe("pass_total completeness accounting", () => {
  test("a single-request pass completes immediately", async () => {
    const response = await postAndConsume({
      rows: [balanceRow()],
      pass_total: 1,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: true,
      account_balances_written: 1,
      stores: ["queue"],
      pass_total: 1,
    });
    const [row] = await passes();
    assert.equal(row!.expected_rows, 1);
    assert.equal(row!.received_rows, 1);
    assert.ok(row!.completed_at, "a satisfied pass carries a completion stamp");
  });

  test("a multi-request pass stays incomplete until the last request lands", async () => {
    // THE REGRESSION. Rows are present and correct after the first request, and
    // ranking over them would drop real top holders -- which is exactly what
    // production did on 2026-08-05.
    await postAndConsume({ rows: [balanceRow()], pass_total: 3 });
    assert.equal((await rows()).length, 1);
    assert.equal((await passes())[0]!.received_rows, 1);
    assert.equal(
      (await passes())[0]!.completed_at,
      null,
      "one of three requests is NOT a complete pass",
    );

    await postAndConsume({
      rows: [balanceRow({ ss58: SS58_B })],
      pass_total: 3,
    });
    assert.equal((await passes())[0]!.received_rows, 2);
    assert.equal((await passes())[0]!.completed_at, null);

    await postAndConsume({
      rows: [balanceRow({ ss58: "5Third" })],
      pass_total: 3,
    });
    assert.equal((await passes())[0]!.received_rows, 3);
    assert.ok(
      (await passes())[0]!.completed_at,
      "the closing request stamps it",
    );
  });

  test("a replayed request never un-completes a finished pass", async () => {
    // The producer re-sends on failure, so received can exceed expected. The
    // stamp is set once and must survive the overshoot.
    await postAndConsume({ rows: [balanceRow()], pass_total: 1 });
    const stamped = (await passes())[0]!.completed_at;
    await postAndConsume({ rows: [balanceRow()], pass_total: 1 });
    assert.equal(
      (await passes())[0]!.received_rows,
      2,
      "the replay is counted",
    );
    assert.equal(
      (await passes())[0]!.completed_at,
      stamped,
      "and the original completion stamp is preserved",
    );
  });

  test("a second pass is tracked separately from the first", async () => {
    await postAndConsume({ rows: [balanceRow()], pass_total: 1 });
    await postAndConsume({
      rows: [balanceRow({ captured_at: 1_790_000_000_000 })],
      pass_total: 2,
    });
    assert.equal((await passes()).length, 2, "one row per captured_at");
    assert.equal(
      (await passes())[1]!.completed_at,
      null,
      "the newer one is partial",
    );
  });

  test("omitting pass_total writes no tally at all -- the bare-array envelope", async () => {
    await postAndConsume([balanceRow()]);
    assert.equal((await rows()).length, 1);
    assert.deepEqual(
      await passes(),
      [],
      "an undeclared pass is not half-tracked",
    );
  });

  test("rejects a pass_total that is absent-shaped, negative, fractional or absurd", async () => {
    for (const bad of [0, -1, 1.5, "3", null, 10_000_001]) {
      const response = await postAndConsume({
        rows: [balanceRow()],
        pass_total: bad,
      });
      assert.equal(response.status, 400, `expected 400 for ${bad}`);
    }
    assert.equal(
      (await rows()).length,
      0,
      "no partial write from a rejected batch",
    );
  });

  test("rejects a pass_total smaller than the request it arrived with", async () => {
    const response = await postAndConsume({
      rows: [balanceRow(), balanceRow({ ss58: SS58_B })],
      pass_total: 1,
    });
    assert.equal(response.status, 400);
  });

  test("rejects a declared pass carrying two captured_at stamps", async () => {
    // The tally is keyed on captured_at, so two stamps in one request would
    // credit rows to whichever the code happened to pick -- and the reader
    // would trust a total never delivered under that key.
    const response = await postAndConsume({
      rows: [
        balanceRow(),
        balanceRow({ ss58: SS58_B, captured_at: 1_790_000_000_000 }),
      ],
      pass_total: 5,
    });
    assert.equal(response.status, 400);
    assert.equal((await rows()).length, 0);
  });
});

describe("routed to the sync queue (metagraphed-infra#350)", () => {
  function queueEnv(send: (m: unknown) => Promise<void>) {
    return env({
      SYNC_BATCHES: { send },
      SYNC_QUEUE_LANES: "account-balances",
    });
  }

  test("enqueues instead of writing, and never both", async () => {
    // NO DUAL WRITE. This is the lane whose unthrottled write saturated D1 in
    // the first place; writing it twice during the migration would double the
    // load the queue exists to relieve.
    const sent: Record<string, unknown>[] = [];
    const response = await post(
      { rows: [balanceRow(), balanceRow({ ss58: SS58_B })] },
      SECRET,
      queueEnv(async (m) => {
        sent.push(m as Record<string, unknown>);
      }),
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: true,
      account_balances_written: 2,
      stores: ["queue"],
      pass_total: null,
    });
    assert.equal(sent.length, 1);
    assert.equal(
      (await rows()).length,
      0,
      "the store must not also have been written",
    );
    assert.equal((await passes()).length, 0);
  });

  test("carries a declared pass through to the queue", async () => {
    // A queue knows a message was DELIVERED. It does not know whether the
    // producer's whole scan arrived -- a different fact, and the one that caught
    // this ledger publishing 147,000 of 364,000 rows while looking fresh. The
    // declaration has to survive the transport or the tally means nothing.
    const sent: Record<string, unknown>[] = [];
    const response = await post(
      { pass_total: 364_000, rows: [balanceRow()] },
      SECRET,
      queueEnv(async (m) => {
        sent.push(m as Record<string, unknown>);
      }),
    );
    assert.equal(response.status, 200);
    assert.equal(
      ((await response.json()) as Row).pass_total,
      364_000,
      "echoed, so a producer sees its declaration was understood",
    );
    assert.equal(sent[0]!.pass_total, 364_000);
    assert.equal(sent[0]!.captured_at, 1_780_000_000_000);
    assert.equal(validSyncBatchMessage(sent[0]), true);
  });

  test("an undeclared chunk enqueues without inventing a total", async () => {
    // Inventing one would mark an unproven load complete -- the precise lie the
    // completeness gate exists to prevent.
    const sent: Record<string, unknown>[] = [];
    await post(
      { rows: [balanceRow()] },
      SECRET,
      queueEnv(async (m) => {
        sent.push(m as Record<string, unknown>);
      }),
    );
    assert.equal("pass_total" in sent[0]!, false);
    assert.equal(validSyncBatchMessage(sent[0]), true);
  });

  test("a failed enqueue is a 502, not a silent success", async () => {
    const response = await post(
      { rows: [balanceRow()] },
      SECRET,
      queueEnv(async () => {
        throw new Error("queue unavailable");
      }),
    );
    assert.equal(response.status, 502);
    assert.equal(
      (await rows()).length,
      0,
      "no fallback write -- the lane is cut over",
    );
  });

  test("an unbound queue is a loud 503, not a silent drop", async () => {
    // There is no un-opted deployment for this lane any more: the inline write
    // was deleted after six consecutive complete queued passes
    // (metagraphed-infra#353), so dropping the lane from SYNC_QUEUE_LANES no
    // longer restores a store path -- and the route must say so rather than
    // accepting rows it cannot deliver.
    const response = await post(
      { rows: [balanceRow()] },
      SECRET,
      env({ SYNC_BATCHES: undefined }),
    );
    assert.equal(response.status, 503);
    assert.equal((await rows()).length, 0);
  });
});
