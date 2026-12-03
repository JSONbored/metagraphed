import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, beforeEach, after, describe, it } from "node:test";
import { Client } from "pg";
import {
  createPgStoreRuntime,
  type PgStoreRuntime,
} from "../src/pg-store-runtime.ts";
import { createSqliteDocumentDecoder } from "../src/sqlite-document-decoder.ts";
import { createPgNeuronCaptureStore } from "../src/pg-neuron-capture.ts";
import {
  groupNeuronDocuments,
  neuronCaptureDocumentSize,
} from "../src/neuron-documents.ts";
import { NEURON_INSERT_COLUMNS } from "../src/metagraph-neurons.ts";
import { neuronSnapshotWrite } from "../src/neurons-neon-write.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";

const connectionString = pg18FixtureUrl().toString();
const control = new Client({
  connectionString,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
const decoder = createSqliteDocumentDecoder({ maxAuditBytes: 1024 * 1024 });
let runtime: PgStoreRuntime;
let writer: ReturnType<typeof createPgNeuronCaptureStore>;
let ownsApp = false;
const names = [
  "neurons_documents",
  "neurons_members",
  "neuron_daily_documents",
  "neuron_daily_members",
  "account_position_daily_documents",
  "account_position_daily_members",
  "neurons_capture_batches",
  "neurons_passes",
];
const at = 1_790_090_000_000;
const rows = (stamp = at) => [
  {
    netuid: 1,
    uid: 0,
    hotkey: "5First",
    coldkey: "5Owner",
    captured_at: stamp,
    active: true,
    axon: "a\0b",
    stake_tao: 1.5,
  },
  {
    netuid: 1,
    uid: 256,
    hotkey: "5Second",
    coldkey: null,
    captured_at: stamp,
    active: false,
    stake_tao: 20,
  },
];
const capture = (data: Record<string, unknown>[] = rows(), stamp = at) => ({
  ...neuronSnapshotWrite(data, stamp + 100),
  pass: {
    capturedAt: stamp,
    expectedRows: data.length,
    receivedRows: data.length,
    nowMs: stamp + 100,
  },
});
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const families = [...names, "archive_export_revisions"];
/** Every row of every capture table, canonically ordered, so two states
 * compare exactly: bytes, memberships, axon values, receipts and revisions. */
async function snapshot(tables: readonly string[] = families) {
  const state: Record<string, string[]> = {};
  for (const table of tables)
    state[table] = (await control.query(`SELECT * FROM app.${table}`)).rows
      .map((row: Record<string, unknown>) =>
        JSON.stringify(
          Object.fromEntries(
            Object.entries(row).sort(([left], [right]) =>
              left.localeCompare(right),
            ),
          ),
        ),
      )
      .sort();
  return state;
}
async function reset() {
  await control.query(
    `TRUNCATE ${[...names, "neuron_document_projections", "archive_export_revisions"].map((name) => `app.${name}`).join(",")}`,
  );
}
const current = ["neurons_documents", "neurons_members"];
const memberHotkeys = async () =>
  (
    await control.query(
      "SELECT hotkey FROM app.neurons_members ORDER BY netuid,uid",
    )
  ).rows.map((row) => row.hotkey as string | null);

describe("native neuron capture transactions", { concurrency: false }, () => {
  before(async () => {
    await control.connect();
    assert.equal(
      (await control.query("SHOW server_version_num")).rows[0]
        .server_version_num,
      "180006",
    );
    assert.equal(
      (await control.query("SELECT to_regnamespace('app') AS existing")).rows[0]
        .existing,
      null,
    );
    await control.query(sql("0024_neuron_documents.sql"));
    ownsApp = true;
    await control.query(sql("0022_closed_day_revisions.sql"));
    await control.query("BEGIN");
    try {
      await control.query(sql("0025_neuron_documents_activate.sql"));
      await control.query(sql("0044_mechanisms.sql"));
      await control.query(sql("0027_closed_day_revisions_activate.sql"));
      await control.query("COMMIT");
    } catch (error) {
      await control.query("ROLLBACK");
      throw error;
    }
    runtime = createPgStoreRuntime({
      connectionString,
      maxConnections: 4,
      connectionTimeoutMillis: 2000,
      idleTimeoutMillis: 1000,
      statementTimeoutMillis: 5000,
      onIdleError(error) {
        throw error;
      },
    });
    writer = createPgNeuronCaptureStore(runtime, decoder, {
      maxRows: 100,
      maxDocuments: 100,
      maxPayloadBytes: 1024 * 1024,
      maxConcurrent: 2,
      executionTimeoutMillis: 10000,
      drainTimeoutMillis: 2000,
    });
  });
  beforeEach(reset);
  after(async () => {
    try {
      await writer?.close();
      await runtime?.close();
      if (ownsApp) await control.query("DROP SCHEMA app CASCADE");
    } finally {
      decoder.close();
      await control.end();
    }
  });
  it("replays idempotently, applies a newer capture and keeps a delayed one out of current membership", async () => {
    const first = capture();
    await writer.write(first);
    const written = await snapshot();
    assert.ok(written.neurons_documents!.length > 0);
    await writer.write(first);
    assert.deepEqual(await snapshot(), written);
    const update = capture(
      [{ ...rows(at + 1000)[0], hotkey: "5Changed" }],
      at + 1000,
    );
    await writer.write(update);
    assert.ok((await memberHotkeys()).includes("5Changed"));
    const delayed = {
      ...capture([{ ...rows()[0], hotkey: "5Stale" }]),
      netuidMaxCapturedAt: null,
    };
    await writer.write(delayed);
    const hotkeys = await memberHotkeys();
    assert.ok(hotkeys.includes("5Changed"), JSON.stringify(hotkeys));
    assert.ok(!hotkeys.includes("5Stale"), JSON.stringify(hotkeys));
  });
  it("backfills history without changing current membership or pruning", async () => {
    await writer.write(capture());
    const before = await snapshot();
    const days = async () =>
      (
        await control.query(
          "SELECT DISTINCT day FROM app.neuron_daily_documents ORDER BY day",
        )
      ).rows.map((row) => row.day as string);
    const writtenDays = await days();
    const past = neuronSnapshotWrite(rows(at - 86400000), at + 100);
    await writer.write({
      rows: [],
      dailyRows: past.dailyRows,
      positionRows: past.positionRows,
    });
    assert.deepEqual(await snapshot(current), {
      neurons_documents: before.neurons_documents,
      neurons_members: before.neurons_members,
    });
    const backfilled = await days();
    assert.equal(backfilled.length, writtenDays.length + 1);
    for (const day of writtenDays) assert.ok(backfilled.includes(day), day);
  });
  it("rolls back all families and receipts when a later write fails", async () => {
    await writer.write(capture());
    const before = await snapshot();
    await control.query(`CREATE FUNCTION app.reject_capture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture failure'; END $$;
      CREATE TRIGGER reject_capture BEFORE INSERT ON app.account_position_daily_documents FOR EACH ROW EXECUTE FUNCTION app.reject_capture()`);
    try {
      await assert.rejects(
        writer.write(capture(rows(at + 2000), at + 2000)),
        /fixture failure/,
      );
    } finally {
      await control.query(
        "DROP TRIGGER reject_capture ON app.account_position_daily_documents; DROP FUNCTION app.reject_capture()",
      );
    }
    assert.deepEqual(await snapshot(), before);
  });
  it("does not double-count an uncertain committed write and rejects changed content under its receipt", async () => {
    const input = capture();
    let loseReply = true;
    const uncertain = createPgNeuronCaptureStore(
      {
        transaction: async (operation, options) => {
          const result = await runtime.transaction(operation, options);
          if (loseReply) {
            loseReply = false;
            throw new Error("fixture lost commit response");
          }
          return result;
        },
      },
      decoder,
      {
        maxRows: 100,
        maxDocuments: 100,
        maxPayloadBytes: 1024 * 1024,
        maxConcurrent: 1,
        executionTimeoutMillis: 10000,
        drainTimeoutMillis: 2000,
      },
    );
    try {
      // The oracle: the same capture written once, cleanly.
      await writer.write(input);
      const once = await snapshot();
      await reset();
      await assert.rejects(uncertain.write(input), /lost commit response/);
      await uncertain.write(input);
      assert.deepEqual(await snapshot(), once);
      const changed = {
        ...input,
        rows: input.rows.map((value) => ({ ...value, hotkey: "5Different" })),
      };
      // An existing receipt mismatch fails its explicit acknowledgement.
      await assert.rejects(uncertain.write(changed), /acknowledged/);
      assert.deepEqual(await snapshot(), once);
    } finally {
      await uncertain.close();
    }
  });
  it("serializes competing current captures and refuses a pre-aborted write", async () => {
    const older = capture(rows(at + 1000), at + 1000),
      newer = capture(rows(at + 2000), at + 2000);
    await Promise.all([writer.write(older), writer.write(newer)]);
    const stamps = (
      await control.query(
        "SELECT DISTINCT stamp::text FROM app.neurons_documents",
      )
    ).rows;
    assert.deepEqual(stamps, [{ stamp: String(at + 2000) }]);
    const controller = new AbortController();
    controller.abort(new Error("fixture aborted"));
    await assert.rejects(
      writer.write(capture(), controller.signal),
      /fixture aborted/,
    );
  });
  it("applies the document-wrapper byte limit before any database work", async () => {
    const base = { ...rows()[0], axon: "" };
    const document = groupNeuronDocuments(
      "neurons",
      [base],
      NEURON_INSERT_COLUMNS,
    )[0]!;
    const baseSize = neuronCaptureDocumentSize(document);
    const value = { ...base, axon: "x".repeat(524286 - baseSize) };
    const input = { rows: [value], dailyRows: [], positionRows: [] };
    await writer.write(input);
    const oversized = {
      rows: [{ ...value, axon: value.axon + "x" }],
      dailyRows: [],
      positionRows: [],
    };
    await assert.rejects(writer.write(oversized), /exceeds 512 KiB/);
    assert.equal(
      (
        await control.query(
          "SELECT count(*)::int AS count FROM app.neurons_documents",
        )
      ).rows[0].count,
      1,
    );
  });
});
