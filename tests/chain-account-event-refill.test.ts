// Migration 0150 on Postgres itself: the account events an older decoder
// passed by, derived from the raw events the chain core holds.
//
// Each case writes the same blocks to two chain cores through the real writer
// (src/chain-core-pg.ts): one as the older decoder posted them, then refilled,
// and one with every account row posted at once. The account index and every
// rollup its triggers keep must come out the same. No decoder posts an early
// stake's row: its coldkey is its call's signer, which only the refill reads.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, test } from "vitest";
import {
  createPgChainCore,
  type ChainCoreRows,
  type ChainCoreStore,
} from "../src/chain-core-pg.ts";
import { DEFAULT_CHAIN_NETWORK } from "../src/chain-network.ts";
import { loadChainCoreStakeFlow } from "../src/chain-core-stake-flow.ts";
import { loadChainCoreTopHolderFlows } from "../src/chain-core-top-holder-flows.ts";
import { CHAIN_FIREHOSE_PUBLISHED_TABLES } from "../src/chain-firehose-topics.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { decodeSs58, encodeAccountId32 } from "../src/ss58.ts";

const MIGRATIONS = [
  "0057_chain_core.sql",
  "0058_chain_core_reads.sql",
  "0059_chain_core_block_time.sql",
  "0060_subnet_emission_state.sql",
  "0061_subnet_commitments.sql",
  "0064_chain_core_extrinsic_keys.sql",
  "0067_chain_core_block_headers.sql",
  "0068_chain_core_account_keys.sql",
  "0092_chain_core_weight_spans.sql",
  "0093_chain_core_account_rollups.sql",
  "0095_state_relations.sql",
  "0100_chain_core_owner_changes.sql",
  "0105_chain_core_transfer_pairs.sql",
  "0109_chain_core_subnet_event_spans.sql",
  "0110_chain_core_stake_nominator_spans.sql",
  "0118_chain_core_evm_transactions.sql",
  "0150_chain_account_event_refill.sql",
  "0155_chain_account_event_refill_decompression.sql",
  "0156_chain_account_event_refill_ranges.sql",
  "0157_chain_account_event_refill_signers.sql",
].map((name) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  ),
);

const T0 = Date.parse("2026-10-30T00:00:00Z");
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const key = (n: number) =>
  Uint8Array.from({ length: 32 }, (_, i) => (n * 31 + i * 7) & 255);
/** An AccountId32 as the decoder stores it in an event's fields. */
const raw = (n: number) => [Array.from(key(n))];
const ss58 = (n: number) => encodeAccountId32(key(n))!;

interface Event {
  pallet?: string;
  method: string;
  args: unknown;
  /** The account row the event should have, and what the older decoder posted. */
  row?: Record<string, unknown>;
  posted?: Record<string, unknown> | false;
}
interface Block {
  /** A numbered test key, or an address. */
  signer?: number | string;
  /** The extrinsic's call, SubtensorModule's when it names no pallet. */
  pallet?: string;
  call?: string;
  callArgs?: unknown;
  success?: boolean;
  events: Event[];
}

function rows(base: number, blocks: Block[], decoder: "older" | "whole") {
  const out: ChainCoreRows = {
    blockRows: [],
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  };
  blocks.forEach((block, i) => {
    const n = base + i;
    const at = T0 + i * 12_000;
    const accountRows = block.events.flatMap((event, index) => {
      const row =
        decoder === "whole" || event.posted === undefined
          ? event.row
          : event.posted;
      return row
        ? [
            {
              block_number: n,
              event_index: index,
              extrinsic_index: 1,
              event_kind: event.method,
              hotkey: null,
              coldkey: null,
              netuid: null,
              uid: null,
              amount_tao: null,
              alpha_amount: null,
              observed_at: at,
              ...row,
            },
          ]
        : [];
    });
    out.blockRows.push({
      block_number: n,
      block_hash: hash(n),
      spec_version: 219,
      observed_at: at,
      account_event_count: accountRows.length,
      native_transfer_tao: "0",
      stake_flow_tao: "0",
      issuance_tao: "0",
      subnet_ids: JSON.stringify(
        [
          ...new Set([
            7,
            ...accountRows.flatMap((row) =>
              typeof row.netuid === "number" ? [row.netuid] : [],
            ),
          ]),
        ].sort((a, b) => a - b),
      ),
      economics_complete: 1,
    });
    out.extrinsicRows.push(
      {
        block_number: n,
        extrinsic_index: 0,
        extrinsic_hash: hash(n * 10),
        signer: null,
        call_module: "Timestamp",
        call_function: "set",
        success: 1,
        fee_tao: "0",
        tip_tao: "0",
        call_args: JSON.stringify([{ name: "now", value: at }]),
        observed_at: at,
      },
      {
        block_number: n,
        extrinsic_index: 1,
        extrinsic_hash: hash(n * 10 + 1),
        signer:
          typeof block.signer === "string"
            ? block.signer
            : ss58(block.signer ?? 90),
        call_module: block.pallet ?? "SubtensorModule",
        call_function: block.call ?? "set_weights",
        success: (block.success ?? true) ? 1 : 0,
        fee_tao: "0",
        tip_tao: "0",
        call_args: JSON.stringify(block.callArgs ?? []),
        observed_at: at,
      },
    );
    block.events.forEach((event, index) =>
      out.chainEventRows.push({
        block_number: n,
        event_index: index,
        pallet: event.pallet ?? "SubtensorModule",
        method: event.method,
        args: JSON.stringify(event.args),
        phase: "ApplyExtrinsic",
        extrinsic_index: 1,
        observed_at: at,
      }),
    );
    out.accountEventRows.push(...accountRows);
  });
  return out;
}

let migrated: ReturnType<PGlite["dumpDataDir"]> | undefined;
/** The migrations are most of a chain core's cost: run once, then copied. */
async function migrate() {
  const db = new PGlite();
  for (const sql of MIGRATIONS) await db.exec(sql);
  const files = await db.dumpDataDir("none");
  await db.close();
  return files;
}

