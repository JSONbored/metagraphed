// The EVM-associations read (#13165) against the real engine: the route's
// read of the state schema (ADR 0029 phase 5, migration 0095) -- every
// validity range of state.evm_associations for a key, through the
// evm_association_rows view -- by createPgEvmAssociationsStore on a
// disposable database holding the shared relation state fixture. Migration
// 0051's app.evm_associations was never written, and 0107 drops it.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  openRelationStateDatabase,
  type RelationStateDatabase,
} from "./helpers/pg18-relation-state.ts";
import {
  assertEvmAssociationReads,
  H160_HELD,
} from "./helpers/relation-state-fixture.ts";
import { createPgEvmAssociationsStore } from "../src/pg-evm-associations.ts";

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
