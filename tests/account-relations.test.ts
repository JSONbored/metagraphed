// The relation reads and their serving builders (ADR 0029 phase 5) over
// migration 0095 on PostgreSQL itself (PGlite): an account's relations from
// both sides, keyset pages, the admin actions, and a multisig's signatories
// kept only where their hash is the multisig, checked against a real finney
// multisig (block 9,626,669, extrinsic 20).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, test } from "vitest";
import {
  buildAccountRelations,
  buildAdminActions,
  loadAccountRelations,
  loadAdminActions,
  multisigAccount,
  parseRelationsCursor,
} from "../src/account-relations.ts";
import { createPgRelationsStore } from "../src/pg-relations.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { decodeSs58, encodeAccountId32 } from "../src/ss58.ts";
import {
  AccountRelationsArtifactSchema,
  AdminActionsArtifactSchema,
} from "../schemas-src/routes/account-relations.ts";

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

/** finney block 9,626,669: Multisig.as_multi(threshold 2, [5DFC.., 5HmM..])
 * signed by 5Geo.., whose NewMultisig names multisig 5GG1... */
const REAL = {
  multisig: "5GG1pRKrVYv4EWwRyjmypkn82Rsg9Pt1gwo2QoQHUEP2mKvd",
  approving: "5GeoGiGEvUEQqTfTaUsvXqMQD4zVMNeYtYqMN8JLaMfiDp4J",
  others: [
    "5DFCNQmzRedo6hbZci4PTFMRuQJQ5PX6f6WrJBxDCDU3yBzS",
    "5HmM1uSj2jxKkiYGKv3xSLAMamCQ7PdAEmKYCt2MhP5PgmQb",
  ],
};
const key = (ss58: string) => decodeSs58(ss58)!.publicKey;
const asArgs = (ss58: string) => [[...key(ss58)]];
const hex = (ss58: string) => Buffer.from(key(ss58)).toString("hex");