async function world(): Promise<{ db: PGlite; core: ChainCoreStore }> {
  migrated ??= migrate();
  const db = await PGlite.create({ loadDataDir: await migrated });
  const core = createPgChainCore(
    {
      transaction: (callback) =>
        db.transaction((tx) =>
          callback({
            query: async (text, values = []) =>
              (await tx.query(toPositionalPlaceholders(text), values))
                .rows as never,
          }),
        ),
    },
    () => undefined,
  );
  return { db, core };
}

const step = async (db: PGlite, blocks = 250) =>
  (
    await db.query<{ advanced: boolean }>(
      "SELECT chain.fill_account_event_refill($1) AS advanced",
      [blocks],
    )
  ).rows[0]!.advanced;

const progress = async (db: PGlite) =>
  (
    await db.query(
      `SELECT last_block::int, pending_through::int, added::int, no_coldkey::int, attributed::int, unread::int
       FROM chain.account_event_refill`,
    )
  ).rows[0];

/** Everything the refill touches, accounts and kinds by name. */
async function held(db: PGlite) {
  const read = async (sql: string) => (await db.query(sql)).rows;
  const name = (column: string) =>
    `(SELECT a.ss58 FROM chain.accounts a WHERE a.account = ${column})`;
  const kind = "(SELECT k.name FROM chain.event_kinds k WHERE k.kind = t.kind)";
  return {
    rows: await read(
      `SELECT block_number::int, event_index, extrinsic_index, event_kind, hotkey, coldkey, netuid, uid,
         amount_tao, alpha_amount FROM chain.account_event_rows ORDER BY 1, 2`,
    ),
    spans: await read(
      `SELECT ${name("t.account")} AS account, side, span FROM chain.account_event_spans t ORDER BY 1, 2, 3`,
    ),
    days: await read(
      `SELECT ${name("t.hotkey")} AS hotkey, day::text, netuid, events, first_block::int, last_block::int,
         ARRAY(SELECT k.name FROM chain.event_kinds k WHERE k.kind = ANY(t.kinds) ORDER BY 1) AS kinds
       FROM chain.account_event_days t ORDER BY 1, 2, 3`,
    ),
    rollups: await read(
      `SELECT ${name("t.account")} AS account, side, day::text, ${kind} AS kind, netuid, events,
         amount_rao::text, alpha_rao::text FROM chain.account_event_rollups t ORDER BY 1, 2, 3, 4, 5`,
    ),
    subnets: await read(
      `SELECT netuid, span, ${kind} AS kind, events, amount_rao::text, alpha_rao::text
       FROM chain.subnet_event_spans t ORDER BY 1, 2, 3`,
    ),
    actors: await read(
      `SELECT netuid, ${kind} AS kind, role, CASE WHEN role = 2 THEN actor::text ELSE ${name("t.actor")} END AS actor,
         last_block::int FROM chain.subnet_event_actors t ORDER BY 1, 2, 3, 4`,
    ),
    nominators: await read(
      `SELECT ${name("t.hotkey")} AS hotkey, span, ${name("t.coldkey")} AS coldkey, ${kind} AS kind, events,
         amount_rao::text FROM chain.stake_nominator_spans t ORDER BY 1, 2, 3, 4`,
    ),
    blocks: await read(
      "SELECT block_number::int, account_event_count, subnet_ids FROM chain.blocks ORDER BY 1",
    ),
  };
}

/** The older decoder's blocks refilled, against every row posted at once. */
async function refilled(base: number, blocks: Block[], slice = 250) {
  const [older, whole] = [await world(), await world()];
  await older.core.write("finney", rows(base, blocks, "older"));
  await whole.core.write("finney", rows(base, blocks, "whole"));
  await older.db.query(
    "UPDATE chain.account_event_refill SET first_block = $1",
    [base],
  );
  while (await step(older.db, slice));
  assert.deepEqual(await held(older.db), await held(whole.db));
  return older;
}

