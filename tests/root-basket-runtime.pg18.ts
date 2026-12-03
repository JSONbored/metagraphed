import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { after, before, beforeEach, describe, it } from "node:test";
import { Client } from "pg";
import {
  createPgStoreRuntime,
  type PgStoreRuntime,
} from "../src/pg-store-runtime.ts";
import { createPgRootBasketStore } from "../src/root-basket-pg.ts";
import { handleRootBasketExport } from "../src/root-basket-export.ts";
import { handleRootBasketCaptureSync } from "../src/root-basket-capture-sync.ts";
import { handleD1StateExport } from "../src/d1-state-export.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import { syntheticBasketCapture } from "./fixtures/root-basket-capture.ts";

const connectionString = pg18FixtureUrl().toString();
const control = new Client({
  connectionString,
  statement_timeout: 5000,
  connectionTimeoutMillis: 2000,
});
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
type Tables = Record<string, Record<string, string | null>[]>;
type Receipt = {
  capture_id: string;
  content_sha256: string;
  replayed: boolean;
};
type Written = { receipt: Receipt; tables: Tables };
type Exported = { status: number; body: string };
// What the retired D1 writer and exporter answered for exactly these inputs,
// recorded once from root-basket-capture-d1.ts and the D1 export at 2ff5fde4.
// The native store is held to those answers row for row and byte for byte.
const answers = JSON.parse(
  gunzipSync(
    readFileSync(
      new URL("./fixtures/root-basket-d1-answers.json.gz", import.meta.url),
    ),
  ).toString("utf8"),
) as {
  tables: string[];
  counters: Written[];
  pointers: Written[];
  conflicts: { first: Written; after: Tables[] };
  retry: Written;
  concurrent_first: Tables;
  concurrent_second: Tables;
  exports: {
    write: Written;
    emptyWrite: Written;
    exports: Exported[];
  };
};
const TABLES = answers.tables;
let runtime: PgStoreRuntime;
let native: ReturnType<typeof createPgRootBasketStore>;
async function equivalent(expected: Tables) {
  assert.deepEqual(Object.keys(expected), TABLES);
  for (const table of TABLES) {
    const columns = (
      await control.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema='app' AND table_name=$1`,
        [table],
      )
    ).rows.map((row) => String(row.column_name));
    const recorded = Object.keys(expected[table]![0] ?? {});
    const names = recorded.length ? recorded : columns;
    const fields = names
      .map((name) => `CAST(${name} AS TEXT) AS ${name}`)
      .join(",");
    const actual = await control.query(
      `SELECT ${fields} FROM app.${table} ORDER BY ${names.join(",")}`,
    );
    assert.deepEqual(actual.rows, expected[table], table);
  }
}
async function both(
  expected: Written,
  input = syntheticBasketCapture(),
  now = 3000,
) {
  assert.deepEqual(await native.write(input, now), expected.receipt);
  await equivalent(expected.tables);
  return expected.receipt;
}
const scope = () => {
  const value = syntheticBasketCapture();
  return {
    kind: "basket",
    network: value.network,
    network_genesis_hash: value.network_genesis_hash,
    decoder_version: value.decoder_version,
  };
};
const nativeEnv = () => ({
  ROOT_BASKET_STORE: native,
  ROOT_BASKET_CAPTURE_SYNC_SECRET: "test",
  STATE_EXPORT_SECRET: "test",
});
async function sameExport(extra: Record<string, unknown>, expected: Exported) {
  const actual = await handleRootBasketExport(
    { ...scope(), ...extra },
    nativeEnv(),
  );
  assert.equal(actual.status, expected.status);
  assert.equal(actual.headers.get("cache-control"), "no-store");
  assert.equal(await actual.text(), expected.body);
  return JSON.parse(expected.body);
}
const request = (input: unknown, token = "test") =>
  new Request("https://example.com/internal", {
    method: "POST",
    headers: {
      "x-root-basket-capture-sync-token": token,
      "x-state-export-token": token,
    },
    body: JSON.stringify(input),
  });

describe("native Root basket source parity", { concurrency: false }, () => {
  before(async () => {
    await control.connect();
    assert.equal(
      (await control.query("SHOW server_version_num")).rows[0]
        .server_version_num,
      "180006",
    );
    runtime = createPgStoreRuntime({
      connectionString,
      maxConnections: 2,
      connectionTimeoutMillis: 2000,
      idleTimeoutMillis: 1000,
      statementTimeoutMillis: 5000,
      onIdleError: (error) => {
        throw error;
      },
    });
    native = createPgRootBasketStore(runtime);
  });
  beforeEach(async () => {
    await control.query("DROP SCHEMA IF EXISTS app CASCADE");
    await control.query(migration("0020_root_basket.sql"));
    await control.query("BEGIN");
    await control.query(migration("0021_root_basket_activate.sql"));
    await control.query("COMMIT");
  });
  after(async () => {
    await runtime?.close();
    try {
      await control.query("DROP SCHEMA IF EXISTS app CASCADE");
    } finally {
      await control.end();
    }
  });

  it("preserves exact counters, receipt provenance, unordered replay and source current order", async () => {
    const value = syntheticBasketCapture();
    value.finalized_block = "18446744073709551615";
    value.funds[0]!.shares_atomic = "18446744073709551615";
    value.funds[0]!.display_shares_q64_bits =
      "340282366920938463463374607431768211455";
    value.funds[0]!.baseline.rate0_q32_bits =
      "-170141183460469231731687303715884105728";
    await both(answers.counters[0]!, value);
    const replay = structuredClone(value);
    replay.capture_id = "00000000-0000-4000-8000-000000000002";
    replay.started_at_ms = "4000";
    replay.finished_at_ms = "5000";
    replay.funds[0]!.holdings.reverse();
    replay.funds[0]!.targets.reverse();
    assert.equal(
      (await both(answers.counters[1]!, replay, 6000)).replayed,
      true,
    );
    const older = {
      ...value,
      capture_id: "00000000-0000-4000-8000-000000000003",
      finalized_block: "501",
      finalized_block_hash: `0x${"ab".repeat(32)}`,
    };
    await both(answers.counters[2]!, older);
    assert.equal(
      (await native.read.first<{ capture_id: string }>(
        "SELECT capture_id FROM root_basket_current",
      ))!.capture_id,
      value.capture_id,
    );
  });

  it("completed replays restore absent or older current pointers without changing provenance", async () => {
    const older = syntheticBasketCapture();
    const newer = {
      ...older,
      capture_id: "00000000-0000-4000-8000-000000000007",
      finalized_block: "501",
      finalized_block_hash: `0x${"77".repeat(32)}`,
    };
    await both(answers.pointers[0]!, older);
    await both(answers.pointers[1]!, newer, 4000);
    const replay = {
      ...newer,
      capture_id: "00000000-0000-4000-8000-000000000008",
      started_at_ms: "5000",
      finished_at_ms: "6000",
    };
    for (const [index, recreateOlder] of [false, true].entries()) {
      await control.query("DELETE FROM app.root_basket_current");
      if (recreateOlder) {
        const values = [
          older.network_genesis_hash,
          older.decoder_version,
          older.capture_id,
        ];
        await control.query(
          "INSERT INTO app.root_basket_current (network_genesis_hash,decoder_version,capture_id) VALUES ($1,$2,$3)",
          values,
        );
      }
      assert.equal(
        (await both(answers.pointers[2 + index]!, replay, 7000)).replayed,
        true,
      );
      assert.equal(
        (await native.read.first<{ capture_id: string }>(
          "SELECT capture_id FROM root_basket_current",
        ))!.capture_id,
        newer.capture_id,
      );
    }
  });

  it("rejects source conflicts atomically through the protected sync handler", async () => {
    const value = syntheticBasketCapture();
    await both(answers.conflicts.first, value);
    const content = structuredClone(value);
    content.funds[0]!.deposited_rao = "9";
    const fork = {
      ...value,
      capture_id: "00000000-0000-4000-8000-000000000004",
      finalized_block_hash: `0x${"ab".repeat(32)}`,
    };
    const reused = {
      ...value,
      finalized_block: "501",
      finalized_block_hash: `0x${"cd".repeat(32)}`,
    };
    for (const [index, input] of [content, fork, reused].entries()) {
      const response = await handleRootBasketCaptureSync(
        request(input),
        nativeEnv(),
      );
      assert.equal(response.status, 409, await response.clone().text());
      await equivalent(answers.conflicts.after[index]!);
    }
    assert.equal(
      (await handleRootBasketCaptureSync(request(value, "wrong"), nativeEnv()))
        .status,
      401,
    );
  });

  it("rolls back every family row after a mid-capture error and allows an exact retry", async () => {
    const broken = createPgRootBasketStore({
      transaction: (callback, options) =>
        runtime.transaction(
          (tx) =>
            callback({
              ...tx,
              run: (text, values) => {
                if (text.includes("INSERT INTO app.root_basket_targets"))
                  throw new Error("injected target failure");
                return tx.run(text, values);
              },
            }),
          options,
        ),
    });
    await assert.rejects(
      broken.write(syntheticBasketCapture(), 1),
      /injected target failure/,
    );
    for (const table of TABLES)
      assert.equal(
        (await control.query(`SELECT COUNT(*)::int AS n FROM app.${table}`))
          .rows[0].n,
        0,
      );
    await both(answers.retry);
  });

  it("concurrent identical attempts retain the first complete provenance without closing the pool", async () => {
    const first = syntheticBasketCapture();
    const second = {
      ...first,
      capture_id: "00000000-0000-4000-8000-000000000005",
      started_at_ms: "3000",
      finished_at_ms: "4000",
    };
    const results = await Promise.all([
      native.write(first, 5000),
      native.write(second, 6000),
    ]);
    assert.equal(results[0]!.capture_id, results[1]!.capture_id);
    assert.deepEqual(results.map((r) => r.replayed).sort(), [false, true]);
    const retainedFirst = results[0]!.capture_id === first.capture_id;
    await equivalent(
      retainedFirst ? answers.concurrent_first : answers.concurrent_second,
    );
    assert.equal((await native.read.query("SELECT 1 AS alive")).length, 1);
  });

  it("exports identical scoped envelopes, exact strings, keyset pages and empty captures", async () => {
    const value = syntheticBasketCapture();
    const fund = value.funds[0]!;
    fund.holdings = Array.from({ length: 1001 }, (_, i) => ({
      ...fund.holdings[1]!,
      netuid: i + 1,
    }));
    fund.targets = Array.from({ length: 501 }, (_, i) => ({
      netuid: i + 1,
      weight: 1,
    }));
    await both(answers.exports.write, value);
    const recorded = answers.exports.exports;
    let next = 0;
    const exported = (extra: Record<string, unknown>) =>
      sameExport(extra, recorded[next++]!);
    await exported({ operation: "ceiling" });
    await exported({
      operation: "discover",
      through: value.capture_id,
      limit: 1,
    });
    for (const table of TABLES.slice(0, 5)) {
      let cursor: unknown;
      do {
        const page = await exported({
          operation: "rows",
          table,
          capture_id: value.capture_id,
          ...(cursor ? { cursor } : {}),
        });
        cursor = page.next_cursor;
      } while (cursor);
    }
    const empty = {
      ...value,
      capture_id: "00000000-0000-4000-8000-000000000006",
      finalized_block: "501",
      finalized_block_hash: `0x${"aa".repeat(32)}`,
      expected_funds: 0,
      funds: [],
      pages: [{ ...value.pages[0]!, fund_count: 0 }],
    };
    await both(answers.exports.emptyWrite, empty);
    await exported({
      operation: "rows",
      table: "root_basket_holdings",
      capture_id: empty.capture_id,
    });
    await exported({ operation: "ceiling", network: "test" });
    assert.equal(next, recorded.length);
    const protectedInput = { ...scope(), operation: "ceiling" };
    const response = await handleD1StateExport(
      request(protectedInput),
      nativeEnv(),
    );
    assert.equal(response.status, 200);
    assert.equal(
      (await handleD1StateExport(request(protectedInput, "wrong"), nativeEnv()))
        .status,
      401,
    );
  });

  it("refuses unactivated native state and does not fall back to a valid source", async () => {
    await control.query(
      "ALTER TABLE app.root_basket_captures DISABLE TRIGGER root_basket_check_replay",
    );
    await assert.rejects(
      native.write(syntheticBasketCapture(), 1),
      /not activated/,
    );
    assert.equal(
      (
        await handleRootBasketExport(
          { ...scope(), operation: "ceiling" },
          { ROOT_BASKET_STORE: native, STATE_EXPORT_SECRET: "test" },
        )
      ).status,
      503,
    );
  });
});
