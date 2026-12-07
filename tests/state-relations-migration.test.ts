// Migration 0095's derivation of accounts, identity and relations from the
// chain core (ADR 0029 phase 5), on the chain core's plain-PostgreSQL shape
// (0057's partitions; tests/state-relations.tsdb.ts runs it on TimescaleDB's
// columnstore).
//
// The event arguments are the decoded SCALE values the chain core holds, in
// the shapes the producer writes them (metagraphed/poller decode.rs,
// serde_json of scale_value): an AccountId32 is [[32 bytes]], an H256 [32
// bytes] in one array, a [u8; 32] call hash bare, a NetUid or balance a
// number or a one-element array, an Option or enum {"name", "values"}, an
// event with unnamed fields an array; a top-level call's arguments are
// [{"name", "type", "value"}] and a dispatched call's a variant tree.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import {
  buildGammaBalanceHistory,
  buildGammaDepositHistory,
} from "../src/gamma-ledger.ts";
import { createPgGammaLedgerStore } from "../src/pg-gamma-ledger.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

const bytes = (n: number, length = 32) => Array<number>(length).fill(n);
const hex = (n: number, length = 32) =>
  n.toString(16).padStart(2, "0").repeat(length);
/** An AccountId32 as the chain core holds it. */
const account = (n: number) => [bytes(n)];
const utf8 = (text: string) => [...new TextEncoder().encode(text)];

const KINDS = [
  ["Proxy", "ProxyAdded"],
  ["Proxy", "PureCreated"],
  ["SubtensorModule", "ChainIdentitySet"],
  ["Multisig", "NewMultisig"],
  ["SubtensorModule", "EvmKeyAssociated"],
  ["SubtensorModule", "SubnetLeaseCreated"],
  ["Crowdloan", "Contributed"],
  ["LimitOrders", "OrderExecuted"],
  ["SubtensorModule", "GammaMinted"],
  ["SubtensorModule", "GammaDeposited"],
  ["SubtensorModule", "GammaWithdrawn"],
  ["SubtensorModule", "GammaTransferred"],
  ["SubtensorModule", "GammaSpent"],
  ["SubtensorModule", "GammaMoved"],
  ["SubtensorModule", "GammaDepositClosed"],
  ["SubtensorModule", "StakeTransferred"],
  ["SubtensorModule", "StakeSwapped"],
  ["Swap", "LiquidityModified"],
  ["SubtensorModule", "ColdkeySwapped"],
  ["SubtensorModule", "HotkeyDisassociated"],
  ["Balances", "Transfer"],
  ["Sudo", "Sudid"],
  ["Multisig", "MultisigExecuted"],
  ["Proxy", "ProxyExecuted"],
  ["System", "ExtrinsicSuccess"],
] as const;
const CALLS = [
  ["SubtensorModule", "set_identity"],
  ["Proxy", "proxy"],
  ["AdminUtils", "sudo_set_tempo"],
  ["Sudo", "sudo"],
  ["Sudo", "set_key"],
  ["Balances", "transfer_keep_alive"],
  ["Multisig", "as_multi"],
] as const;

interface Event {
  index: number;
  kind: (typeof KINDS)[number][1];
  extrinsic?: number;
  args: unknown;
}
interface Extrinsic {
  index: number;
  call: (typeof CALLS)[number][1];
  args: unknown;
  success?: boolean;
}