/** Every kind the refill reads that no decoder did, with the row the poller's decoder makes of it. */
const UNREAD_KINDS: Event[] = (
  [
    [
      "AddStakeBurn",
      { netuid: [19], hotkey: raw(1), amount: [3e9], alpha: [4e9] },
      // StakeAdded and AlphaBurned before it state both amounts.
      { hotkey: 1, netuid: 19 },
    ],
    [
      "AllBalanceUnstakedAndTransferredToNewColdkey",
      { current_coldkey: raw(1), new_coldkey: raw(2), total_balance: 3e9 },
      { coldkey: 1, hotkey: 2, amount_tao: "3" },
    ],
    [
      "AlphaBurned",
      [raw(1), raw(2), [3e9], [19]],
      { coldkey: 1, hotkey: 2, netuid: 19, alpha_amount: "3" },
    ],
    [
      "AlphaRecycled",
      [raw(1), raw(2), 3e9, 19],
      { coldkey: 1, hotkey: 2, netuid: 19, alpha_amount: "3" },
    ],
    [
      "AutoParentDelegationEnabledSet",
      { hotkey: raw(1), enabled: true },
      { hotkey: 1 },
    ],
    [
      "AutoStakeDestinationSet",
      { coldkey: raw(1), netuid: [19], hotkey: raw(2) },
      { coldkey: 1, hotkey: 2, netuid: 19 },
    ],
    [
      "BasketRedeemed",
      {
        hotkey: raw(1),
        coldkey: raw(2),
        shares: 9,
        tao: [3e9],
        remaining_shares: 8,
      },
      { coldkey: 2, hotkey: 1, amount_tao: "3" },
    ],
    ["BatchWeightsCompleted", [[[19], [20]], raw(1)], { hotkey: 1 }],
    [
      "ColdkeySwapAnnounced",
      { who: raw(1), new_coldkey_hash: raw(9) },
      { coldkey: 1 },
    ],
    ["ColdkeySwapCleared", { who: raw(1) }, { coldkey: 1 }],
    ["ColdkeySwapDisputed", { coldkey: raw(1) }, { coldkey: 1 }],
    ["ColdkeySwapReset", { who: raw(1) }, { coldkey: 1 }],
    [
      "ColdkeySwapScheduled",
      { old_coldkey: raw(1), new_coldkey: raw(2), execution_block: 7 },
      { coldkey: 1, hotkey: 2 },
    ],
    // From spec 233 with its cost, which is not an amount it moved.
    [
      "ColdkeySwapScheduled",
      {
        old_coldkey: raw(1),
        new_coldkey: raw(2),
        execution_block: 7,
        swap_cost: [1e9],
      },
      { coldkey: 1, hotkey: 2 },
    ],
    [
      "DissolveNetworkScheduled",
      { account: raw(1), netuid: [19], execution_block: 7 },
      { coldkey: 1, netuid: 19 },
    ],
    [
      "EpochTriggered",
      { netuid: [19], by: raw(1), fires_at: 7 },
      { coldkey: 1, netuid: 19 },
    ],
    [
      "EvmKeyAssociated",
      {
        netuid: [19],
        hotkey: raw(1),
        evm_key: [Array(20).fill(7)],
        block_associated: 7,
      },
      { hotkey: 1, netuid: 19 },
    ],
    ["Faucet", [raw(1), 1e12], { coldkey: 1, amount_tao: "1000" }],
    [
      "GammaDepositClosed",
      { netuid: [19], coldkey: raw(1), hotkey: raw(2) },
      { coldkey: 1, hotkey: 2, netuid: 19 },
    ],
    [
      "GammaDepositDailySpendCapSet",
      {
        netuid: [19],
        coldkey: raw(1),
        hotkey: raw(2),
        daily_spend_cap: { name: "Some", values: [[5e9]] },
      },
      { coldkey: 1, hotkey: 2, netuid: 19 },
    ],
    [
      "GammaDepositSpenderSet",
      { netuid: [19], coldkey: raw(1), hotkey: raw(2), spender: raw(3) },
      { coldkey: 1, hotkey: 2, netuid: 19 },
    ],
    [
      "GammaEmissionMinted",
      {
        netuid: [19],
        target: [20],
        coldkey: raw(1),
        hotkey: raw(2),
        alpha_sold: [1e9],
        tao: [2e9],
        alpha: [3e9],
        value: [4e9],
        gamma: [5e9],
      },
      { coldkey: 1, hotkey: 2, netuid: 19 },
    ],
    [
      "GammaMoved",
      {
        netuid: [19],
        coldkey: raw(1),
        origin_hotkey: raw(2),
        destination_hotkey: raw(3),
        amount: [5e9],
      },
      { coldkey: 1, hotkey: 3, netuid: 19 },
    ],
    [
      "GammaSpendSkipped",
      { netuid: [19], hotkey: raw(1), spender: raw(2), amount: [5e9] },
      { hotkey: 1, netuid: 19 },
    ],
    // Specs 488-492, then 493 on: other fields under the same name.
    [
      "GammaSpent",
      {
        netuid: [19],
        coldkey: raw(1),
        hotkey: raw(2),
        spender: raw(3),
        amount: [5e9],
        reference: Array(32).fill(9),
      },
      { coldkey: 1, hotkey: 2, netuid: 19 },
    ],
    [
      "GammaSpent",
      { netuid: [19], hotkey: raw(1), service: raw(2), amount: [5e9] },
      { hotkey: 1, netuid: 19 },
    ],
    [
      "HotkeySwapStakeRetained",
      {
        coldkey: raw(1),
        old_hotkey: raw(2),
        new_hotkey: raw(3),
        netuid: [19],
      },
      { coldkey: 1, hotkey: 2, netuid: 19 },
    ],
    [
      "HotkeySwappedOnSubnet",
      {
        coldkey: raw(1),
        old_hotkey: raw(2),
        new_hotkey: raw(3),
        netuid: [19],
      },
      { coldkey: 1, hotkey: 3, netuid: 19 },
    ],
    [
      "LendingBuyLongLockReduced",
      { coldkey: raw(1), hotkey: raw(2), netuid: [19], amount: [3e9] },
      { coldkey: 1, hotkey: 2, netuid: 19, alpha_amount: "3" },
    ],
    [
      "MechWeightDelegateSet",
      {
        netuid: [19],
        mecid: [1],
        hotkey: raw(1),
        delegate: { name: "Some", values: [raw(2)] },
      },
      { hotkey: 1, netuid: 19 },
    ],
    [
      "NetworkRegistrationCancelled",
      { coldkey: raw(1), hotkey: raw(2), lock_id: 7 },
      { coldkey: 1, hotkey: 2 },
    ],
    // The escrow is not spent yet, so it is not an amount here.
    [
      "NetworkRegistrationQueued",
      { coldkey: raw(1), hotkey: raw(2), mechid: 1, lock_amount: [9e11] },
      { coldkey: 1, hotkey: 2 },
    ],
    [
      "RejectLockedAlphaUpdated",
      { coldkey: raw(1), enabled: true },
      { coldkey: 1 },
    ],
    [
      "RejectStakingHotkeyGrowthUpdated",
      { coldkey: raw(1), enabled: true },
      { coldkey: 1 },
    ],
    [
      "RootClaimTypeSet",
      { coldkey: raw(1), root_claim_type: { name: "Swap", values: [] } },
      { coldkey: 1 },
    ],
    [
      "SenateAdjusted",
      { old_member: { name: "Some", values: [raw(1)] }, new_member: raw(2) },
      { hotkey: 2 },
    ],
    ["SetChildren", [raw(1), [19], [[5, raw(2)]]], { hotkey: 1, netuid: 19 }],
    [
      "StakeAndHotkeyTransferred",
      {
        origin_coldkey: raw(1),
        destination_coldkey: raw(2),
        origin_hotkey: raw(3),
        destination_hotkey: raw(4),
        origin_netuid: [19],
        destination_netuid: [20],
        amount: [3e9],
      },
      { coldkey: 1, hotkey: 3, netuid: 19, amount_tao: "3" },
    ],
    [
      "SubnetOwnerChanged",
      { netuid: [19], old_coldkey: raw(1), new_coldkey: raw(2) },
      { coldkey: 1, hotkey: 2, netuid: 19 },
    ],
    ["SubnetOwnerHotkeySet", [[19], raw(1)], { hotkey: 1, netuid: 19 }],
    [
      "SubnetOwnerRemark",
      { netuid: [19], owner: raw(1), remark: [104, 105] },
      { coldkey: 1, netuid: 19 },
    ],
    [
      "TransactionFeePaidWithAlpha",
      { who: raw(1), netuid: [19], alpha_fee: [4e9], tao_amount: [3e9] },
      // A fee is no trade, and two amounts would be read as one.
      { coldkey: 1, netuid: 19 },
    ],
    [
      "WeightsBatchRevealed",
      [raw(1), [19], [raw(9)]],
      { hotkey: 1, netuid: 19 },
    ],
    // The second mechanism of subnet 19, and an index no subnet has.
    [
      "WeightsCommitted",
      [raw(1), [4096 + 19], raw(9)],
      { hotkey: 1, netuid: 19 },
    ],
    ["WeightsRevealed", [raw(1), [4096 + 2000], raw(9)], { hotkey: 1 }],
  ] as [string, unknown, Record<string, unknown>][]
).map(([method, args, row]) => ({
  method,
  args,
  row: {
    ...row,
    ...(typeof row.coldkey === "number" ? { coldkey: ss58(row.coldkey) } : {}),
    ...(typeof row.hotkey === "number" ? { hotkey: ss58(row.hotkey) } : {}),
  },
  posted: false,
}));

