import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { after, before, beforeEach, describe, it } from "node:test";
import { Client, Pool } from "pg";
import { D1_EXPORT_TABLES } from "../src/d1-export-tables.ts";
import { createPgStateExport } from "../src/pg-state-export.ts";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import { createSqliteDocumentDecoder } from "../src/sqlite-document-decoder.ts";
import { handleStateExport } from "../src/state-export.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";

const base = pg18FixtureUrl();
const database = `native_export_${randomBytes(8).toString("hex")}`;
const target = new URL(base);
target.pathname = `/${database}`;
const client = (url = target) =>
  new Client({
    connectionString: url.toString(),
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
  });
const admin = client(base),
  db = client();
const runtime = createPgStoreRuntime(
  {
    connectionString: target.toString(),
    maxConnections: 2,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 1000,
    statementTimeoutMillis: 5000,
    onIdleError() {},
  },
  (config) => new Pool(config),
);
const decoder = createSqliteDocumentDecoder({ maxAuditBytes: 524288 });
type Rows = unknown[][];
type Page = {
  rows: Rows;
  row_keys: unknown[][];
  projection_sha256: string;
  next_cursor: (string | number)[] | null;
};
type Encoded = Record<"plain" | "lossless-v1", Page>;
// What the retired D1 export answered for the same inputs, recorded once from
// d1-state-export.ts over the D1 schema at 2ff5fde4 (Miniflare D1, each step
// in this file's order). The native export is held to these answers. The
// three stake families 0102 retires (hotkey_alpha, nominator_positions,
// validator_nominator_counts) were removed from it with the export set, and
// account_balances with 0132, taking the paging, scalar, cursor and
// non-finite answers recorded against it: those cases now assert their
// invariants directly on rows this file seeds.
const recorded = JSON.parse(
  gunzipSync(
    readFileSync(
      new URL("./fixtures/native-export-d1-answers.json.gz", import.meta.url),
    ),
  ).toString("utf8"),
) as {
  schemas: Record<
    string,
    {
      columns: { name: string; type: string }[];
      day_revisions: boolean;
      lossless: { name: string; type: string }[];
    }
  >;
  dynamic: Record<string, Encoded & { binary: string }>;
  populated: ({
    table: string;
    names: string[];
    row: unknown[];
    approved: string[];
  } & Record<"plain" | "lossless-v1", Rows>)[];
  numeric: Rows[];
  wide: Rows;
};
const encodingKey = (encoding: string | undefined) =>
  (encoding ?? "plain") as "plain" | "lossless-v1";
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
// The daily subnet snapshot is a view of three typed tables (migration
// 0087), which carry its revision triggers; the TAO/USD index is a view of
// market.tao_usd (0090), which carries its own.
const SNAPSHOT_TABLES = [
  "app.subnet_registry_days",
  "state.subnet_days",
  "market.pool_days",
];
const dependencies = Object.keys(D1_EXPORT_TABLES).flatMap((family) =>
  ["neurons", "neuron_daily", "account_position_daily"].includes(family)
    ? [`${family}_documents`, `${family}_members`].map((table) => ({
        family,
        table: `app.${table}`,
      }))
    : family === "tao_usd_index"
      ? [{ family, table: "market.tao_usd" }]
      : family === "subnet_snapshots"
        ? SNAPSHOT_TABLES.map((table) => ({ family, table }))
        : [{ family, table: `app.${family}` }],
);
const appRelations = dependencies.flatMap(({ table }) =>
  table.startsWith("app.") ? [table.slice("app.".length)] : [],
);
// The revision ledger the native export reads (0086): ops follows the app
// ledger the source tables' triggers advance, row for row.
const ledger = {
  schema: "ops",
  relations: ["export_day_revisions", "export_revisions"],
};
const native = createPgStateExport(
  {
    schema: "app",
    access: "read-write",
    relations: ["native_export_revisions", ...appRelations],
    transaction: runtime.transaction,
  },
  decoder,
  { identity: "urn:metagraphed:export:fixture", ledger },
);
type Reply = {
  columns: { name: string; type: string }[];
  rows: unknown[][];
  revision: number;
  next_cursor: (string | number)[] | null;
  row_keys: unknown[][];
  projection_sha256: string;
  day_revisions: boolean;
  days: unknown[];
};
function losslessBits(rows: unknown[][]): unknown[][] {
  return rows.map((row) =>
    row.map((value) => {
      if (
        !value ||
        typeof value !== "object" ||
        !("storage" in value) ||
        value.storage !== "real" ||
        !("value" in value)
      )
        return value;
      // The projection contract encodes REAL as a round-trippable decimal. It
      // does not require one platform's printf spelling. Compare all 64 bits;
      // text and INTEGER encodings still compare byte-for-byte.
      const bytes = Buffer.alloc(8);
      bytes.writeDoubleBE(Number(value.value));
      return { storage: "real", bits: bytes.toString("hex") };
    }),
  );
}
function request(body: unknown, token = "fixture") {
  return new Request("https://example.invalid/api/v1/internal/state-export", {
    method: "POST",
    headers: { "x-state-export-token": token },
    body: JSON.stringify(body),
  });
}
async function exported(body: unknown) {
  const response = await handleStateExport(request(body), {
    STATE_EXPORT_SECRET: "fixture",
    NATIVE_STATE_EXPORT: native,
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json<Reply>();
}

describe(
  "native archive export revision ownership",
  { concurrency: false },
  () => {
    before(async () => {
      await admin.connect();
      assert.equal(
        (await admin.query("SHOW server_version_num")).rows[0]
          .server_version_num,
        "180006",
      );
      await admin.query(`CREATE DATABASE ${database}`);
      await db.connect();
      for (const name of [
        "0004_lane_health.sql",
        "0006_generated_artifacts.sql",
        "0007_registry_health.sql",
        "0012_economic_history.sql",
        "0014_account_observations.sql",
        "0022_closed_day_revisions.sql",
        "0024_neuron_documents.sql",
        "0040_native_export_revisions.sql",
      ])
        await db.query(sql(name));
      // A partially loaded schema must fail before any family is activated.
      await db.query("BEGIN");
      await db.query(
        "ALTER TABLE app.account_identity RENAME TO missing_account_identity",
      );
      await assert.rejects(
        db.query(sql("0041_native_export_revisions_activate.sql")),
        /dependency is missing/,
      );
      await db.query("ROLLBACK");
      assert.equal(
        (
          await db.query(
            "SELECT count(*)::text AS count FROM app.native_export_revisions",
          )
        ).rows[0].count,
        "0",
      );
      await db.query(
        "INSERT INTO app.subnet_snapshots(netuid,snapshot_date) VALUES(999,'2020-01-01')",
      );
      await db.query("BEGIN");
      await db.query(sql("0041_native_export_revisions_activate.sql"));
      await db.query("COMMIT");
      await db.query("BEGIN");
      await db.query(sql("0086_ops_schema.sql"));
      await db.query("COMMIT");
      // The daily subnet snapshot's typed tables and the TAO/USD index's
      // typed series, then their views (0087, 0090); then 0102 and 0132, which
      // drop the retired stake and balance ledgers and their export families'
      // revisions.
      for (const name of [
        "0060_subnet_emission_state.sql",
        "0061_subnet_commitments.sql",
        "0074_market.sql",
        "0078_market_economics.sql",
        "0133_basket_targets_count.sql",
        "0079_tao_usd_typed_reads.sql",
        "0080_market_pool_days.sql",
        "0085_subnet_days.sql",
        "0087_subnet_snapshots_view.sql",
        "0090_tao_usd_index_view.sql",
        "0102_stake_ledgers_dropped.sql",
        "0132_account_balances_dropped.sql",
      ]) {
        await db.query("BEGIN");
        await db.query(sql(name));
        await db.query("COMMIT");
      }
    });

    beforeEach(async () => {
      await db.query("TRUNCATE app.account_identity");
      await db.query("UPDATE app.native_export_revisions SET revision=0");
    });

    after(async () => {
      await runtime.close();
      decoder.close();
      await db.end();
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    });

    async function revision(family: string, connection = db): Promise<number> {
      const result = await connection.query(
        "SELECT revision FROM app.native_export_revisions WHERE family=$1",
        [family],
      );
      return Number(result.rows[0]?.revision);
    }

    it("owns the full approved table set and each physical view dependency", async () => {
      const actual = (
        await db.query(
          "SELECT family FROM app.native_export_revisions WHERE strpos(family,'/')=0 ORDER BY family",
        )
      ).rows.map((row) => row.family);
      assert.deepEqual(actual, Object.keys(D1_EXPORT_TABLES).sort());
      for (const { family, table } of dependencies) {
        const trigger = (
          await db.query(
            "SELECT t.tgtype,encode(t.tgargs,'escape') AS args FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname||'.'||c.relname=$1 AND t.tgname='native_export_revision'",
            [table],
          )
        ).rows[0];
        assert.ok(trigger, `${table} has a revision owner`);
        assert.equal(trigger.args, `${family}\\000`);
        assert.equal(trigger.tgtype, 62); // statement-level BEFORE all four mutation kinds
        const before = await revision(family);
        await db.query(`DELETE FROM ${table} WHERE false`);
        assert.equal(await revision(family), before + 1, table);
      }
    });

    it("commits the source rows and revision together, including concurrent writers", async () => {
      const other = client();
      await other.connect();
      try {
        await Promise.all([
          db.query(
            "INSERT INTO app.account_identity(account,captured_at) VALUES('one',1)",
          ),
          other.query(
            "INSERT INTO app.account_identity(account,captured_at) VALUES('two',2)",
          ),
        ]);
        assert.equal(await revision("account_identity"), 2);
        assert.equal(
          (
            await db.query(
              "SELECT count(*)::text AS count FROM app.account_identity",
            )
          ).rows[0].count,
          "2",
        );
        await other.query("BEGIN");
        await other.query("DELETE FROM app.account_identity");
        assert.equal(await revision("account_identity"), 2);
        await other.query("ROLLBACK");
        assert.equal(await revision("account_identity"), 2);
        await db.query("TRUNCATE app.account_identity");
        assert.equal(await revision("account_identity"), 3);
      } finally {
        await other.end();
      }
    });

    it("keeps revision and rows coherent in a repeatable-read export snapshot", async () => {
      const writer = client();
      await writer.connect();
      await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      try {
        assert.equal(await revision("account_identity"), 0);
        await writer.query(
          "INSERT INTO app.account_identity(account,captured_at) VALUES('later',3)",
        );
        assert.equal(
          (
            await db.query(
              "SELECT count(*)::text AS count FROM app.account_identity",
            )
          ).rows[0].count,
          "0",
        );
        assert.equal(await revision("account_identity"), 0);
        await db.query("COMMIT");
        assert.equal(await revision("account_identity"), 1);
      } finally {
        await db.query("ROLLBACK");
        await writer.end();
      }
    });

    it("refuses source writes when their revision owner is missing or exhausted", async () => {
      await db.query("BEGIN");
      await db.query(
        "DELETE FROM app.native_export_revisions WHERE family='account_identity'",
      );
      await assert.rejects(
        db.query(
          "INSERT INTO app.account_identity(account,captured_at) VALUES('missing',1)",
        ),
        /owner is incomplete/,
      );
      await db.query("ROLLBACK");
      await db.query(
        "UPDATE app.native_export_revisions SET revision=9007199254740991 WHERE family='account_identity'",
      );
      await assert.rejects(
        db.query(
          "INSERT INTO app.account_identity(account,captured_at) VALUES('overflow',1)",
        ),
        /check constraint/,
      );
      assert.equal(
        (
          await db.query(
            "SELECT count(*)::text AS count FROM app.account_identity",
          )
        ).rows[0].count,
        "0",
      );
      await db.query(
        "UPDATE app.native_export_revisions SET revision=0 WHERE family='account_identity'",
      );
    });

    it("preserves imported D1 revision records", async () => {
      await db.query(
        "INSERT INTO app.archive_export_revisions VALUES('account_identity',123)",
      );
      await db.query(
        "INSERT INTO app.account_identity(account,captured_at) VALUES('native',1)",
      );
      assert.equal(
        (
          await db.query(
            "SELECT revision::text AS revision FROM app.archive_export_revisions WHERE table_name='account_identity'",
          )
        ).rows[0].revision,
        "123",
      );
      assert.equal(await revision("account_identity"), 1);
    });

    it("tracks closed days independently and invalidates imported days on TRUNCATE", async () => {
      assert.equal(await revision("subnet_snapshots/2020-01-01"), 0);
      // Each of the view's tables moves the family and the day it writes.
      await db.query(
        "INSERT INTO app.subnet_registry_days(netuid,day) VALUES(998,'2020-01-02')",
      );
      assert.equal(await revision("subnet_snapshots/2020-01-01"), 0);
      assert.equal(await revision("subnet_snapshots/2020-01-02"), 1);
      await db.query(
        "UPDATE state.subnet_days SET total_stake=1000000000 WHERE netuid=999",
      );
      assert.equal(await revision("subnet_snapshots/2020-01-01"), 2);
      assert.equal(await revision("subnet_snapshots/2020-01-02"), 1);
      await db.query("TRUNCATE market.pool_days");
      assert.equal(await revision("subnet_snapshots/2020-01-01"), 3);
      assert.equal(await revision("subnet_snapshots/2020-01-02"), 3);
    });

    it("preserves every approved schema and empty-table response", async () => {
      for (const { table } of dependencies)
        await db.query(`TRUNCATE ${table} CASCADE`);
      assert.deepEqual(
        Object.keys(recorded.schemas).sort(),
        Object.keys(D1_EXPORT_TABLES).sort(),
      );
      for (const table of Object.keys(D1_EXPORT_TABLES)) {
        const expected = recorded.schemas[table]!;
        const actual = await exported({ table, kind: "schema" });
        assert.deepEqual(actual.columns, expected.columns, table);
        assert.equal(actual.day_revisions, expected.day_revisions, table);
        const exactActual = await exported({
          table,
          kind: "schema",
          encoding: "lossless-v1",
        });
        assert.deepEqual(exactActual.columns, expected.lossless, table);
        const columns = expected.columns.map((column) => column.name);
        const rows = await exported({ table, kind: "rows", columns });
        assert.deepEqual(rows.rows, [], table);
        assert.equal(rows.next_cursor, null, table);
      }
    });

    it("preserves exact scalar cells and wide keys on a relational table", async () => {
      // Text, nulls and a wide integer on the identity family; signed REAL
      // cells beside a wide integer key on the burn series. Plain JSON carries
      // a wide integer as its nearest double; lossless-v1 carries every cell's
      // exact source value, and its row keys are the key columns' cells.
      await db.query(
        "INSERT INTO app.account_identity(account,captured_at) VALUES($1,$2)",
        ["é-account", "9007199254740993"],
      );
      await db.query("DELETE FROM app.subnet_burn_history");
      await db.query(
        "INSERT INTO app.subnet_burn_history(netuid,observed_at,burn_tao) VALUES(1,$1,0.1),(2,1,-0.2)",
        ["9007199254740993"],
      );
      const text = (value: string) => ({ storage: "text", value });
      const integer = (value: string) => ({ storage: "integer", value });
      const real = (value: string) => ({ storage: "real", value });
      const nothing = { storage: "null", value: null };
      const cases = [
        {
          table: "account_identity",
          plain: [["é-account", ...Array(7).fill(null), 9007199254740992]],
          lossless: [
            [
              text("é-account"),
              ...Array(7).fill(nothing),
              integer("9007199254740993"),
            ],
          ],
          keys: [[text("é-account")]],
        },
        {
          // Ordered by its keys, observed_at then netuid.
          table: "subnet_burn_history",
          plain: [
            [2, 1, -0.2],
            [1, 9007199254740992, 0.1],
          ],
          lossless: [
            [integer("2"), integer("1"), real("-0.2")],
            [integer("1"), integer("9007199254740993"), real("0.1")],
          ],
          keys: [
            [integer("1"), integer("2")],
            [integer("9007199254740993"), integer("1")],
          ],
        },
      ];
      for (const { table, plain, lossless, keys } of cases) {
        const columns = recorded.schemas[table]!.columns.map(
          (column) => column.name,
        );
        const rows = await exported({ table, kind: "rows", columns });
        assert.deepEqual(rows.rows, plain, table);
        const exact = await exported({
          table,
          kind: "rows",
          columns,
          encoding: "lossless-v1",
        });
        assert.deepEqual(
          losslessBits(exact.rows),
          losslessBits(lossless),
          table,
        );
        assert.deepEqual(exact.row_keys, keys, table);
        assert.match(exact.projection_sha256, /^[a-f0-9]{64}$/);
      }
    });

    it("uses canonical first-member document reads for all three dynamic views", async () => {
      const stamp = 1793836800000,
        day = "2020-01-01";
      for (const table of [
        "neurons",
        "neuron_daily",
        "account_position_daily",
      ]) {
        const account = table === "account_position_daily";
        const selectedDay = table === "neurons" ? "" : day;
        // The recorded document is the SQLite JSONB encoding of a payload with
        // a duplicated member, whose first occurrence is the canonical one.
        const expected = recorded.dynamic[table]!;
        await db.query(
          `INSERT INTO app.${table}_documents(netuid,day,shard,stamp,payload) VALUES($1,$2,$3,$4,$5)`,
          [1, selectedDay, 0, stamp, Buffer.from(expected.binary, "hex")],
        );
        const names = account
          ? ["account", "netuid", "snapshot_date", "shard"]
          : [
              "netuid",
              "uid",
              "hotkey",
              "coldkey",
              ...(table === "neurons" ? [] : ["snapshot_date"]),
              "shard",
            ];
        const values = account
          ? ["acct", 1, day, 0]
          : [1, 7, "h", "c", ...(table === "neurons" ? [] : [day]), 0];
        await db.query(
          `INSERT INTO app.${table}_members(${names.join(",")}) VALUES(${names.map((_, index) => `$${index + 1}`).join(",")})`,
          values,
        );
        const columns = recorded.schemas[table]!.columns.map(
          (column) => column.name,
        );
        for (const encoding of [undefined, "lossless-v1"]) {
          const actual = await exported({
              table,
              kind: "rows",
              columns,
              encoding,
            }),
            reference = expected[encodingKey(encoding)];
          assert.deepEqual(
            encoding ? losslessBits(actual.rows) : actual.rows,
            encoding ? losslessBits(reference.rows) : reference.rows,
            table,
          );
          if (encoding)
            assert.deepEqual(actual.row_keys, reference.row_keys, table);
        }
      }
    });

    it("resumes bounded pages and rejects a writer racing between pages", async () => {
      // 2002 seeded keys page as 2000 then 2: the pages concatenate to the
      // whole key-ordered set with no duplicate and no gap, and a write
      // between pages refuses the next one rather than serve a torn page.
      await db.query(
        "INSERT INTO app.account_identity(account,captured_at) SELECT lpad(i::text,5,'0'),1 FROM generate_series(1,2002) n(i)",
      );
      const seeded = Array.from({ length: 2002 }, (_, index) => [
        String(index + 1).padStart(5, "0"),
        1,
      ]);
      const input = {
        table: "account_identity",
        kind: "rows",
        columns: ["account", "captured_at"],
      };
      const actual = await exported(input);
      assert.equal(actual.rows.length, 2000);
      assert.deepEqual(actual.next_cursor, ["02000"]);
      const final = await exported({
        ...input,
        revision: actual.revision,
        cursor: actual.next_cursor,
      });
      assert.equal(final.rows.length, 2);
      assert.equal(final.next_cursor, null);
      assert.deepEqual([...actual.rows, ...final.rows], seeded);
      await db.query(
        "INSERT INTO app.account_identity(account,captured_at) VALUES('changed',1)",
      );
      const stale = await native.export({
        ...input,
        revision: actual.revision,
        cursor: actual.next_cursor,
      });
      assert.equal(stale.status, 409);
    });

    it("requires authentication and complete native revision ownership", async () => {
      const input = {
        table: "account_identity",
        kind: "rows",
        columns: ["account"],
      };
      const unauthorized = await handleStateExport(request(input, "wrong"), {
        STATE_EXPORT_SECRET: "fixture",
        NATIVE_STATE_EXPORT: native,
      });
      assert.equal(unauthorized.status, 401);
      const invalid = await handleStateExport(request(input), {
        STATE_EXPORT_SECRET: "fixture",
        NATIVE_STATE_EXPORT: {},
      });
      assert.equal(invalid.status, 503);
      await db.query(
        "ALTER TABLE app.account_identity DISABLE TRIGGER native_export_revision",
      );
      try {
        assert.equal((await native.export(input)).status, 503);
      } finally {
        await db.query(
          "ALTER TABLE app.account_identity ENABLE TRIGGER native_export_revision",
        );
      }
      // The ops ledger advances only through the app ledger's forwarding
      // trigger; without it every revision there is frozen, so no page is
      // acknowledged.
      await db.query(
        "ALTER TABLE app.native_export_revisions DISABLE TRIGGER native_export_revisions_forward",
      );
      try {
        assert.equal((await native.export(input)).status, 503);
      } finally {
        await db.query(
          "ALTER TABLE app.native_export_revisions ENABLE TRIGGER native_export_revisions_forward",
        );
      }
      assert.equal((await native.export(input)).status, 200);
    });

    it("reads its revisions from the ops ledger, which follows the app one row for row", async () => {
      await db.query(
        "INSERT INTO app.account_identity(account,captured_at) VALUES('ledger',1)",
      );
      const ledgerRows = async (text: string) =>
        (await db.query(text)).rows.map((row) => JSON.stringify(row)).sort();
      assert.deepEqual(
        await ledgerRows(
          `SELECT family, revision::text FROM ops.export_revisions
           UNION ALL SELECT family || '/' || to_char(day, 'YYYY-MM-DD'), revision::text
           FROM ops.export_day_revisions`,
        ),
        await ledgerRows(
          "SELECT family, revision::text FROM app.native_export_revisions",
        ),
      );
      const reply = await native.export({
        table: "account_identity",
        kind: "revision",
      });
      assert.equal((await reply.json<Reply>()).revision, 1);
      // A day the calendar does not have holds no closed-day row, as before.
      const impossible = await native.export({
        table: "subnet_snapshots",
        kind: "revision",
        revision_scope: "day",
        day: "2020-02-30",
      });
      assert.equal(impossible.status, 200);
      assert.equal((await impossible.json<Reply>()).revision, 0);
    });

    it("preserves populated rows in every relational export family", async () => {
      const views = new Set([
        "neurons",
        "neuron_daily",
        "account_position_daily",
      ]);
      // The recorded rows are the D1 table's own defaults filled around one
      // value per required column, providers, subnets and surfaces first.
      assert.deepEqual(
        recorded.populated.map((entry) => entry.table).sort(),
        Object.keys(D1_EXPORT_TABLES)
          .filter((name) => !views.has(name))
          .sort(),
      );
      for (const entry of recorded.populated) {
        const { table, names } = entry;
        const row = Object.fromEntries(
          names.map((name, index) => [name, entry.row[index]]),
        );
        const index = table === "tao_usd_index";
        const snapshot = table === "subnet_snapshots";
        for (const name of snapshot
          ? SNAPSHOT_TABLES
          : [index ? "market.tao_usd" : `app.${table}`])
          await db.query(`DELETE FROM ${name}`);
        const types = (
          await db.query(
            "SELECT attname AS name,format_type(atttypid,atttypmod) AS type FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped",
            [`app.${table}`],
          )
        ).rows;
        const encoded = names.map((name) =>
          row[name] === null
            ? null
            : types.find((column) => column.name === name)?.type === "boolean"
              ? Boolean(row[name])
              : row[name],
        );
        // The index's row is the typed series' reading under the view.
        if (index)
          await db.query(
            "INSERT INTO market.tao_usd(eth_block,observed_at,usd_per_tao,price_basis,eth_usd,pool_count,pools) VALUES($1,to_timestamp($2::double precision/1000),$3,$4,$5,$6,$7::jsonb)",
            [
              "block_number",
              "observed_at",
              "usd_per_tao",
              "price_basis",
              "eth_usd",
              "pool_count",
              "pools",
            ].map((name) => encoded[names.indexOf(name)]),
          );
        // The snapshot view's row is its registry day's; every other column
        // is null, as the D1 row's are.
        else if (snapshot)
          await db.query(
            "INSERT INTO app.subnet_registry_days(netuid,day) VALUES($1,$2)",
            [row.netuid, row.snapshot_date],
          );
        else
          await db.query(
            `INSERT INTO app.${table}(${names.join(",")}) VALUES(${names.map((_, index) => `$${index + 1}`).join(",")})`,
            encoded,
          );
        for (const encoding of [undefined, "lossless-v1"]) {
          const actual = await exported({
              table,
              kind: "rows",
              columns: entry.approved,
              encoding,
            }),
            expected = entry[encodingKey(encoding)];
          assert.deepEqual(
            encoding ? losslessBits(actual.rows) : actual.rows,
            encoding ? losslessBits(expected) : expected,
            table,
          );
          assert.equal(actual.rows.length, 1, table);
        }
      }
    });

    it("holds a stable native page against concurrent TRUNCATE", async () => {
      await db.query(
        "INSERT INTO app.account_identity(account,captured_at) VALUES('stable',1)",
      );
      const writer = client();
      await writer.connect();
      await writer.query("SET lock_timeout='50ms'");
      const checked = createPgStateExport(
        {
          schema: "app",
          access: "read-write",
          relations: ["native_export_revisions", ...appRelations],
          transaction: (callback, options) =>
            runtime.transaction(async (scope) => {
              const result = await callback(scope);
              await assert.rejects(
                writer.query("TRUNCATE app.account_identity"),
                /lock timeout/,
              );
              return result;
            }, options),
        },
        decoder,
        { identity: "urn:metagraphed:export:truncate-fixture", ledger },
      );
      try {
        const response = await checked.export({
          table: "account_identity",
          kind: "rows",
          columns: ["account"],
        });
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json<Reply>()).rows, [["stable"]]);
        await writer.query("TRUNCATE app.account_identity");
        assert.deepEqual(
          (
            await exported({
              table: "account_identity",
              kind: "rows",
              columns: ["account"],
            })
          ).rows,
          [],
        );
      } finally {
        await writer.end();
      }
    });

    it("compares exceptional text cursors as source UTF-8 bytes", async () => {
      for (const account of ["a", "b", "é"])
        await db.query(
          "INSERT INTO app.account_identity(account,captured_at) VALUES($1,1)",
          [account],
        );
      // A cursor holding NUL or a lone surrogate compares as the UTF-8 bytes
      // its text encodes to: past "a" in the first two, and past every key in
      // the last, whose replacement character outsorts "é".
      for (const [cursor, rows] of [
        ["a\0tail", [["b"], ["é"]]],
        ["a\ud800", [["b"], ["é"]]],
        ["\ud800", []],
      ] as const) {
        const base = {
          table: "account_identity",
          kind: "rows",
          columns: ["account"],
          cursor: [cursor],
        };
        const a = await exported({ table: base.table, kind: "revision" });
        assert.deepEqual(
          (await exported({ ...base, revision: a.revision })).rows,
          rows,
          JSON.stringify(cursor),
        );
      }
    });

    it("preserves SQLite numeric cursor affinity for ASCII and Unicode whitespace", async () => {
      await db.query("DELETE FROM app.subnet_ownership");
      for (const key of [0, 1, 2])
        await db.query(
          "INSERT INTO app.subnet_ownership VALUES($1,'h','c',1)",
          [key],
        );
      const table = "subnet_ownership";
      const actualRevision = (await exported({ table, kind: "revision" }))
        .revision;
      for (const [index, cursor] of [
        "\t1\r",
        "\u00a01",
        "1\u00a0",
        "\u20001",
        "\ufeff1",
        "1\0tail",
      ].entries()) {
        const body = {
          table,
          kind: "rows",
          columns: ["netuid"],
          cursor: [cursor],
        };
        assert.deepEqual(
          (await exported({ ...body, revision: actualRevision })).rows,
          recorded.numeric[index],
          JSON.stringify(cursor),
        );
      }
    });

    it("bounds stored documents and day inventories before acknowledging them", async () => {
      const constraint = (
        await db.query(
          "SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='app.neurons_documents'::regclass AND pg_get_constraintdef(oid) LIKE '%octet_length%'",
        )
      ).rows[0];
      assert.ok(constraint);
      const name = '"' + String(constraint.conname).replaceAll('"', '""') + '"';
      await db.query(
        `ALTER TABLE app.neurons_documents DROP CONSTRAINT ${name}`,
      );
      try {
        await db.query("UPDATE app.neurons_documents SET payload=$1", [
          Buffer.alloc(524289),
        ]);
        assert.equal(
          (
            await native.export({
              table: "neurons",
              kind: "rows",
              columns: ["rank"],
            })
          ).status,
          503,
        );
        await db.query("DELETE FROM app.neurons_documents");
      } finally {
        await db.query(
          `ALTER TABLE app.neurons_documents ADD CONSTRAINT ${name} ${constraint.definition}`,
        );
      }
      // 100,000 days of the view's inventory outgrow its byte budget. The day
      // trigger is held for the load alone: the export refuses without it.
      await db.query("TRUNCATE app.subnet_registry_days");
      await db.query(
        "ALTER TABLE app.subnet_registry_days DISABLE TRIGGER native_export_closed_day",
      );
      try {
        await db.query(
          "INSERT INTO app.subnet_registry_days(netuid,day) SELECT 1,date '1000-01-01'+i FROM generate_series(0,99999) n(i)",
        );
      } finally {
        await db.query(
          "ALTER TABLE app.subnet_registry_days ENABLE TRIGGER native_export_closed_day",
        );
      }
      assert.equal(
        (await native.export({ table: "subnet_snapshots", kind: "days" }))
          .status,
        413,
      );
      await db.query("TRUNCATE app.subnet_registry_days");
    });

    it("preserves wide lossless cursors and rejects unbounded rows", async () => {
      await db.query("DELETE FROM app.account_identity_history");
      for (const id of ["9007199254740993", "9007199254740994"])
        await db.query(
          "INSERT INTO app.account_identity_history(id,account,observed_at,identity_hash) VALUES($1,$2,1,$3)",
          [id, id, id],
        );
      const input = {
        table: "account_identity_history",
        kind: "rows",
        columns: recorded.schemas.account_identity_history!.columns.map(
          (column) => column.name,
        ),
        encoding: "lossless-v1",
        cursor: ["9007199254740993"],
      };
      const a = await exported({ table: input.table, kind: "revision" });
      const actual = await exported({ ...input, revision: a.revision });
      assert.deepEqual(actual.rows, recorded.wide);
      assert.equal(actual.rows.length, 1);
      await db.query("DELETE FROM app.account_identity");
      await db.query(
        "INSERT INTO app.account_identity(account,name,captured_at) VALUES('large',$1,1)",
        ["x".repeat(2 * 1024 * 1024)],
      );
      assert.equal(
        (
          await native.export({
            table: "account_identity",
            kind: "rows",
            columns: ["name"],
          })
        ).status,
        413,
      );
    });

    it("matches non-finite REAL refusal and schema-drift refusal", async () => {
      // Plain JSON has no spelling for a non-finite REAL and carries it as
      // null; lossless-v1 promises the exact value, so it refuses the page.
      await db.query("DELETE FROM app.subnet_burn_history");
      await db.query(
        "INSERT INTO app.subnet_burn_history(netuid,observed_at,burn_tao) VALUES(1,1,'Infinity'::float8)",
      );
      const input = {
        table: "subnet_burn_history",
        kind: "rows",
        columns: ["burn_tao"],
      };
      assert.deepEqual((await exported(input)).rows, [[null]]);
      assert.equal(
        (
          await native.export({
            ...input,
            columns: recorded.schemas.subnet_burn_history!.columns.map(
              (column) => column.name,
            ),
            encoding: "lossless-v1",
          })
        ).status,
        503,
      );
      await db.query(
        "ALTER TABLE app.subnet_burn_history ADD COLUMN unapproved text",
      );
      try {
        assert.equal(
          (await native.export({ table: input.table, kind: "schema" })).status,
          503,
        );
      } finally {
        await db.query(
          "ALTER TABLE app.subnet_burn_history DROP COLUMN unapproved",
        );
        await db.query("DELETE FROM app.subnet_burn_history");
      }
    });
  },
);
