// The account-plane PostgreSQL schema (#13166) against the real engine:
// migration 0055's app.proxies / app.multisigs, whose CHECK constraints still
// hold for their writer; and the proxies and multisigs routes' reads of the
// state schema (ADR 0029 phase 5, migration 0095) -- state.proxies' current
// rows and the Multisig relation events -- through
// createPgAccountProxiesStore / createPgAccountMultisigsStore on a disposable
// database holding the shared relation state fixture.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client, Pool } from "pg";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import {
  openRelationStateDatabase,
  type RelationStateDatabase,
} from "./helpers/pg18-relation-state.ts";
import {
  assertMultisigReads,
  assertProxyReads,
  CAROL,
  keyHex,
} from "./helpers/relation-state-fixture.ts";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import { createPgAccountProxiesStore } from "../src/pg-proxies.ts";
import { createPgAccountMultisigsStore } from "../src/pg-multisigs.ts";

const PARENT = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";
const CHILD = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const OTHER = "5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy";

const url = pg18FixtureUrl();
const control = new Client({
  connectionString: url.toString(),
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
const runtime = createPgStoreRuntime(
  {
    connectionString: url.toString(),
    maxConnections: 1,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 1000,
    statementTimeoutMillis: 5000,
    onIdleError() {},
  },
  (config) => new Pool(config),
);
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

describe("pg account-plane schema and stores", { concurrency: false }, () => {
  before(async () => {
    await control.connect();
    assert.equal(
      (await control.query("SHOW server_version_num")).rows[0]
        .server_version_num,
      "180006",
    );
    assert.equal(
      (
        await control.query(
          "SELECT count(*)::int AS n FROM pg_namespace WHERE nspname='app'",
        )
      ).rows[0].n,
      0,
      "requires disposable fixture",
    );
    await control.query("CREATE SCHEMA app");
    await control.query(migration("0055_proxies_multisigs.sql"));
    await control.query(
      "INSERT INTO app.proxies(delegator, delegate, proxy_type, delay, deposit, captured_at) VALUES " +
        `('${PARENT}', '${CHILD}', 'Staking', 0, '1000000000', 1763000000000), ` +
        `('${PARENT}', '${CHILD}', 'Any', 10, '1000000000', 1763000000000)`,
    );
    await control.query(
      "INSERT INTO app.multisigs(multisig, threshold, signatories, captured_at) VALUES " +
        `('${OTHER}', 2, '["${PARENT}", "${CHILD}"]'::jsonb, 1763000000000), ` +
        `('${PARENT}', NULL, NULL, 1763000000000), ` +
        `('5HGjWAeFDfFCWPsjFQdVV2Msvz2XtMktvgocEZcCj68kUMaw', 1, '["${OTHER}"]'::jsonb, 1763000000000)`,
    );
  });
  after(async () => {
    await control.query("DROP SCHEMA IF EXISTS app CASCADE");
    await control.end();
    await runtime.close();
  });

  it("refuses rows no chain state can produce", async () => {
    for (const [sql, pattern] of [
      // a negative proxy delay
      [
        "INSERT INTO app.proxies(delegator, delegate, proxy_type, delay, captured_at) VALUES ('5Bad', '5X', 'Any', -1, 1763000000000)",
        /check constraint/,
      ],
      // an empty proxy variant
      [
        "INSERT INTO app.proxies(delegator, delegate, proxy_type, delay, captured_at) VALUES ('5Bad', '5X', '', 0, 1763000000000)",
        /check constraint/,
      ],
      // a zero multisig threshold
      [
        "INSERT INTO app.multisigs(multisig, threshold, captured_at) VALUES ('5Bad', 0, 1763000000000)",
        /check constraint/,
      ],
      // a non-array signatory set
      [
        `INSERT INTO app.multisigs(multisig, signatories, captured_at) VALUES ('5Bad', '{"a":1}'::jsonb, 1763000000000)`,
        /check constraint/,
      ],
    ] as const) {
      await assert.rejects(control.query(sql), pattern, sql.slice(0, 60));
    }
  });
});

describe(
  "pg proxies and multisigs from the state schema",
  { concurrency: false },
  () => {
    let fixture: RelationStateDatabase;
    before(async () => {
      fixture = await openRelationStateDatabase();
    });
    after(async () => {
      await fixture.close();
    });

    it("reads one delegator's current proxies, by delegate address", async () => {
      await assertProxyReads(createPgAccountProxiesStore(fixture.state));
    });

    it("reads an account's verified multisigs from any side of their events", async () => {
      await assertMultisigReads(createPgAccountMultisigsStore(fixture.views));
    });

    it("bounds the multisig groups in the database, and serves no multisig from part of its groups", async () => {
      // CAROL's groups: ALICE's and BOB's approvals of the multisig (at
      // least two), and DAVE's claim of an account no composition hashes to.
      const returned: number[] = [];
      const counted = {
        read: {
          async query<T>(text: string, values?: unknown[]): Promise<T[]> {
            const rows = await fixture.views.read.query<T>(text, values);
            returned.push(rows.length);
            return rows;
          },
        },
      };
      const read = (groupCap?: number) =>
        createPgAccountMultisigsStore(counted, { groupCap }).byMember(CAROL);
      const whole = await read();
      assert.equal(whole.length, 1);
      const groups = returned[0]!;
      assert.ok(groups >= 3, `${groups} groups`);
      // A cap of one asks the database for two rows, and it returns two of
      // them; the multisig the row past the bound names is left out, and no
      // other account here is a multisig its composition proves.
      assert.deepEqual(await read(1), []);
      assert.equal(returned[1], 2);
      // A cap of every group reads them all, so the multisig is served.
      assert.deepEqual(await read(groups), whole);
      assert.equal(returned[2], groups);
    });

    it("refuses proxy ranges no Proxy.Proxies read can produce", async () => {
      for (const [values, pattern] of [
        // a delay past the chain's u32
        [`'Any', 4294967296, 1, NULL, 0`, /check constraint/],
        // a deposit past the chain's u64
        [`'Any', 0, 1, NULL, 18446744073709551616`, /check constraint/],
        // an empty variant
        [`'', 0, 1, NULL, 0`, /check constraint/],
        // a range that closes before it opens
        [`'Any', 0, 5, 5, 0`, /check constraint/],
        // a second current row for one definition
        [`'Staking', 0, 30, NULL, 0`, /duplicate key/],
      ] as const) {
        await assert.rejects(
          fixture.control.query(
            "INSERT INTO state.proxies (delegator, delegate, proxy_type, delay, valid_from, valid_to, deposit) " +
              `VALUES (decode('${keyHex(1)}', 'hex'), decode('${keyHex(2)}', 'hex'), ${values})`,
          ),
          pattern,
          values,
        );
      }
    });
  },
);