describe("account relations and admin actions", () => {
  let db: PGlite;
  const query = async <T>(text: string, values: unknown[] = []) =>
    (await db.query<T>(toPositionalPlaceholders(text), values)).rows;
  let env: { RELATIONS_STORE: ReturnType<typeof createPgRelationsStore> };

  beforeAll(async () => {
    db = new PGlite();
    for (const name of [
      "0057_chain_core.sql",
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0095_state_relations.sql",
      "0120_stake_transfer_relations.sql",
    ])
      await db.exec(migration(name));
    await db.exec(`
      SELECT chain.ensure_partitions('finney', 9626600, 9626700);
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      VALUES (decode('${hex(REAL.approving)}', 'hex'), '${REAL.approving}', 'finney', 0);
      INSERT INTO chain.event_kinds (pallet, name) VALUES
        ('Multisig', 'NewMultisig'), ('Proxy', 'ProxyAdded'), ('Sudo', 'Sudid');
      INSERT INTO chain.calls (pallet, name) VALUES
        ('Multisig', 'as_multi'), ('AdminUtils', 'sudo_set_tempo');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, produced_at,
        extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(1796124096 + (b - 9626669) * 12), 1, 1, 0, 0, now()
      FROM generate_series(9626660, 9626670) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      VALUES ('finney', 'events', 9626660, 9626670);`);
    // The multisig, with a decoy composition beside the real one, as a batch
    // of two multisig calls would leave.
    await query(
      `INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index, signer, call, success, args)
       VALUES ('finney', 9626669, 20, 1, 1, true, ?::jsonb),
              ('finney', 9626669, 21, 1, 2, true, ?::jsonb)`,
      [
        JSON.stringify([
          { name: "threshold", type: "u16", value: 2 },
          {
            name: "other_signatories",
            type: "Vec<AccountId32>",
            value: REAL.others.map(asArgs),
          },
          {
            name: "call",
            type: "RuntimeCall",
            value: {
              name: "Multisig",
              values: [
                {
                  name: "as_multi",
                  values: {
                    threshold: 3,
                    other_signatories: [asArgs(REAL.others[0]!)],
                  },
                },
              ],
            },
          },
        ]),
        JSON.stringify([
          { name: "netuid", type: "NetUid", value: 19 },
          { name: "tempo", type: "u16", value: 99 },
        ]),
      ],
    );
    await query(
      `INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args)
       VALUES ('finney', 9626669, 330, 1, 1, 20, ?::jsonb),
              ('finney', 9626661, 5, 2, 0, NULL, ?::jsonb),
              ('finney', 9626662, 5, 2, 0, NULL, ?::jsonb)`,
      [
        JSON.stringify({
          approving: asArgs(REAL.approving),
          multisig: asArgs(REAL.multisig),
          call_hash: Array(32).fill(7),
        }),
        JSON.stringify({
          delegator: asArgs(REAL.approving),
          delegatee: asArgs(REAL.others[0]!),
          proxy_type: { name: "Staking", values: [] },
          delay: 0,
        }),
        JSON.stringify({
          delegator: asArgs(REAL.others[1]!),
          delegatee: asArgs(REAL.approving),
          proxy_type: { name: "Any", values: [] },
          delay: 0,
        }),
      ],
    );
    // The `state` source's own search_path.
    await db.exec("SET search_path TO state");
    env = { RELATIONS_STORE: createPgRelationsStore({ read: { query } }) };
  });

  test("a signatory finds the multisigs that name it, approving or not", async () => {
    const rows = await query<{ n: number }>(
      `SELECT count(*)::int AS n FROM relation_events WHERE family = 'multisig'
         AND (detail -> 'multisig') @> ?::jsonb`,
      [JSON.stringify([{ other_signatories: [hex(REAL.others[1]!)] }])],
    );
    assert.deepEqual(rows, [{ n: 1 }]);
  });

  test("pallet_multisig's account id, reproduced from a real finney multisig", () => {
    const account = multisigAccount(
      [REAL.approving, ...REAL.others].map(key),
      2,
    );
    assert.equal(encodeAccountId32(account), REAL.multisig);
  });

  test("an account's relations, from either side, newest first, in pages", async () => {
    const options = { family: null, before: null, limit: 2 };
    const loaded = await loadAccountRelations(env, REAL.approving, options);
    assert.ok(loaded);
    const first = AccountRelationsArtifactSchema.parse(
      buildAccountRelations(loaded.page, REAL.approving, loaded.publicKey, {
        family: null,
        limit: 2,
      }),
    );
    assert.deepEqual(first.coverage, {
      complete_from: 9626660,
      complete_through: 9626670,
      derived: true,
    });
    assert.deepEqual(
      first.events.map((e) => [e.block_number, e.family, e.role]),
      [
        [9626669, "multisig", "counterparty"],
        [9626662, "proxy", "counterparty"],
      ],
    );
    const multisig = first.events[0]!;
    assert.equal(multisig.account, REAL.multisig);
    assert.equal(multisig.counterparty, REAL.approving);
    assert.equal(multisig.item, `0x${"07".repeat(32)}`);
    assert.equal(multisig.observed_at, "2026-12-01T11:21:36.000Z");
    assert.deepEqual(multisig.multisig, {
      threshold: 2,
      signatories: [REAL.approving, ...REAL.others].sort((a, b) =>
        hex(a) < hex(b) ? -1 : 1,
      ),
    });
    assert.equal(first.next_cursor, "9626662.5");
    const second = buildAccountRelations(
      (await loadAccountRelations(env, REAL.approving, {
        ...options,
        before: parseRelationsCursor(first.next_cursor),
      }))!.page,
      REAL.approving,
      hex(REAL.approving),
      { family: null, limit: 2 },
    );
    assert.deepEqual(
      second.events.map((e) => [e.block_number, e.role, e.counterparty]),
      [[9626661, "account", REAL.others[0]]],
    );
    assert.equal(second.next_cursor, null);
    const proxies = await loadAccountRelations(env, REAL.approving, {
      family: "multisig",
      before: null,
      limit: 10,
    });
    assert.equal(proxies!.page.rows.length, 1);
  });

  test("no store is the decline: null counts and no rows, never an empty history", async () => {
    const artifact = AccountRelationsArtifactSchema.parse(
      buildAccountRelations(
        await loadAccountRelations({}, REAL.approving, {
          family: null,
          before: null,
          limit: 50,
        }).then((l) => l?.page ?? null),
        REAL.approving,
        hex(REAL.approving),
        { family: null, limit: 50 },
      ),
    );
    assert.equal(artifact.coverage, null);
    assert.equal(artifact.event_count, null);
    assert.deepEqual(artifact.events, []);
    assert.throws(() => parseRelationsCursor("9626662"), /cursor/);
  });

  test("admin actions, for every subnet or one", async () => {
    const all = AdminActionsArtifactSchema.parse(
      buildAdminActions(
        await loadAdminActions(env, { netuid: null, before: null, limit: 50 }),
        { netuid: null, limit: 50 },
      ),
    );
    assert.deepEqual(all.actions, [
      {
        block_number: 9626669,
        extrinsic_index: 21,
        observed_at: "2026-12-01T11:21:36.000Z",
        signer: REAL.approving,
        via: null,
        pallet: "AdminUtils",
        call: "sudo_set_tempo",
        netuid: 19,
        success: true,
        args: { netuid: 19, tempo: 99 },
      },
    ]);
    const other = await loadAdminActions(env, {
      netuid: 18,
      before: null,
      limit: 50,
    });
    assert.deepEqual(other!.rows, []);
  });
});