test("no producer publishes the rows a refill adds to the alerts", () => {
  // An alert on account_events would otherwise fire for old blocks: whoever
  // publishes that topic must first keep the refill's rows out of it.
  assert.equal(CHAIN_FIREHOSE_PUBLISHED_TABLES.has("account_events"), false);
});

describe("the account events an older decoder passed by", () => {
  const early = (
    method: "StakeAdded" | "StakeRemoved",
    hotkey: number,
    rao: number,
    row: Record<string, unknown>,
  ): Event => ({
    method,
    args: [raw(hotkey), rao],
    row: { hotkey: ss58(hotkey), ...row },
    posted: false,
  });
  const BASE = 4_920_347;
  const stakes: Block[] = [
    // The call's own hotkey: its signer is the coldkey.
    {
      signer: 1,
      call: "add_stake",
      callArgs: [
        { name: "hotkey", type: "AccountId32", value: raw(2) },
        { name: "amount_staked", type: "u64", value: 5_000_000_001 },
      ],
      events: [
        early("StakeAdded", 2, 5_000_000_000, {
          coldkey: ss58(1),
          amount_tao: "5",
        }),
      ],
    },
    {
      signer: 1,
      call: "remove_stake",
      callArgs: { hotkey: raw(2), amount_unstaked: 9 },
      events: [
        early("StakeRemoved", 2, 9_007_199_254_740_991, {
          coldkey: ss58(1),
          amount_tao: "9007199.254740991",
        }),
      ],
    },
    // Another hotkey, or a call that failed, proves no coldkey.
    {
      signer: 1,
      call: "add_stake",
      callArgs: { hotkey: raw(4) },
      events: [early("StakeAdded", 3, 8, { amount_tao: "0.000000008" })],
    },
    {
      signer: 1,
      call: "add_stake",
      callArgs: { hotkey: raw(3) },
      success: false,
      events: [early("StakeAdded", 3, 9, { amount_tao: "0.000000009" })],
    },
    // 4,920,351 on: five fields, which every decoder read.
    {
      events: [
        {
          method: "StakeAdded",
          args: [raw(1), raw(2), 10, 11, [74]],
          row: {
            coldkey: ss58(1),
            hotkey: ss58(2),
            netuid: 74,
            amount_tao: "0.00000001",
            alpha_amount: "0.000000011",
          },
        },
      ],
    },
  ];

  test("early stake events name their hotkey, and a coldkey only where the call proves it", async () => {
    const { db } = await refilled(BASE, stakes, 2);
    assert.deepEqual(await progress(db), {
      last_block: BASE + 4,
      pending_through: BASE - 1,
      added: 4,
      no_coldkey: 2,
      attributed: 0,
      unread: 0,
    });
  });

  test("a wrapped stake is the account's the wrapper dispatched it as", async () => {
    /** A dispatched call, as the core holds one. */
    const inner = (pallet: string, name: string, values: unknown) => ({
      name: pallet,
      values: [{ name, values }],
    });
    const stake = (hotkey: number, name = "add_stake") =>
      inner("SubtensorModule", name, {
        hotkey: raw(hotkey),
        amount_staked: 1,
      });
    const id = (account: number) => ({ name: "Id", values: [raw(account)] });
    const proxied = (real: number, call: unknown) =>
      inner("Proxy", "proxy", { real: id(real), call });
    const added = (
      hotkey: number,
      coldkey: number | null,
      method: "StakeAdded" | "StakeRemoved" = "StakeAdded",
    ) =>
      early(method, hotkey, 5, {
        coldkey: coldkey === null ? null : ss58(coldkey),
        amount_tao: "0.000000005",
      });
    const executed = (multisig: number): Event => ({
      pallet: "Multisig",
      method: "MultisigExecuted",
      args: { approving: raw(1), multisig: raw(multisig) },
    });
    const wrapped = (
      pallet: string,
      call: string,
      callArgs: unknown,
      events: Event[],
    ): Block => ({ signer: 1, pallet, call, callArgs, events });
    const { db } = await refilled(4_300_000, [
      // A batch runs as its signer; the other kind of call is not its event's.
      wrapped(
        "Utility",
        "batch",
        [
          {
            name: "calls",
            type: "Vec<RuntimeCall>",
            value: [stake(2), stake(3, "remove_stake")],
          },
        ],
        [added(2, 1), added(3, 1, "StakeRemoved")],
      ),
      // A proxy runs as `real`, whether an address or, before it was one, an
      // account.
      wrapped("Proxy", "proxy", { real: id(5), call: stake(2) }, [added(2, 5)]),
      wrapped("Proxy", "proxy", { real: raw(5), call: stake(2) }, [
        added(2, 5),
      ]),
      // Two accounts, one hotkey: the events are in the calls' order.
      wrapped(
        "Utility",
        "batch_all",
        { calls: [proxied(5, stake(2)), proxied(6, stake(2)), stake(2)] },
        [added(2, 5), added(2, 6), added(2, 1)],
      ),
      // One of them failed, so the order proves nothing for the hotkey two
      // accounts staked, and still does for the one staked by one.
      wrapped(
        "Utility",
        "force_batch",
        {
          calls: [
            proxied(5, stake(2)),
            proxied(6, stake(2)),
            proxied(5, stake(3)),
          ],
        },
        [added(2, null), added(3, 5)],
      ),
      // A multisig runs as its own account, also around a batch.
      wrapped(
        "Multisig",
        "as_multi",
        {
          threshold: 2,
          call: inner("Utility", "batch", { calls: [stake(2)] }),
        },
        [added(2, 7), executed(7)],
      ),
      // Two multisigs in one extrinsic: which ran the call is not said.
      wrapped("Multisig", "as_multi", { call: stake(2) }, [
        executed(8),
        added(2, null),
        executed(7),
      ]),
      // A wrapper not read here, alone and beside a call that is.
      wrapped("Utility", "as_derivative", { index: 0, call: stake(2) }, [
        added(2, null),
      ]),
      wrapped(
        "Utility",
        "batch",
        {
          calls: [
            inner("Utility", "as_derivative", { index: 0, call: stake(2) }),
            stake(2),
          ],
        },
        [added(2, null)],
      ),
      // An address of another form, and a batch with no such call.
      wrapped(
        "Proxy",
        "proxy",
        { real: { name: "Index", values: [[3]] }, call: stake(2) },
        [added(2, null)],
      ),
      wrapped(
        "Utility",
        "batch",
        { calls: [inner("System", "remark", { remark: [[1]] })] },
        [added(2, null)],
      ),
      // The staking precompile runs as an account of the EVM caller's, and its
      // input is bytes: neither the events of a batch that holds one, nor the
      // one event left when the call beside it failed, is the signer's.
      wrapped(
        "Utility",
        "batch",
        { calls: [inner("EVM", "call", { input: [[1]] }), stake(2)] },
        [added(2, null), added(2, null)],
      ),
      wrapped(
        "Utility",
        "force_batch",
        { calls: [inner("EVM", "call", { input: [[1]] }), stake(2)] },
        [added(2, null)],
      ),
      // Calls known to dispatch nothing are passed over.
      wrapped(
        "Utility",
        "batch_all",
        {
          calls: [
            inner("System", "remark_with_event", { remark: [[1]] }),
            stake(2),
            inner("Proxy", "add_proxy", { delegate: id(3) }),
          ],
        },
        [added(2, 1)],
      ),
    ]);
    assert.deepEqual(
      (
        await db.query(
          `SELECT call, events::int, sample_block::int, sample_event
           FROM chain.account_event_refill_unproved ORDER BY 1`,
        )
      ).rows,
      [
        {
          call: "Multisig.as_multi",
          events: 1,
          sample_block: 4_300_006,
          sample_event: 1,
        },
        {
          call: "Proxy.proxy",
          events: 1,
          sample_block: 4_300_009,
          sample_event: 0,
        },
        {
          call: "Utility.as_derivative",
          events: 1,
          sample_block: 4_300_007,
          sample_event: 0,
        },
        {
          call: "Utility.batch",
          events: 4,
          sample_block: 4_300_008,
          sample_event: 0,
        },
        {
          call: "Utility.force_batch",
          events: 2,
          sample_block: 4_300_004,
          sample_event: 0,
        },
      ],
    );
    assert.deepEqual(await progress(db), {
      last_block: 4_300_013,
      pending_through: 4_299_999,
      added: 19,
      no_coldkey: 9,
      attributed: 0,
      unread: 0,
    });
  });

  test("four stakes finney wrapped are each the account the chain ran them as", async () => {
    // Read from the public API on 2026-12-23, addresses as it serves them.
    const signers = {
      batch: "5Gdq5dufH9fPx2W3QNRcvQ1534eYsqpHhSsK38xKRC463Ch2",
      proxy: "5Gk6Z5gixx5E1TCzFkuoLGiiJJKcZ9TTCxqpSg2zCJRCbyp7",
      approver: "5GUFHbKC1GVT7nusP8ARwu3d3C9VS6Mad9RJVmZP2GAr5nTV",
      batchOfProxies: "5DkgPz2gNhaTLvUzVKyGyv8r6jSE9GuYDsZfcHQyFMqKCnPT",
    };
    const bytes = (address: string) => [
      Array.from(decodeSs58(address)!.publicKey),
    ];
    const call = (pallet: string, name: string, values: unknown) => ({
      name: pallet,
      values: [{ name, values }],
    });
    const stake = (hotkey: string, amount: number) =>
      call("SubtensorModule", "add_stake", {
        hotkey: bytes(hotkey),
        amount_staked: amount,
      });
    const id = (address: string) => ({ name: "Id", values: [bytes(address)] });
    const event = (
      hotkey: string,
      amount: number,
      coldkey: string,
      method: "StakeAdded" | "StakeRemoved" = "StakeAdded",
    ): Event => ({
      method,
      args: [bytes(hotkey), amount],
      row: {
        hotkey,
        coldkey,
        amount_tao: String(amount / 1e9),
      },
      posted: false,
    });

    const batched = "5ECvRLMj9jkbdM4sLuH5WvjUe87TcAdjRfUj5onN4iKqYYGm";
    const proxied = "5EhvL1FVkQPpMjZX4MAADcW42i3xPSF1KiCpuaxTYVr28sux";
    const byMultisig = "5HbLYXUBy1snPR8nfioQ7GoA9x76EELzEq9j7F32vWUQHm1x";
    // blake2-256 of the five signatories and the threshold: the event's own
    // account, and not the approver whose signature ran the call.
    const multisig = "5FVm4Y9GY45BQxGmxS3cwn7vbfi8CDcFVpgskVnxsXt5hvmF";
    const real = "5HZAAREPzwBc4EPWWeTHA2WRcJoCgy4UBk8mwYFWR5BTCNcT";
    const delegator = "5DnnNbdLfGn5UWpM5hQoFgwjP3FkgDETzDdew3fcDfGcx6s2";
    const spread: [string, number][] = [
      ["5E4hBXkG9uVc1y9zdNzgCiLHrPbFukChkYeN1LxFnZgg4ASL", 1_568_856_000],
      ["5D4oo3Z5VFUJtFWcK9wtfPqkGnzVubSFMnWnMKUVkDxsrWSj", 522_952_000],
      ["5CsvRJXuR955WojnGMdok1hbhffZyB4N5ocrv82f3p5A2zVp", 3_137_712_000],
    ];
    const cases: [number, Block, string[]][] = [
      [
        1_035_674,
        {
          signer: signers.batch,
          pallet: "Utility",
          call: "batch_all",
          callArgs: {
            calls: [
              call("SubtensorModule", "remove_stake", {
                hotkey: bytes(batched),
                amount_unstaked: 1_001_000_000,
              }),
              call("SubtensorModule", "burned_register", {
                hotkey: bytes(batched),
                netuid: 11,
              }),
            ],
          },
          events: [
            event(batched, 1_001_000_000, signers.batch, "StakeRemoved"),
          ],
        },
        [signers.batch],
      ],
      [
        3_499_555,
        {
          signer: signers.proxy,
          pallet: "Proxy",
          call: "proxy",
          callArgs: { real: id(real), call: stake(proxied, 148_750_847) },
          events: [event(proxied, 148_750_847, real)],
        },
        [real],
      ],
      [
        2_475_257,
        {
          signer: signers.approver,
          pallet: "Multisig",
          call: "as_multi",
          callArgs: { threshold: 3, call: stake(byMultisig, 334_000_000_000) },
          events: [
            event(byMultisig, 334_000_000_000, multisig),
            {
              pallet: "Multisig",
              method: "MultisigExecuted",
              args: {
                approving: bytes(signers.approver),
                multisig: bytes(multisig),
              },
            },
          ],
        },
        [multisig],
      ],
      [
        4_299_949,
        {
          signer: signers.batchOfProxies,
          pallet: "Utility",
          call: "batch",
          callArgs: {
            calls: spread.map(([hotkey, amount]) =>
              call("Proxy", "proxy", {
                real: id(delegator),
                call: stake(hotkey, amount),
              }),
            ),
          },
          events: spread.map(([hotkey, amount]) =>
            event(hotkey, amount, delegator),
          ),
        },
        [delegator, delegator, delegator],
      ],
    ];
    for (const [height, block, coldkeys] of cases) {
      const { db } = await refilled(height, [block]);
      const { rows: written } = await db.query<{ coldkey: string }>(
        "SELECT coldkey FROM chain.account_event_rows ORDER BY event_index",
      );
      assert.deepEqual(
        written.map((row) => row.coldkey),
        coldkeys,
        `block ${height}`,
      );
    }
  });

  test("the job adds nothing while a known early stake is misread", async () => {
    const signer = "5Gdq5dufH9fPx2W3QNRcvQ1534eYsqpHhSsK38xKRC463Ch2";
    const hotkey = "5ECvRLMj9jkbdM4sLuH5WvjUe87TcAdjRfUj5onN4iKqYYGm";
    const bytes = [Array.from(decodeSs58(hotkey)!.publicKey)];
    const hold = async (calls: unknown) => {
      const { db, core } = await world();
      await core.write(
        "finney",
        rows(
          1_035_674,
          [
            {
              signer,
              pallet: "Utility",
              call: "batch_all",
              callArgs: { calls },
              events: [
                ...[0, 1, 2].map(() => ({ method: "Other", args: [] })),
                { method: "StakeRemoved", args: [bytes, 1_001_000_000] },
              ],
            },
          ],
          "older",
        ),
      );
      const examples = await db.query(
        "SELECT block_number::int, event_index, made_by, expected, read_as FROM chain.early_stake_examples()",
      );
      return { db, examples: examples.rows };
    };
    const example = {
      block_number: 1_035_674,
      event_index: 3,
      made_by: "batch_all",
      expected: signer,
    };
    const stored = await hold([
      {
        name: "SubtensorModule",
        values: [{ name: "remove_stake", values: { hotkey: bytes } }],
      },
    ]);
    assert.deepEqual(stored.examples, [{ ...example, read_as: signer }]);
    // The same call in the form the API renders it, which the core never holds.
    const rendered = await hold([
      {
        call_module: "SubtensorModule",
        call_function: "remove_stake",
        call_args: { hotkey },
      },
    ]);
    assert.deepEqual(rendered.examples, [{ ...example, read_as: null }]);
    await assert.rejects(
      rendered.db.exec("CALL chain.run_account_event_refill(0, NULL)"),
      /batch_all at 1035674-3 reads nothing, not 5Gdq5dufH9/,
    );
    assert.equal(
      (await rendered.db.query("SELECT FROM chain.account_events")).rows.length,
      0,
    );
  });

  test("locks, identities and orders name their accounts, subnets and alpha", async () => {
    const event = (
      method: string,
      args: unknown,
      row: Record<string, unknown>,
      pallet = "SubtensorModule",
    ): Event => ({ pallet, method, args, row, posted: false });
    const signer = { signer: raw(5), order_id: [Array(32).fill(9)] };
    const { db } = await refilled(9_100_000, [
      {
        events: [
          event(
            "StakeLocked",
            { coldkey: raw(1), hotkey: raw(2), netuid: [90], amount: [64_798] },
            {
              coldkey: ss58(1),
              hotkey: ss58(2),
              netuid: 90,
              alpha_amount: "0.000064798",
            },
          ),
          event(
            "StakeUnlocked",
            { coldkey: raw(1), hotkey: raw(2), netuid: 122, amount: 3 },
            {
              coldkey: ss58(1),
              hotkey: ss58(2),
              netuid: 122,
              alpha_amount: "0.000000003",
            },
          ),
          event(
            "LockMoved",
            {
              coldkey: raw(1),
              origin_hotkey: raw(2),
              destination_hotkey: raw(3),
              netuid: [90],
            },
            { coldkey: ss58(1), hotkey: ss58(3), netuid: 90 },
          ),
          event(
            "PerpetualLockUpdated",
            { coldkey: raw(1), netuid: [17], enabled: true },
            { coldkey: ss58(1), netuid: 17 },
          ),
        ],
      },
      {
        events: [
          event("ChainIdentitySet", [raw(4)], { coldkey: ss58(4) }),
          event(
            "ArbitrationPeriodExtended",
            { coldkey: raw(4) },
            { coldkey: ss58(4) },
          ),
          event(
            "OrderExecuted",
            { ...signer, netuid: [103], amount_in: 7, amount_out: 8 },
            { coldkey: ss58(5), netuid: 103 },
            "LimitOrders",
          ),
          event("OrderCancelled", signer, { coldkey: ss58(5) }, "LimitOrders"),
          event(
            "LinkedOutputRecorded",
            { ...signer, total: 7 },
            { coldkey: ss58(5) },
            "LimitOrders",
          ),
          event(
            "OrderApproved",
            { ...signer, nonce: 1 },
            { coldkey: ss58(5) },
            "LimitOrders",
          ),
        ],
      },
    ]);
    assert.deepEqual(await progress(db), {
      last_block: 9_100_001,
      pending_through: 9_099_999,
      added: 10,
      no_coldkey: 0,
      attributed: 0,
      unread: 0,
    });
  });

  test("each of the 43 kinds no decoder read names its accounts, subnet and moved amounts", async () => {
    const { db } = await refilled(9_400_000, [
      { events: UNREAD_KINDS.slice(0, 25) },
      { events: UNREAD_KINDS.slice(25) },
    ]);
    const { rows: kinds } = await db.query<{ name: string }>(
      "SELECT name FROM chain.account_event_refill_kinds WHERE last_block IS NULL ORDER BY name",
    );
    assert.equal(kinds.length, 43);
    assert.deepEqual(
      [...new Set(UNREAD_KINDS.map(({ method }) => method))].toSorted(),
      kinds.map(({ name }) => name).toSorted(),
    );
    assert.deepEqual(await progress(db), {
      last_block: 9_400_001,
      pending_through: 9_399_999,
      added: UNREAD_KINDS.length,
      no_coldkey: 0,
      attributed: 0,
      unread: 0,
    });
  });

  test("a kind the live decoder wrote before the refill reached it keeps its one row", async () => {
    const [burned, forgotten] = UNREAD_KINDS.filter(({ method }) =>
      ["AlphaBurned", "SetChildren"].includes(method),
    );
    const { db } = await refilled(9_450_000, [
      { events: [{ ...burned!, posted: burned!.row }, forgotten!] },
    ]);
    assert.equal(((await progress(db)) as { added: number }).added, 1);
  });

  test("their rows change no stake flow and no holder flow", async () => {
    const stake = (method: string, tao: number): Event => ({
      method,
      args: [raw(1), raw(2), tao * 1e9, 2e9, [19]],
      row: {
        coldkey: ss58(1),
        hotkey: ss58(2),
        netuid: 19,
        amount_tao: String(tao),
        alpha_amount: "2",
      },
    });
    const { db, core } = await world();
    const FIRST = 9_500_000;
    await core.write(
      "finney",
      rows(
        FIRST,
        [
          { events: [] },
          { events: [stake("StakeAdded", 5), ...UNREAD_KINDS] },
          { events: [stake("StakeRemoved", 3)] },
        ],
        "older",
      ),
    );
    await db.query("UPDATE chain.account_event_refill SET first_block = $1", [
      FIRST,
    ]);
    // Held from two days before, so the day the holder flow reads is whole.
    await db.query(
      `UPDATE chain.blocks SET produced_at = produced_at - interval '2 days',
         observed_at = observed_at - interval '2 days' WHERE block_number = $1`,
      [FIRST],
    );
    const env = {
      NATIVE_PROJECTIONS: "enabled",
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (text: string, values: unknown[] = []) =>
            (await db.query(toPositionalPlaceholders(text), values)).rows,
        },
      },
    };
    const now = T0 + 60_000;
    const read = async () => {
      // Neither read may be answered from what the first one kept.
      resetModuleState();
      const flow = await loadChainCoreStakeFlow(env, DEFAULT_CHAIN_NETWORK, T0);
      const holders = await loadChainCoreTopHolderFlows(
        env,
        DEFAULT_CHAIN_NETWORK,
        now,
        [ss58(1), ss58(2)],
        { net_flow_1d: 1 },
      );
      return { flow, holders };
    };
    const before = await read();
    assert.deepEqual(
      before
        .flow!.map((row) => [row.event_kind, Number(row.total_tao)])
        .toSorted(),
      [
        ["StakeAdded", 5],
        ["StakeRemoved", 3],
      ],
    );
    assert.deepEqual(before.holders, [{ coldkey: ss58(1), net_flow_1d: 2 }]);
    assert.equal(await step(db), true);
    assert.equal(
      ((await progress(db)) as { added: number }).added,
      UNREAD_KINDS.length,
    );
    assert.deepEqual(await read(), before);
  });

  test("a second mechanism's weights take their subnet, in the rows and every rollup", async () => {
    const weights = (
      method: string,
      index: number,
      hotkey: number,
      netuid: number | null,
    ): Event => ({
      method,
      args: method.endsWith("Committed")
        ? [raw(hotkey), [index], [Array(32).fill(1)]]
        : [[index], raw(hotkey)],
      row: { hotkey: ss58(hotkey), netuid },
      ...(index >= 1024
        ? { posted: { hotkey: ss58(hotkey), netuid: null } }
        : {}),
    });
    const { db } = await refilled(
      9_200_000,
      [
        {
          events: [
            weights("TimelockedWeightsRevealed", 74, 2, 74),
            weights("TimelockedWeightsRevealed", 4096 + 74, 2, 74),
            weights("TimelockedWeightsCommitted", 4096 + 113, 2, 113),
          ],
        },
        {
          events: [
            weights("CRV3WeightsCommitted", 2 * 4096 + 87, 3, 87),
            weights("CRV3WeightsRevealed", 4096 + 87, 3, 87),
            // The day's no-subnet total keeps what no subnet can be read for.
            weights("TimelockedWeightsRevealed", 4096 + 2000, 2, null),
            weights("TimelockedWeightsRevealed", 4096 + 75, 2, 75),
          ],
        },
      ],
      1,
    );
    assert.deepEqual(await progress(db), {
      last_block: 9_200_001,
      pending_through: 9_199_999,
      added: 0,
      no_coldkey: 0,
      attributed: 5,
      unread: 0,
    });
  });

  test("one slice adds a row and gives another its subnet", async () => {
    const { db } = await refilled(9_300_000, [
      {
        events: [
          {
            method: "TimelockedWeightsRevealed",
            args: [[4096 + 90], raw(2)],
            row: { hotkey: ss58(2), netuid: 90 },
            posted: { hotkey: ss58(2), netuid: null },
          },
          {
            method: "StakeLocked",
            args: { coldkey: raw(1), hotkey: raw(2), netuid: 90, amount: 4 },
            row: {
              coldkey: ss58(1),
              hotkey: ss58(2),
              netuid: 90,
              alpha_amount: "0.000000004",
            },
            posted: false,
          },
        ],
      },
    ]);
    assert.deepEqual(await progress(db), {
      last_block: 9_300_000,
      pending_through: 9_299_999,
      added: 1,
      no_coldkey: 0,
      attributed: 1,
      unread: 0,
    });
  });

  test("a rerun over the same blocks changes nothing", async () => {
    const { db } = await refilled(BASE, stakes);
    const before = await held(db);
    await db.exec(
      "UPDATE chain.account_event_refill SET pending_through = last_block",
    );
    assert.equal(await step(db), true);
    assert.equal(await step(db), false);
    assert.deepEqual(await held(db), before);
  });

  test("an event that names no account stays raw, and is counted", async () => {
    const { db, core } = await world();
    await core.write(
      "finney",
      rows(
        BASE,
        [{ events: [{ method: "StakeAdded", args: [null, 5] }] }],
        "older",
      ),
    );
    await db.query("UPDATE chain.account_event_refill SET first_block = $1", [
      BASE,
    ]);
    assert.equal(await step(db), true);
    assert.deepEqual(await progress(db), {
      last_block: BASE,
      pending_through: BASE - 1,
      added: 0,
      no_coldkey: 0,
      attributed: 0,
      unread: 1,
    });
    assert.deepEqual((await held(db)).rows, []);
  });

  test("it waits for whole coverage and for the rollups' own fill", async () => {
    const { db, core } = await world();
    // Nothing held yet: no range to set.
    assert.equal(await step(db), false);
    await core.write("finney", rows(BASE, stakes, "older"));
    // Its floor is genesis, which this core does not hold.
    assert.equal(await step(db), false);
    await db.query("UPDATE chain.account_event_refill SET first_block = $1", [
      BASE,
    ]);
    await db.query(
      `INSERT INTO chain.account_event_rollup_fill (network_id, first_block, last_block, pending_through)
       VALUES ('finney', $1, $1, $1)`,
      [BASE],
    );
    assert.equal(await step(db), false);
    await db.exec(
      "UPDATE chain.account_event_rollup_fill SET pending_through = first_block - 1",
    );
    assert.equal(await step(db), true);
  });
});

test("an address made in SQL is the one the API makes", async () => {
  const { db } = await world();
  const keys = [
    new Uint8Array(32),
    new Uint8Array(32).fill(255),
    ...Array.from({ length: 60 }, (_, n) => key(n)),
    ...Array.from({ length: 60 }, (_, n) =>
      Uint8Array.from(
        { length: 32 },
        (_, i) => (n * n * 17 + i * i * 13) & 255,
      ),
    ),
  ];
  const { rows: made } = await db.query<{ address: string }>(
    `SELECT chain.ss58_address(decode(h, 'hex')) AS address
     FROM unnest($1::text[]) WITH ORDINALITY AS t(h, o) ORDER BY o`,
    [keys.map((bytes) => Buffer.from(bytes).toString("hex"))],
  );
  assert.deepEqual(
    made.map((row) => row.address),
    keys.map((bytes) => encodeAccountId32(bytes)),
  );
  const { rows: short } = await db.query(
    "SELECT chain.ss58_address('\\x01') AS address",
  );
  assert.deepEqual(short, [{ address: null }]);
});