describe("migration 0095: relations derived from the chain core", () => {
  let db: PGlite;
  const kind = new Map<string, number>();
  const call = new Map<string, number>();

  async function block(
    number: number,
    extrinsics: Extrinsic[],
    events: Event[],
    network = "finney",
  ) {
    await db.query("SELECT chain.ensure_partitions($1, $2, $2)", [
      network,
      number,
    ]);
    await db.query(
      `INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, produced_at,
         extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
       VALUES ($1, $2, decode(lpad(to_hex($2::bigint), 64, '0'), 'hex'), 497, now(), $3, $4, 0, 0, now())
       ON CONFLICT DO NOTHING`,
      [network, number, extrinsics.length, events.length],
    );
    if (extrinsics.length > 0)
      await db.query(
        `INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index, signer, call, success, args)
         SELECT $1, $2, x.i, 1, x.c, x.ok, x.a
         FROM jsonb_to_recordset($3::jsonb) AS x(i integer, c smallint, ok boolean, a jsonb)
         ON CONFLICT DO NOTHING`,
        [
          network,
          number,
          JSON.stringify(
            extrinsics.map((x) => ({
              i: x.index,
              c: call.get(x.call),
              ok: x.success ?? true,
              a: x.args,
            })),
          ),
        ],
      );
    await db.query(
      `INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args)
       SELECT $1, $2, e.i, e.k, CASE WHEN e.x IS NULL THEN 0 ELSE 1 END, e.x, e.a
       FROM jsonb_to_recordset($3::jsonb) AS e(i integer, k smallint, x integer, a jsonb)
       ON CONFLICT DO NOTHING`,
      [
        network,
        number,
        JSON.stringify(
          events.map((e) => ({
            i: e.index,
            k: kind.get(e.kind),
            x: e.extrinsic ?? null,
            a: e.args,
          })),
        ),
      ],
    );
  }

  /** Block 100: an identity set through a proxy-free call, a proxy added, a
   * multisig opened through a proxy, and a balance transfer. */
  const block100 = () =>
    block(
      100,
      [
        {
          index: 1,
          call: "set_identity",
          args: [
            { name: "name", type: "Vec<u8>", value: utf8("Alice") },
            {
              name: "url",
              type: "Vec<u8>",
              value: utf8("https://alice.example"),
            },
            { name: "github_repo", type: "Vec<u8>", value: [] },
            { name: "image", type: "Vec<u8>", value: [] },
            { name: "discord", type: "Vec<u8>", value: utf8("alice#1") },
            { name: "description", type: "Vec<u8>", value: utf8("validator") },
            { name: "additional", type: "Vec<u8>", value: [0xff, 0xfe] },
          ],
        },
        {
          index: 2,
          call: "proxy",
          args: [
            { name: "real", type: "AccountId32", value: account(9) },
            {
              name: "force_proxy_type",
              type: "Option<ProxyType>",
              value: { name: "None", values: [] },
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
                      threshold: 2,
                      other_signatories: [account(6), account(8)],
                      maybe_timepoint: { name: "None", values: [] },
                      call: {
                        name: "System",
                        values: [{ name: "remark", values: { remark: [1] } }],
                      },
                      max_weight: { ref_time: 1, proof_size: 1 },
                    },
                  },
                ],
              },
            },
          ],
        },
        { index: 3, call: "transfer_keep_alive", args: [] },
      ],
      [
        {
          index: 0,
          kind: "ChainIdentitySet",
          extrinsic: 1,
          args: [account(3)],
        },
        {
          index: 1,
          kind: "ProxyAdded",
          extrinsic: 2,
          args: {
            delegator: account(1),
            delegatee: account(2),
            proxy_type: { name: "Staking", values: [] },
            delay: 0,
          },
        },
        {
          index: 2,
          kind: "NewMultisig",
          extrinsic: 2,
          args: {
            approving: account(4),
            multisig: account(5),
            call_hash: bytes(7),
          },
        },
        {
          index: 3,
          kind: "Transfer",
          extrinsic: 3,
          args: { from: account(1), to: account(2), amount: 5 },
        },
        { index: 4, kind: "ExtrinsicSuccess", extrinsic: 3, args: {} },
      ],
    );

  /** Block 101: an EVM key, a lease, a contribution, an order, a gamma mint,
   * a removed-era liquidity change, a coldkey swap and three admin calls. */
  const block101 = () =>
    block(
      101,
      [
        {
          index: 0,
          call: "sudo_set_tempo",
          args: [
            { name: "netuid", type: "NetUid", value: 12 },
            { name: "tempo", type: "u16", value: 360 },
          ],
        },
        {
          index: 1,
          call: "sudo",
          args: [
            {
              name: "call",
              type: "RuntimeCall",
              value: {
                name: "AdminUtils",
                values: [
                  {
                    name: "sudo_set_max_allowed_uids",
                    values: { netuid: [7], max_allowed_uids: 256 },
                  },
                ],
              },
            },
          ],
        },
        {
          index: 2,
          call: "set_key",
          args: [
            {
              name: "new",
              type: "MultiAddress",
              value: { name: "Id", values: [account(20)] },
            },
          ],
        },
      ],
      [
        {
          index: 0,
          kind: "EvmKeyAssociated",
          args: {
            netuid: [5],
            hotkey: account(10),
            evm_key: [bytes(0xab, 20)],
            block_associated: 123,
          },
        },
        {
          index: 1,
          kind: "SubnetLeaseCreated",
          args: {
            beneficiary: account(11),
            lease_id: 3,
            netuid: [7],
            end_block: { name: "Some", values: [1000] },
          },
        },
        {
          index: 2,
          kind: "Contributed",
          args: {
            crowdloan_id: 4,
            contributor: account(12),
            amount: 1_000_000_000,
          },
        },
        {
          index: 3,
          kind: "OrderExecuted",
          args: {
            order_id: [bytes(0x33)],
            signer: account(13),
            netuid: [2],
            order_type: { name: "LimitBuy", values: [] },
            amount_in: 5,
            amount_out: 6,
          },
        },
        {
          index: 4,
          kind: "GammaMinted",
          args: {
            netuid: [3],
            coldkey: account(14),
            hotkey: account(15),
            daily_spend_cap: { name: "None", values: [] },
            tao: [1],
            alpha: [2],
            value: [3],
            gamma: ["18446744073709551615"],
          },
        },
        {
          index: 5,
          kind: "LiquidityModified",
          args: {
            coldkey: account(16),
            hotkey: account(17),
            netuid: [1],
            position_id: [99],
            liquidity: -5,
            tao: -1,
            alpha: 2,
          },
        },
        {
          index: 6,
          kind: "ColdkeySwapped",
          args: { old_coldkey: account(18), new_coldkey: account(19) },
        },
        {
          index: 7,
          kind: "Sudid",
          extrinsic: 1,
          args: {
            sudo_result: {
              name: "Err",
              values: [{ name: "BadOrigin", values: [] }],
            },
          },
        },
        {
          index: 8,
          kind: "Sudid",
          extrinsic: 2,
          args: { sudo_result: { name: "Ok", values: [[]] } },
        },
      ],
    );

  const relations = async () =>
    (
      await db.query<Record<string, unknown>>(
        `SELECT block_number::int AS block, event_index AS idx, family,
           encode(account, 'hex') AS account, encode(counterparty, 'hex') AS counterparty, netuid,
           encode(item_hash, 'hex') AS item_hash, item_id::text, amount::text, detail
         FROM state.relation_events ORDER BY block_number, event_index`,
      )
    ).rows;

  beforeEach(async () => {
    db = new PGlite();
    for (const name of [
      "0057_chain_core.sql",
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0064_chain_core_extrinsic_keys.sql",
    ])
      await db.exec(migration(name));
    await db.exec(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      VALUES (decode(repeat('01', 32), 'hex'), '5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM', 'finney', 0)`);
    kind.clear();
    call.clear();
    for (const [pallet, name] of KINDS) {
      const { rows } = await db.query<{ kind: number }>(
        "INSERT INTO chain.event_kinds (pallet, name) VALUES ($1, $2) RETURNING kind",
        [pallet, name],
      );
      kind.set(name, rows[0]!.kind);
    }
    for (const [pallet, name] of CALLS) {
      const { rows } = await db.query<{ call: number }>(
        "INSERT INTO chain.calls (pallet, name) VALUES ($1, $2) RETURNING call",
        [pallet, name],
      );
      call.set(name, rows[0]!.call);
    }
  });

  test("decodes every family's keys from the shapes the chain core holds", async () => {
    await db.exec(migration("0095_state_relations.sql"));
    await block100();
    await block101();
    const rows = await relations();
    assert.deepEqual(
      rows.map((r) => [r.block, r.idx, r.family]),
      [
        [100, 0, "identity"],
        [100, 1, "proxy"],
        [100, 2, "multisig"],
        [101, 0, "evm"],
        [101, 1, "lease"],
        [101, 2, "crowdloan"],
        [101, 3, "limit_order"],
        [101, 4, "gamma"],
        [101, 5, "liquidity"],
        [101, 6, "key_swap"],
      ],
      "every relation event, and nothing else (no transfer, no Sudid)",
    );
    const at = (block: number, idx: number) =>
      rows.find((r) => r.block === block && r.idx === idx)!;
    assert.deepEqual(at(100, 0), {
      block: 100,
      idx: 0,
      family: "identity",
      account: hex(3),
      counterparty: null,
      netuid: null,
      item_hash: null,
      item_id: null,
      amount: null,
      detail: {
        identity: {
          name: "Alice",
          url: "https://alice.example",
          github_repo: "",
          image: "",
          discord: "alice#1",
          description: "validator",
          // 0xff 0xfe is not UTF-8: unknown, never mojibake.
          additional: null,
        },
      },
    });
    assert.equal(at(100, 1).account, hex(1));
    assert.equal(at(100, 1).counterparty, hex(2));
    assert.deepEqual(at(100, 2), {
      block: 100,
      idx: 2,
      family: "multisig",
      account: hex(5),
      counterparty: hex(4),
      netuid: null,
      item_hash: hex(7),
      item_id: null,
      amount: null,
      detail: {
        multisig: [{ threshold: 2, other_signatories: [hex(6), hex(8)] }],
      },
    });
    assert.deepEqual(
      [at(101, 0).account, at(101, 0).netuid, at(101, 0).item_hash],
      [hex(10), 5, hex(0xab, 20)],
    );
    assert.deepEqual(
      [at(101, 1).account, at(101, 1).netuid, at(101, 1).item_id],
      [hex(11), 7, "3"],
    );
    assert.deepEqual(
      [at(101, 2).account, at(101, 2).item_id, at(101, 2).amount],
      [hex(12), "4", "1000000000"],
    );
    assert.deepEqual(
      [
        at(101, 3).account,
        at(101, 3).netuid,
        at(101, 3).item_hash,
        at(101, 3).amount,
      ],
      [hex(13), 2, hex(0x33), "5"],
    );
    assert.deepEqual(
      [
        at(101, 4).account,
        at(101, 4).counterparty,
        at(101, 4).netuid,
        at(101, 4).amount,
      ],
      [hex(14), hex(15), 3, "18446744073709551615"],
    );
    assert.deepEqual(
      [
        at(101, 5).account,
        at(101, 5).netuid,
        at(101, 5).item_id,
        at(101, 5).amount,
      ],
      [hex(16), 1, "99", "-5"],
    );
    assert.deepEqual(
      [at(101, 6).account, at(101, 6).counterparty],
      [hex(18), hex(19)],
    );

    const admin = await db.query<Record<string, unknown>>(
      `SELECT block_number::int AS block, extrinsic_index AS idx, signer::int, via, pallet, call, netuid,
         success, args FROM state.admin_actions ORDER BY 1, 2`,
    );
    assert.deepEqual(admin.rows, [
      {
        block: 101,
        idx: 0,
        signer: 1,
        via: null,
        pallet: "AdminUtils",
        call: "sudo_set_tempo",
        netuid: 12,
        success: true,
        args: { netuid: 12, tempo: 360 },
      },
      {
        block: 101,
        idx: 1,
        signer: 1,
        via: "Sudo.sudo",
        pallet: "AdminUtils",
        call: "sudo_set_max_allowed_uids",
        netuid: 7,
        // The extrinsic succeeded; the call it dispatched did not.
        success: false,
        args: { netuid: [7], max_allowed_uids: 256 },
      },
      {
        block: 101,
        idx: 2,
        signer: 1,
        via: null,
        pallet: "Sudo",
        call: "set_key",
        netuid: null,
        success: true,
        args: { new: { name: "Id", values: [account(20)] } },
      },
    ]);
  });

  test("fills the rows held before it, a slice per insert, and derives a re-sent row once", async () => {
    await block100();
    await db.exec(migration("0095_state_relations.sql"));
    const fill = await db.query(
      "SELECT network_id, first_block::int, last_block::int, pending_through::int FROM state.relation_fill",
    );
    assert.deepEqual(fill.rows, [
      {
        network_id: "finney",
        first_block: 100,
        last_block: 100,
        pending_through: 100,
      },
    ]);
    assert.equal(
      (await relations()).length,
      0,
      "the file itself derives nothing",
    );
    await block101();
    assert.equal((await relations()).length, 10);
    assert.deepEqual(
      (await db.query("SELECT pending_through::int FROM state.relation_fill"))
        .rows,
      [{ pending_through: 99 }],
    );
    // The producer re-sending a block it already sent changes nothing.
    await db.query(
      "DELETE FROM chain.events WHERE block_number = 101 AND event_index = 6",
    );
    await block101();
    assert.equal((await relations()).length, 10);
    // A testnet block is its own network's.
    await block(
      100,
      [],
      [
        {
          index: 0,
          kind: "ProxyAdded",
          args: {
            delegator: account(1),
            delegatee: account(2),
            proxy_type: { name: "Any", values: [] },
            delay: 5,
          },
        },
      ],
      "testnet",
    );
    const testnet = await db.query(
      "SELECT count(*)::int AS n FROM state.relation_events WHERE network_id = 'testnet'",
    );
    assert.deepEqual(testnet.rows, [{ n: 1 }]);
  });

  test("migration 0120: a refill derives the stake transfers and swaps held before it, the trigger every later one", async () => {
    await db.exec(migration("0095_state_relations.sql"));
    await db.exec(`
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      VALUES ('finney', 'events', 102, 103)`);
    // Unnamed tuples, as the chain core holds both events.
    await block(
      102,
      [],
      [
        {
          // origin, destination, hotkey, origin and destination subnet,
          // amount.
          index: 0,
          kind: "StakeTransferred",
          args: [account(20), account(21), account(22), [3], [4], 900],
        },
        {
          // coldkey, hotkey, origin and destination subnet, amount.
          index: 1,
          kind: "StakeSwapped",
          args: [account(20), account(22), 3, 5, [400]],
        },
      ],
    );
    assert.equal((await relations()).length, 0, "0095 does not know the kinds");

    await db.exec(migration("0120_stake_transfer_relations.sql"));
    const refill = async () =>
      (
        await db.query(
          `SELECT network_id, family, first_block::int AS first, last_block::int AS last,
             pending_through::int AS pending FROM state.relation_refill`,
        )
      ).rows;
    const coverage = async () =>
      (
        await db.query(
          "SELECT derived, refilling FROM state.relation_coverage WHERE network_id = 'finney'",
        )
      ).rows;
    assert.deepEqual(await refill(), [
      {
        network_id: "finney",
        family: "stake",
        first: 102,
        last: 102,
        pending: 102,
      },
    ]);
    // The families 0095 knew stay derived; the stake family is refilling.
    assert.deepEqual(await coverage(), [
      { derived: true, refilling: ["stake"] },
    ]);
    assert.equal(
      (await relations()).length,
      0,
      "the file derives nothing itself",
    );

    // The next insert derives its own events and the refill's slice.
    await block(
      103,
      [],
      [
        {
          index: 0,
          kind: "StakeTransferred",
          args: [account(21), account(23), account(22), [4], [4], [50]],
        },
      ],
    );
    assert.deepEqual(
      (await relations()).map((r) => [
        r.block,
        r.idx,
        r.family,
        r.account,
        r.counterparty,
        r.netuid,
        r.amount,
      ]),
      [
        [102, 0, "stake", hex(20), hex(21), 3, "900"],
        [102, 1, "stake", hex(20), hex(22), 3, "400"],
        [103, 0, "stake", hex(21), hex(23), 4, "50"],
      ],
    );
    assert.deepEqual(await refill(), [
      {
        network_id: "finney",
        family: "stake",
        first: 102,
        last: 102,
        pending: 101,
      },
    ]);
    assert.deepEqual(await coverage(), [{ derived: true, refilling: [] }]);

    // The family CHECK still refuses a family nothing derives.
    await assert.rejects(
      db.query(
        "INSERT INTO state.relation_event_kinds (pallet, name, family) VALUES ('X', 'Y', 'nope')",
      ),
      /relation_event_kinds_family_check/,
    );
  });

  test("migration 0120: a refill slice that fails is a miss, and the refill moves on", async () => {
    await db.exec(migration("0095_state_relations.sql"));
    await block(
      102,
      [],
      [
        {
          index: 0,
          kind: "StakeTransferred",
          args: [account(20), account(21), account(22), [3], [4], 900],
        },
      ],
    );
    await db.exec(migration("0120_stake_transfer_relations.sql"));
    // A slice that cannot write: the derived table refuses the stake rows.
    await db.exec(
      "ALTER TABLE state.relation_events ADD CONSTRAINT no_stake CHECK (family <> 'stake') NOT VALID",
    );
    await db.exec("SELECT state.fill_relation_refill()");
    assert.deepEqual(
      (
        await db.query(
          "SELECT first_block::int AS first, last_block::int AS last FROM state.relation_misses",
        )
      ).rows,
      [{ first: 102, last: 102 }],
    );
    assert.deepEqual(
      (
        await db.query(
          "SELECT pending_through::int AS pending FROM state.relation_refill",
        )
      ).rows,
      [{ pending: 101 }],
    );
    // The miss is every family's: retried, it derives the stake row.
    await db.exec("ALTER TABLE state.relation_events DROP CONSTRAINT no_stake");
    await db.exec(
      "UPDATE state.relation_misses SET retry_at = now() - interval '1 second'",
    );
    await db.exec("SELECT state.fill_relations()");
    assert.equal((await relations()).length, 1);
    assert.deepEqual(
      (await db.query("SELECT count(*)::int AS n FROM state.relation_misses"))
        .rows,
      [{ n: 0 }],
    );
  });

  test("migration 0126: an insert no longer runs a refill slice; the refill job does, each slice committed", async () => {
    await db.exec(migration("0095_state_relations.sql"));
    await db.exec(`
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      VALUES ('finney', 'events', 100, 103)`);
    for (const n of [100, 101, 102])
      await block(
        n,
        [],
        [
          {
            index: 0,
            kind: "StakeTransferred",
            args: [account(20), account(21), account(22), [3], [4], n],
          },
        ],
      );
    await db.exec(migration("0120_stake_transfer_relations.sql"));
    await db.exec(migration("0126_relation_refill_job.sql"));
    const pending = async () =>
      (
        await db.query<{ pending: number }>(
          "SELECT pending_through::int AS pending FROM state.relation_refill",
        )
      ).rows.map((r) => r.pending);
    const stakeBlocks = async () =>
      (await relations())
        .filter((r) => r.family === "stake")
        .map((r) => r.block);
    assert.deepEqual(await pending(), [102]);

    // The next insert derives its own events and nothing older: the slice
    // that once ran here is the job's.
    await block(
      103,
      [],
      [
        {
          index: 0,
          kind: "StakeTransferred",
          args: [account(21), account(23), account(22), [4], [4], [50]],
        },
      ],
    );
    assert.deepEqual(await stakeBlocks(), [103]);
    assert.deepEqual(await pending(), [102], "the insert ran no slice");

    // A spent budget runs nothing.
    await db.exec(
      `CALL state.run_relation_refills(0, '{"budget": "0 seconds"}')`,
    );
    assert.deepEqual(await pending(), [102]);

    // The job takes slices until the refill is whole, then stops.
    await db.exec("CALL state.run_relation_refills(0, '{}')");
    assert.deepEqual(await pending(), [99]);
    assert.deepEqual(await stakeBlocks(), [100, 101, 102, 103]);
    assert.deepEqual(
      (
        await db.query(
          "SELECT refilling FROM state.relation_coverage WHERE network_id = 'finney'",
        )
      ).rows,
      [{ refilling: [] }],
    );
    // Nothing pending: a run is a no-op.
    await db.exec("CALL state.run_relation_refills(0, NULL)");
    assert.deepEqual(await pending(), [99]);
  });

  test("migration 0124: a spec 499 hotkey release is a key_swap relation of its coldkey and hotkey", async () => {
    await db.exec(migration("0095_state_relations.sql"));
    const released = (
      index: number,
      coldkey: number,
      hotkey: number,
    ): Event => ({
      index,
      kind: "HotkeyDisassociated",
      args: { coldkey: account(coldkey), hotkey: account(hotkey) },
    });
    await block(102, [], [released(0, 21, 22)]);
    assert.equal((await relations()).length, 0, "0095 does not know the kind");
    await db.exec(migration("0124_hotkey_disassociated_relations.sql"));
    await block(103, [], [released(0, 21, 23)]);
    assert.deepEqual(
      (await relations()).map((r) => [
        r.block,
        r.idx,
        r.family,
        r.account,
        r.counterparty,
        r.netuid,
        r.amount,
      ]),
      [
        [102, 0, "key_swap", hex(21), hex(22), null, null],
        [103, 0, "key_swap", hex(21), hex(23), null, null],
      ],
      "the held event once by the file, the later one by the trigger",
    );
    // Applied again, the file adds nothing.
    await db.exec(migration("0124_hotkey_disassociated_relations.sql"));
    assert.equal((await relations()).length, 2);
  });

  test("migration 0115: derives spec 498's Gamma balance events held before it, and every later one", async () => {
    await db.exec(migration("0095_state_relations.sql"));
    const none = { name: "None", values: [] };
    await block(
      102,
      [],
      [
        {
          index: 0,
          kind: "GammaWithdrawn",
          args: {
            netuid: [3],
            coldkey: account(14),
            hotkey: account(15),
            amount: [700],
          },
        },
        {
          index: 1,
          kind: "GammaDeposited",
          args: {
            netuid: [3],
            coldkey: account(14),
            hotkey: account(15),
            daily_spend_cap: none,
            amount: [200],
          },
        },
      ],
    );
    assert.equal((await relations()).length, 0, "0095 does not know the kinds");
    await db.exec(migration("0115_gamma_balance_relations.sql"));
    await block(
      103,
      [],
      [
        {
          index: 0,
          kind: "GammaTransferred",
          args: {
            netuid: [3],
            origin_coldkey: account(14),
            destination_coldkey: account(16),
            origin_hotkey: none,
            destination_hotkey: none,
            amount: [50],
          },
        },
        {
          // Deposit to deposit: no balance moves.
          index: 1,
          kind: "GammaTransferred",
          args: {
            netuid: [3],
            origin_coldkey: account(14),
            destination_coldkey: account(16),
            origin_hotkey: { name: "Some", values: [account(15)] },
            destination_hotkey: { name: "Some", values: [account(17)] },
            amount: [9],
          },
        },
      ],
    );
    assert.deepEqual(
      (await relations()).map((r) => [
        r.block,
        r.idx,
        r.family,
        r.account,
        r.counterparty,
        r.netuid,
        r.amount,
      ]),
      [
        [102, 0, "gamma", hex(14), hex(15), 3, "700"],
        [102, 1, "gamma", hex(14), hex(15), 3, "200"],
        [103, 0, "gamma", hex(14), hex(16), 3, "50"],
        [103, 1, "gamma", hex(14), hex(16), 3, "9"],
      ],
      "the held events once by the file, the later ones by the trigger",
    );
    // Applied again, the file adds nothing.
    await db.exec(migration("0115_gamma_balance_relations.sql"));
    assert.equal((await relations()).length, 4);

    // The subnet's balance history reads them back once the events are
    // covered: 14 withdrew 700, deposited 200 and sent 50 to 16's balance.
    const views = {
      read: {
        query: <T>(text: string, values: unknown[] = []) =>
          db.transaction(async (tx) => {
            await tx.query(
              "SET LOCAL search_path TO pg_catalog, state, pg_temp",
            );
            return (await tx.query<T>(toPositionalPlaceholders(text), values))
              .rows;
          }),
      },
    };
    const ledger = createPgGammaLedgerStore(views, views);
    assert.equal(await ledger.balanceHistory(3), null, "no coverage yet");
    await db.exec(
      "INSERT INTO chain.coverage (network_id, family, complete_from, complete_through) " +
        "VALUES ('finney', 'events', 0, 103)",
    );
    // One UTC day for both blocks, whatever the clock says.
    await db.exec(
      "UPDATE chain.blocks SET produced_at = '2026-12-02T10:00:00Z' WHERE block_number IN (102, 103)",
    );
    const read = await ledger.balanceHistory(3);
    assert.deepEqual(
      read?.events.map((e) => [
        e.block,
        e.method,
        e.from_balance,
        e.to_balance,
      ]),
      [
        ["102", "GammaWithdrawn", false, true],
        ["102", "GammaDeposited", true, false],
        ["103", "GammaTransferred", true, true],
        ["103", "GammaTransferred", false, false],
      ],
    );
    assert.deepEqual(buildGammaBalanceHistory(read), {
      through_block: 103,
      days: [{ day: "2026-12-02", total: "500", holders: 2, last_block: 103 }],
    });
    assert.deepEqual(await ledger.balanceHistory(4), {
      through_block: 103,
      events: [],
    });
  });

  test("a subnet's deposit history is the seed plus the events after it", async () => {
    for (const name of [
      "0095_state_relations.sql",
      "0115_gamma_balance_relations.sql",
      "0070_state_subnets_and_stake.sql",
      "0116_gamma_deposit_seed.sql",
    ])
      await db.exec(migration(name));
    const none = { name: "None", values: [] };
    const minted = (index: number, gamma: number) => ({
      index,
      kind: "GammaMinted" as const,
      args: {
        netuid: [3],
        coldkey: account(14),
        hotkey: account(15),
        daily_spend_cap: none,
        tao: [1],
        alpha: [1],
        value: [1],
        gamma: [gamma],
      },
    });
    // At the seed block itself: already in the seed, never summed again.
    await block(102, [], [minted(0, 999)]);
    await block(
      103,
      [],
      [
        minted(0, 100),
        {
          index: 1,
          kind: "GammaSpent",
          args: {
            netuid: [3],
            hotkey: account(15),
            service: account(20),
            amount: [300],
          },
        },
      ],
    );
    await block(
      104,
      [],
      [
        {
          index: 0,
          kind: "GammaMoved",
          args: {
            netuid: [3],
            coldkey: account(14),
            origin_hotkey: account(15),
            destination_hotkey: account(18),
            amount: [200],
          },
        },
        {
          // From 16's deposit at 17 to 14's balance: a deposit is debited.
          index: 1,
          kind: "GammaTransferred",
          args: {
            netuid: [3],
            origin_coldkey: account(16),
            destination_coldkey: account(14),
            origin_hotkey: { name: "Some", values: [account(17)] },
            destination_hotkey: none,
            amount: [5],
          },
        },
        {
          index: 2,
          kind: "GammaDepositClosed",
          args: { netuid: [3], coldkey: account(16), hotkey: account(17) },
        },
      ],
    );
    await db.exec(`
      UPDATE chain.blocks SET produced_at = CASE WHEN block_number = 102
        THEN timestamptz '2026-12-01T10:00:00Z' ELSE timestamptz '2026-12-02T10:00:00Z' END;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
        VALUES ('finney', 'events', 0, 104);`);
    const source = {
      read: {
        query: <T>(text: string, values: unknown[] = []) =>
          db.transaction(async (tx) => {
            await tx.query(
              "SET LOCAL search_path TO pg_catalog, state, pg_temp",
            );
            return (await tx.query<T>(toPositionalPlaceholders(text), values))
              .rows;
          }),
      },
    };
    const ledger = createPgGammaLedgerStore(source, source);
    assert.equal(await ledger.depositHistory(3), null, "no seed yet");
    await db.exec(`
      INSERT INTO state.gamma_deposit_seed (netuid, hotkey, coldkey, balance) VALUES
        (3, decode(repeat('0f', 32), 'hex'), decode(repeat('0e', 32), 'hex'), 1000),
        (3, decode(repeat('11', 32), 'hex'), decode(repeat('10', 32), 'hex'), 5),
        (4, decode(repeat('15', 32), 'hex'), decode(repeat('0e', 32), 'hex'), 7);
      INSERT INTO state.observations (family, block_number, observed_at)
        VALUES ('gamma_deposit_seed', 102, timestamptz '2026-12-01T10:00:00Z');`);
    const read = await ledger.depositHistory(3);
    assert.deepEqual(
      read?.events.map((e) => [
        e.block,
        e.method,
        e.origin_hotkey,
        e.destination_hotkey,
      ]),
      [
        ["103", "GammaMinted", null, null],
        ["103", "GammaSpent", null, null],
        ["104", "GammaMoved", hex(15), hex(18)],
        ["104", "GammaTransferred", hex(17), null],
        ["104", "GammaDepositClosed", null, null],
      ],
    );
    assert.equal(read?.seed.length, 2, "subnet 3's seed rows alone");
    // 14: 1000 + 100 - 300 = 800, 200 of it moved to 18; 16's 5 left its
    // deposit at 17, which then closed.
    assert.deepEqual(buildGammaDepositHistory(read), {
      seed_block: 102,
      through_block: 104,
      days: [
        { day: "2026-12-01", total: "1005", depositors: 2, last_block: 102 },
        { day: "2026-12-02", total: "800", depositors: 1, last_block: 104 },
      ],
    });
  });

  test("a derivation that fails never fails the chain core's insert, and is retried", async () => {
    await db.exec(migration("0095_state_relations.sql"));
    await db.exec(`
      ALTER FUNCTION state.scale_int(jsonb) RENAME TO scale_int_held;
      CREATE FUNCTION state.scale_int(v jsonb) RETURNS numeric LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'decoder broken'; END $$;`);
    await block101();
    assert.equal(
      (
        await db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM chain.events WHERE block_number = 101",
        )
      ).rows[0]!.n,
      9,
      "the chain core keeps every event",
    );
    assert.equal((await relations()).length, 0);
    const misses = await db.query(
      "SELECT network_id, first_block::int, last_block::int, error, attempts FROM state.relation_misses",
    );
    assert.deepEqual(misses.rows, [
      {
        network_id: "finney",
        first_block: 101,
        last_block: 101,
        error: "decoder broken",
        attempts: 1,
      },
    ]);
    await db.exec(`
      DROP FUNCTION state.scale_int(jsonb);
      ALTER FUNCTION state.scale_int_held(jsonb) RENAME TO scale_int;
      UPDATE state.relation_misses SET retry_at = now() - interval '1 second';`);
    await block100();
    assert.equal(
      (await relations()).length,
      10,
      "the miss derived on a later insert",
    );
    assert.equal(
      (
        await db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM state.relation_misses",
        )
      ).rows[0]!.n,
      0,
    );
  });

  test("migration 0123: a root call the multisig key made, and an admin call a proxy made, are admin actions", async () => {
    await db.exec(migration("0095_state_relations.sql"));
    await db.exec(`
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      VALUES ('finney', 'events', 200, 203)`);
    const refilling = async () =>
      (
        await db.query<{ refilling: string[] }>(
          "SELECT refilling FROM state.relation_coverage WHERE network_id = 'finney'",
        )
      ).rows[0]!.refilling;
    const none = { name: "None", values: [] };
    const ok = { name: "Ok", values: [[]] };
    const err = {
      name: "Err",
      values: [{ name: "BadOrigin", values: [] }],
    };
    /** Multisig.as_multi of the sudo key, wrapping `call`. */
    const asMulti = (call: unknown, timepoint: unknown = none) => [
      { name: "threshold", type: "u16", value: 2 },
      {
        name: "other_signatories",
        type: "Vec<AccountId32>",
        value: [account(6), account(8)],
      },
      {
        name: "maybe_timepoint",
        type: "Option<Timepoint<u32>>",
        value: timepoint,
      },
      { name: "call", type: "RuntimeCall", value: call },
      {
        name: "max_weight",
        type: "Weight",
        value: { ref_time: 1, proof_size: 1 },
      },
    ];
    const sudo = (pallet: string, call: string, values: unknown) => ({
      name: "Sudo",
      values: [
        {
          name: "sudo",
          values: { call: { name: pallet, values: [{ name: call, values }] } },
        },
      ],
    });
    const setTempo = sudo("AdminUtils", "sudo_set_tempo", {
      netuid: [5],
      tempo: 100,
    });
    const executed = (index: number, extrinsic: number) => ({
      index,
      kind: "MultisigExecuted" as const,
      extrinsic,
      args: {
        approving: account(6),
        timepoint: { height: 200, index: 0 },
        multisig: account(4),
        call_hash: bytes(7),
        result: ok,
      },
    });
    // Held before 0123: the first signatory's approval, which executes
    // nothing, and the second's, which executes the root call.
    await block(
      200,
      [
        { index: 0, call: "as_multi", args: asMulti(setTempo) },
        {
          index: 1,
          call: "as_multi",
          args: asMulti(setTempo, {
            name: "Some",
            values: [{ height: 200, index: 0 }],
          }),
        },
      ],
      [
        {
          index: 0,
          kind: "NewMultisig",
          extrinsic: 0,
          args: {
            approving: account(6),
            multisig: account(4),
            call_hash: bytes(7),
          },
        },
        { index: 1, kind: "Sudid", extrinsic: 1, args: { sudo_result: ok } },
        executed(2, 1),
      ],
    );
    await db.exec(migration("0120_stake_transfer_relations.sql"));
    const admin = async () =>
      (
        await db.query<Record<string, unknown>>(
          `SELECT block_number::int AS block, extrinsic_index AS idx, signer::int, via, pallet, call, netuid,
             success, args FROM state.admin_actions ORDER BY 1, 2`,
        )
      ).rows;
    assert.deepEqual(
      await admin(),
      [],
      "0095 reads only a top-level admin call",
    );

    await db.exec(migration("0123_admin_actions_wrapped.sql"));
    const refill = async () =>
      (
        await db.query(
          `SELECT family, pending_through::int AS pending FROM state.relation_refill
           WHERE family <> 'stake' ORDER BY family`,
        )
      ).rows;
    assert.deepEqual(await refill(), [
      { family: "root_calls", pending: 200 },
      { family: "wrapped_admin_actions", pending: 200 },
    ]);
    assert.deepEqual(await admin(), [], "the file derives nothing itself");
    assert.deepEqual(await refilling(), [
      "root_calls",
      "stake",
      "wrapped_admin_actions",
    ]);

    // After it: a subnet owner's call through a proxy, which the proxy
    // reports failed, and a root call whose dispatched call failed.
    await block(
      201,
      [
        {
          index: 0,
          call: "proxy",
          args: [
            { name: "real", type: "AccountId32", value: account(9) },
            {
              name: "force_proxy_type",
              type: "Option<ProxyType>",
              value: none,
            },
            {
              name: "call",
              type: "RuntimeCall",
              value: {
                name: "AdminUtils",
                values: [
                  {
                    name: "sudo_set_tempo",
                    values: { netuid: [9], tempo: 50 },
                  },
                ],
              },
            },
          ],
        },
        {
          index: 1,
          call: "as_multi",
          args: asMulti(
            sudo("AdminUtils", "sudo_set_max_allowed_uids", {
              netuid: [7],
              max_allowed_uids: 256,
            }),
            { name: "Some", values: [{ height: 201, index: 0 }] },
          ),
        },
      ],
      [
        {
          index: 0,
          kind: "ProxyExecuted",
          extrinsic: 0,
          args: { result: err },
        },
        {
          index: 1,
          kind: "Sudid",
          extrinsic: 1,
          args: { sudo_result: err },
        },
        executed(2, 1),
      ],
    );
    // The insert's own wrapped calls, and the root refill's slice: the root
    // call held before 0123. Never the approval.
    assert.deepEqual(await admin(), [
      {
        block: 200,
        idx: 1,
        signer: 1,
        via: "Sudo.sudo",
        pallet: "AdminUtils",
        call: "sudo_set_tempo",
        netuid: 5,
        success: true,
        args: { netuid: [5], tempo: 100 },
      },
      {
        block: 201,
        idx: 0,
        signer: 1,
        via: "Proxy.proxy",
        pallet: "AdminUtils",
        call: "sudo_set_tempo",
        netuid: 9,
        success: false,
        args: { netuid: [9], tempo: 50 },
      },
      {
        block: 201,
        idx: 1,
        signer: 1,
        via: "Sudo.sudo",
        pallet: "AdminUtils",
        call: "sudo_set_max_allowed_uids",
        netuid: 7,
        // The multisig executed; the call Sudo dispatched did not succeed.
        success: false,
        args: { netuid: [7], max_allowed_uids: 256 },
      },
    ]);
    assert.deepEqual(await refill(), [
      { family: "root_calls", pending: 199 },
      { family: "wrapped_admin_actions", pending: 200 },
    ]);
    // The root calls are the partial index's predicate.
    assert.deepEqual(
      (
        await db.query(
          `SELECT block_number::int AS block, extrinsic_index AS idx FROM state.admin_actions
           WHERE via LIKE 'Sudo.%' OR pallet = 'Sudo' ORDER BY 1, 2`,
        )
      ).rows,
      [
        { block: 200, idx: 1 },
        { block: 201, idx: 1 },
      ],
    );

    // The stake refill's slice, then the wrapped refill's: it reads every
    // wrapper call and finds nothing the root refill did not.
    for (const number of [202, 203])
      await block(
        number,
        [],
        [
          {
            index: 0,
            kind: "Transfer",
            args: { from: account(1), to: account(2), amount: 5 },
          },
        ],
      );
    assert.deepEqual(await refill(), [
      { family: "root_calls", pending: 199 },
      { family: "wrapped_admin_actions", pending: 199 },
    ]);
    assert.equal((await admin()).length, 3);
    assert.deepEqual(await refilling(), []);
  });
});
