// The EVM-associations PostgreSQL schema (#13165) against the real engine:
// migration 0051's app.evm_associations, whose CHECK constraints still hold
// for its writer, and the route's read of the state schema (ADR 0029 phase
// 5, migration 0076) -- every validity range of state.evm_associations for a
// key, through the evm_association_rows view -- by
// createPgEvmAssociationsStore on a disposable database holding the shared
// relation state fixture.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import {
  openRelationStateDatabase,
  type RelationStateDatabase,
} from "./helpers/pg18-relation-state.ts";
import {
  assertEvmAssociationReads,
  H160_HELD,
} from "./helpers/relation-state-fixture.ts";
import { createPgEvmAssociationsStore } from "../src/pg-evm-associations.ts";

const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";
const H160_A = `0x${"ab".repeat(20)}`;
const H160_B = `0x${"cd".repeat(20)}`;

const url = pg18FixtureUrl();
const control = new Client({
  connectionString: url.toString(),
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

describe("pg evm-associations app schema", { concurrency: false }, () => {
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
    await control.query(migration("0051_evm_associations.sql"));
    await control.query(
      "INSERT INTO app.evm_associations(h160, ss58, netuid, uid, associated_at, captured_at) VALUES " +
        `('${H160_A}', '${SS58}', 64, 7, 9000000, 1763000000000), ` +
        `('${H160_A}', NULL, 64, 7, NULL, 1763000000001), ` +
        `('${H160_B}', '${SS58}', 7, 0, 8000000, 1763000000000)`,
    );
  });
  after(async () => {
    await control.query("DROP SCHEMA IF EXISTS app CASCADE");
    await control.end();
  });

  it("refuses an association with a malformed key, identity or stamp", async () => {
    for (const insert of [
      `('not-an-address', NULL, 7, 0, NULL, 1763000000000)`,
      `('0x${"AB".repeat(20)}', NULL, 7, 0, NULL, 1763000000000)`,
      `('${H160_B}', '', 7, 0, NULL, 1763000000000)`,
      `('${H160_B}', NULL, 70000, 0, NULL, 1763000000000)`,
      `('${H160_B}', NULL, 7, 70000, NULL, 1763000000000)`,
      `('${H160_B}', NULL, 7, 0, -1, 1763000000000)`,
      `('${H160_B}', NULL, 7, 1, NULL, 999999999999)`,
    ]) {
      await assert.rejects(
        control.query(
          "INSERT INTO app.evm_associations(h160, ss58, netuid, uid, associated_at, captured_at) VALUES " +
            insert,
        ),
        /check constraint/,
      );
    }
  });

  it("a second capture of the same (netuid, uid) at the same stamp is refused", async () => {
    await assert.rejects(
      control.query(
        "INSERT INTO app.evm_associations(h160, ss58, netuid, uid, associated_at, captured_at) VALUES " +
          `('${H160_B}', NULL, 64, 7, NULL, 1763000000001)`,
      ),
      /duplicate key/,
    );
  });
});

describe(
  "pg evm associations from the state schema",
  { concurrency: false },
  () => {
    let fixture: RelationStateDatabase;
    before(async () => {
      fixture = await openRelationStateDatabase();
    });
    after(async () => {
      await fixture.close();
    });

    it("reads a key's ranges newest first, with the time each was first observed", async () => {
      await assertEvmAssociationReads(
        createPgEvmAssociationsStore(fixture.views),
      );
    });

    it("refuses association ranges no storage read can produce", async () => {
      for (const [values, pattern] of [
        // an EVM key that is not an H160
        [`70, 7, 1, NULL, '\\x00', 1`, /check constraint/],
        // a uid past the u16
        [
          `70, 65536, 1, NULL, decode('${H160_HELD.slice(2)}', 'hex'), 1`,
          /check constraint/,
        ],
        // a second current association for one (netuid, uid)
        [
          `64, 7, 30, NULL, decode('${H160_HELD.slice(2)}', 'hex'), 1`,
          /duplicate key/,
        ],
      ] as const) {
        await assert.rejects(
          fixture.control.query(
            "INSERT INTO state.evm_associations (netuid, uid, valid_from, valid_to, evm_key, associated_block) " +
              `VALUES (${values})`,
          ),
          pattern,
          values,
        );
      }
    });
  },
);
