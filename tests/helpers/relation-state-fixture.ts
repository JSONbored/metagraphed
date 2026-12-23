// One fixture of the state schema's relation tables (ADR 0029 phase 5,
// migration 0095) and the reads the switched account and subnet routes make
// of it, shared by the PGlite suite (tests/relation-state-stores.test.ts)
// and the PostgreSQL 18 suites (tests/*.pg18.ts), so the same rows and the
// same expectations run on both engines.
//
// The chain core rows are inserted as the writer inserts them -- extrinsics
// before their events -- and migration 0095's trigger derives the relation
// events from them; the validity ranges and observations are inserted as the
// relation ranges writer leaves them.
import assert from "node:assert/strict";
import { blake2b } from "@noble/hashes/blake2.js";
import type { AccountIdentityStateStore } from "../../src/account-identity-state.ts";
import { multisigAccount } from "../../src/account-relations.ts";
import { orderStatusKeySuffix } from "../../src/pg-subnet-limit-orders.ts";
import { encodeAccountId32 } from "../../src/ss58.ts";

export const RELATION_STATE_MIGRATIONS = [
  "0057_chain_core.sql",
  "0060_subnet_emission_state.sql",
  "0061_subnet_commitments.sql",
  "0095_state_relations.sql",
  "0114_limit_order_detail.sql",
  "0145_state_history.sql",
] as const;

/** Runs one statement with `$n` parameters. */
export type Exec = (text: string, values?: unknown[]) => Promise<unknown>;

/** The first block the fixture holds, and its time. */
export const BASE = 5_000_000;
const BASE_SECONDS = 1_796_000_000;
export const blockMs = (block: number) =>
  String((BASE_SECONDS + (block - BASE) * 12) * 1000);
/** When each relation family's newest read was observed. */
export const OBSERVED_MS = "1796000300000";

const keyBytes = (n: number) => new Uint8Array(32).fill(n);
export const keyHex = (n: number) => Buffer.from(keyBytes(n)).toString("hex");
export const address = (n: number) => encodeAccountId32(keyBytes(n))!;
export const ALICE = address(1);
export const BOB = address(2);
export const CAROL = address(3);
export const DAVE = address(4);
/** pallet_multisig's account for ALICE, BOB and CAROL at threshold 2. */
const MULTISIG_KEY = multisigAccount([1, 2, 3].map(keyBytes), 2);
export const MULTISIG = encodeAccountId32(MULTISIG_KEY)!;
const MULTISIG_HEX = Buffer.from(MULTISIG_KEY).toString("hex");
/** An account a decoy composition claims, which no composition hashes to. */
export const NOT_A_MULTISIG = address(9);

export const H160_HELD = `0x${"aa".repeat(20)}`;
export const H160_LOST = `0x${"bb".repeat(20)}`;
export const H160_STORAGE = `0x${"cc".repeat(20)}`;
export const ANNOUNCEMENT_HASH = `0x${"ab".repeat(32)}`;
/** The hash the runtime carried BOB's v1 scheduled swap to DAVE in as:
 * DAVE's key's Blake2-256. */
export const SCHEDULED_HASH = `0x${Buffer.from(
  blake2b(keyBytes(4), { dkLen: 32 }),
).toString("hex")}`;
export const ORDER = {
  executed: `0x${"11".repeat(32)}`,
  cancelled: `0x${"22".repeat(32)}`,
  elsewhere: `0x${"33".repeat(32)}`,
  unplaced: `0x${"44".repeat(32)}`,
  skipped: `0x${"55".repeat(32)}`,
};

const asArgs = (n: number) => [[...keyBytes(n)]];
const multisigArgs = [[...MULTISIG_KEY]];
const hashArgs = (hash: string) => [[...Buffer.from(hash.slice(2), "hex")]];
const bytes = (text: string) => [...Buffer.from(text, "utf8")];

/** IdentitiesV2's seven fields as set_identity carries them. */
function setIdentity(fields: Record<string, string>) {
  return [
    "name",
    "url",
    "github_repo",
    "image",
    "discord",
    "description",
    "additional",
  ].map((name) => ({
    name,
    type: "Vec<u8>",
    value: bytes(fields[name] ?? ""),
  }));
}
export const IDENTITY_FIRST = {
  name: "Alice",
  url: "https://alice.example",
  github_repo: "https://github.com/alice/repo",
  image: "",
  discord: "alice#1",
  description: "first",
  additional: "",
};
export const IDENTITY_SECOND = { ...IDENTITY_FIRST, name: "Alice Two" };

const EVENT_KINDS = [
  ["SubtensorModule", "ChainIdentitySet"],
  ["SubtensorModule", "ColdkeySwapAnnounced"],
  ["SubtensorModule", "ColdkeySwapScheduled"],
  ["Multisig", "NewMultisig"],
  ["Multisig", "MultisigApproval"],
  ["LimitOrders", "OrderExecuted"],
  ["LimitOrders", "OrderCancelled"],
  ["LimitOrders", "OrderSkipped"],
] as const;
const CALLS = [
  ["SubtensorModule", "set_identity"],
  ["Multisig", "as_multi"],
  ["Balances", "transfer_keep_alive"],
  ["LimitOrders", "execute_orders"],
  ["Utility", "batch"],
] as const;

interface Extrinsic {
  block: number;
  index: number;
  call: (typeof CALLS)[number][1];
  args: unknown;
}
interface Event {
  block: number;
  index: number;
  kind: (typeof EVENT_KINDS)[number][1];
  extrinsic?: number;
  args: unknown;
}

const multisigCall = (threshold: number, others: number[]) => [
  { name: "threshold", type: "u16", value: threshold },
  {
    name: "other_signatories",
    type: "Vec<AccountId32>",
    value: others.map(asArgs),
  },
];

/** One order as LimitOrders' OrderTerms V1 carries it. */
const orderTerms = (
  signer: number,
  netuid: number,
  type: string,
  limitPrice: number,
) => ({
  signer: asArgs(signer),
  hotkey: asArgs(9),
  netuid: [netuid],
  order_type: { name: type, values: [] },
  amount: 100_000_000,
  limit_price: limitPrice,
  expiry: 1_811_840_957_420,
  fee_rate: [3_000_000],
  fee_recipient: asArgs(9),
  relayer: { name: "None", values: [] },
  max_slippage: { name: "None", values: [] },
  chain_id: 964,
  partial_fills_enabled: false,
});
/** execute_orders' arguments: each order signed, as a relayer submits it. */
const executeOrders = (orders: ReturnType<typeof orderTerms>[]) => ({
  orders: orders.map((terms) => ({
    order: { name: "V1", values: [terms] },
    signature: { name: "Sr25519", values: [Array(64).fill(1)] },
    partial_fill: { name: "None", values: [] },
  })),
  should_fail: false,
});
/** The limit prices the fixture's orders carry. */
export const LIMIT_PRICE = { executed: 109_204_029, skipped: 42 };

const EXTRINSICS: Extrinsic[] = [
  // ALICE sets an identity, sets the same one again, then changes it; the
  // fourth ChainIdentitySet's extrinsic carries no set_identity at all.
  {
    block: BASE + 1,
    index: 1,
    call: "set_identity",
    args: setIdentity(IDENTITY_FIRST),
  },
  {
    block: BASE + 2,
    index: 1,
    call: "set_identity",
    args: setIdentity(IDENTITY_FIRST),
  },
  {
    block: BASE + 3,
    index: 1,
    call: "set_identity",
    args: setIdentity(IDENTITY_SECOND),
  },
  { block: BASE + 4, index: 1, call: "transfer_keep_alive", args: [] },
  // ALICE opens the multisig with BOB and CAROL beside a decoy composition a
  // nested call names; BOB approves.
  {
    block: BASE + 8,
    index: 1,
    call: "as_multi",
    args: [
      ...multisigCall(2, [2, 3]),
      {
        name: "call",
        type: "RuntimeCall",
        value: {
          name: "Multisig",
          values: [
            {
              name: "as_multi",
              values: { threshold: 3, other_signatories: [asArgs(4)] },
            },
          ],
        },
      },
    ],
  },
  {
    block: BASE + 9,
    index: 1,
    call: "as_multi",
    args: multisigCall(2, [1, 3]),
  },
  // DAVE claims a multisig no composition hashes to.
  { block: BASE + 9, index: 2, call: "as_multi", args: multisigCall(2, [3]) },
  // A relayer executes ALICE's and CAROL's orders on 64 in one call a batch
  // dispatched.
  {
    block: BASE + 10,
    index: 1,
    call: "batch",
    args: [
      {
        name: "calls",
        type: "Vec<RuntimeCall>",
        value: [
          {
            name: "LimitOrders",
            values: [
              {
                name: "execute_orders",
                values: executeOrders([
                  orderTerms(1, 64, "LimitBuy", LIMIT_PRICE.executed),
                  orderTerms(3, 64, "LimitSell", LIMIT_PRICE.skipped),
                ]),
              },
            ],
          },
        ],
      },
    ],
  },
  // BOB's two TakeProfit orders on 64 at different prices, which the
  // execution's own signer, subnet and type cannot tell apart, and his
  // LimitBuy on 7.
  {
    block: BASE + 11,
    index: 1,
    call: "execute_orders",
    args: Object.entries(
      executeOrders([
        orderTerms(2, 64, "TakeProfit", 5),
        orderTerms(2, 64, "TakeProfit", 6),
        orderTerms(2, 7, "LimitBuy", 9),
      ]),
    ).map(([name, value]) => ({ name, type: "", value })),
  },
];

const orderExecuted = (
  order: string,
  signer: number,
  netuid: number,
  type: string,
  amount: number,
) => ({
  order_id: hashArgs(order),
  signer: asArgs(signer),
  netuid: [netuid],
  order_type: { name: type, values: [] },
  amount_in: amount,
  amount_out: 1,
});

const EVENTS: Event[] = [
  ...[1, 2, 3, 4].map((offset) => ({
    block: BASE + offset,
    index: 2,
    kind: "ChainIdentitySet" as const,
    extrinsic: 1,
    args: [asArgs(1)],
  })),
  ...[6, 7].map((offset) => ({
    block: BASE + offset,
    index: 3,
    kind: "ColdkeySwapAnnounced" as const,
    args: { who: asArgs(1), new_coldkey_hash: hashArgs(ANNOUNCEMENT_HASH) },
  })),
  // The v1 scheduler's swaps: BOB's to DAVE, which the runtime carried into
  // his announcement as SCHEDULED_HASH, and CAROL's to ALICE, whose
  // announcement holds no hash to check it against.
  ...[
    [2, 4],
    [3, 1],
  ].map(([from, to]) => ({
    block: BASE + 5,
    index: 3 + from!,
    kind: "ColdkeySwapScheduled" as const,
    args: {
      old_coldkey: asArgs(from!),
      new_coldkey: asArgs(to!),
      execution_block: BASE + 36_005,
      swap_cost: 100_000_000,
    },
  })),
  {
    block: BASE + 8,
    index: 4,
    kind: "NewMultisig",
    extrinsic: 1,
    args: {
      approving: asArgs(1),
      multisig: multisigArgs,
      call_hash: Array(32).fill(7),
    },
  },
  {
    block: BASE + 9,
    index: 4,
    kind: "MultisigApproval",
    extrinsic: 1,
    args: {
      approving: asArgs(2),
      timepoint: { height: BASE + 8, index: 1 },
      multisig: multisigArgs,
      call_hash: Array(32).fill(7),
    },
  },
  {
    block: BASE + 9,
    index: 5,
    kind: "NewMultisig",
    extrinsic: 2,
    args: {
      approving: asArgs(4),
      multisig: asArgs(9),
      call_hash: Array(32).fill(8),
    },
  },
  {
    block: BASE + 10,
    index: 6,
    kind: "OrderExecuted",
    extrinsic: 1,
    args: orderExecuted(ORDER.executed, 1, 64, "LimitBuy", 65_802_619_318),
  },
  {
    block: BASE + 10,
    index: 7,
    kind: "OrderExecuted",
    extrinsic: 1,
    args: orderExecuted(ORDER.skipped, 3, 64, "LimitSell", 7),
  },
  {
    block: BASE + 11,
    index: 6,
    kind: "OrderExecuted",
    extrinsic: 1,
    args: orderExecuted(ORDER.cancelled, 2, 64, "TakeProfit", 5),
  },
  {
    block: BASE + 11,
    index: 7,
    kind: "OrderExecuted",
    extrinsic: 1,
    args: orderExecuted(ORDER.elsewhere, 2, 7, "LimitBuy", 9),
  },
  {
    block: BASE + 12,
    index: 6,
    kind: "OrderCancelled",
    args: { order_id: hashArgs(ORDER.cancelled), signer: asArgs(2) },
  },
  {
    block: BASE + 12,
    index: 7,
    kind: "OrderCancelled",
    args: { order_id: hashArgs(ORDER.unplaced), signer: asArgs(3) },
  },
  {
    block: BASE + 13,
    index: 6,
    kind: "OrderSkipped",
    args: {
      order_id: hashArgs(ORDER.skipped),
      reason: { name: "Other", values: [] },
    },
  },
];

const identityRow = (fields: Record<string, string>) =>
  [
    "name",
    "url",
    "github_repo",
    "image",
    "discord",
    "description",
    "additional",
  ].map((name) => fields[name] ?? "");

/** The chain core, its derived relations, the relation families' validity
 * ranges and their observations. */
export async function seedRelationState(exec: Exec): Promise<void> {
  await exec("SELECT chain.ensure_partitions('finney', $1, $2)", [
    BASE,
    BASE + 20,
  ]);
  for (const [pallet, name] of EVENT_KINDS)
    await exec("INSERT INTO chain.event_kinds (pallet, name) VALUES ($1, $2)", [
      pallet,
      name,
    ]);
  for (const [pallet, name] of CALLS)
    await exec("INSERT INTO chain.calls (pallet, name) VALUES ($1, $2)", [
      pallet,
      name,
    ]);
  await exec(
    "INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, produced_at, " +
      "extrinsic_count, event_count, fee_rao, tip_rao, observed_at) " +
      "SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497, " +
      "to_timestamp($3::bigint + (b - $1) * 12), 1, 1, 0, 0, now() " +
      "FROM generate_series($1::bigint, $2::bigint) b",
    [BASE, BASE + 20, BASE_SECONDS],
  );
  await exec(
    "INSERT INTO chain.coverage (network_id, family, complete_from, complete_through) " +
      "VALUES ('finney', 'events', $1, $2)",
    [BASE, BASE + 20],
  );
  await exec(
    "INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index, call, success, args) " +
      "SELECT 'finney', x.block, x.index, c.call, true, x.args " +
      "FROM jsonb_to_recordset($1::jsonb) AS x(block bigint, index integer, call text, args jsonb) " +
      "JOIN chain.calls c ON c.name = x.call",
    [JSON.stringify(EXTRINSICS)],
  );
  await exec(
    "INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args) " +
      "SELECT 'finney', e.block, e.index, k.kind, CASE WHEN e.extrinsic IS NULL THEN 0 ELSE 1 END, " +
      "e.extrinsic, e.args " +
      "FROM jsonb_to_recordset($1::jsonb) AS e(block bigint, index integer, kind text, extrinsic integer, args jsonb) " +
      "JOIN chain.event_kinds k ON k.name = e.kind",
    [JSON.stringify(EVENTS)],
  );

  // IdentitiesV2: ALICE's identity, current and an older closed range.
  await exec(
    "INSERT INTO state.identities (coldkey, valid_from, valid_to, name, url, github_repo, image, " +
      "discord, description, additional) VALUES " +
      "(decode($1, 'hex'), 10, 20, 'old', '', '', '', '', '', ''), " +
      "(decode($1, 'hex'), 20, NULL, $2, $3, $4, $5, $6, $7, $8)",
    [keyHex(1), ...identityRow(IDENTITY_SECOND)],
  );
  // Proxy.Proxies: ALICE's three current definitions and one she removed.
  await exec(
    "INSERT INTO state.proxies (delegator, delegate, proxy_type, delay, valid_from, valid_to, deposit) VALUES " +
      "(decode($1, 'hex'), decode($3, 'hex'), 'Staking', 0, 20, NULL, 1000000000), " +
      "(decode($1, 'hex'), decode($2, 'hex'), 'Staking', 0, 20, NULL, 1000000000), " +
      "(decode($1, 'hex'), decode($2, 'hex'), 'Any', 10, 20, NULL, 1000000000), " +
      "(decode($1, 'hex'), decode($4, 'hex'), 'Any', 0, 10, 20, 500)",
    [keyHex(1), keyHex(2), keyHex(3), keyHex(4)],
  );
  // The coldkey swap state.
  await exec(
    "INSERT INTO state.coldkey_swap_announcements (coldkey, valid_from, valid_to, new_coldkey, " +
      "announcement_hash, execute_at, disputed_at, policy_snapshot) VALUES " +
      "(decode($1, 'hex'), 20, NULL, decode($2, 'hex'), decode($4, 'hex'), 5036000, 0, true), " +
      "(decode($2, 'hex'), 20, NULL, NULL, decode($5, 'hex'), 5035000, 5001000, NULL), " +
      "(decode($3, 'hex'), 20, NULL, NULL, NULL, NULL, NULL, NULL), " +
      "(decode($3, 'hex'), 10, 20, NULL, NULL, 1, NULL, NULL)",
    [
      keyHex(1),
      keyHex(2),
      keyHex(3),
      ANNOUNCEMENT_HASH.slice(2),
      SCHEDULED_HASH.slice(2),
    ],
  );
  await exec(
    "INSERT INTO state.coldkey_swap_policy (valid_from, valid_to, announcement_delay, reannouncement_delay) " +
      "VALUES (10, 20, 30000, NULL), (20, NULL, 36000, 7200)",
  );
  await exec(
    "INSERT INTO state.coldkey_successors (coldkey, valid_from, valid_to, successor, root) VALUES " +
      "(decode($1, 'hex'), 20, NULL, decode($2, 'hex'), NULL), " +
      "(decode($2, 'hex'), 20, NULL, NULL, decode($1, 'hex'))",
    [keyHex(1), keyHex(2)],
  );
  await exec(
    "INSERT INTO state.hotkey_successors (netuid, hotkey, valid_from, valid_to, successor, root) VALUES " +
      "(7, decode($1, 'hex'), 20, NULL, NULL, decode($2, 'hex')), " +
      "(3, decode($1, 'hex'), 20, NULL, decode($2, 'hex'), decode($2, 'hex')), " +
      "(5, decode($1, 'hex'), 10, 20, decode($2, 'hex'), NULL)",
    [keyHex(1), keyHex(2)],
  );
  // AssociatedEvmAddress: H160_HELD lost (64, 7)'s first association, whose
  // newest range carries no hotkey, and holds (2, 1); H160_LOST holds
  // nothing now; H160_STORAGE holds (6, 6).
  await exec(
    "INSERT INTO state.evm_associations (netuid, uid, valid_from, valid_to, evm_key, associated_block, hotkey) VALUES " +
      "(64, 7, $1, $3, decode($4, 'hex'), 9000000, decode($7, 'hex')), " +
      "(64, 7, $3, NULL, decode($4, 'hex'), 9000100, NULL), " +
      "(2, 1, $2, NULL, decode($4, 'hex'), 8000000, decode($8, 'hex')), " +
      "(5, 5, $1, $2, decode($5, 'hex'), 7000000, decode($9, 'hex')), " +
      "(6, 6, $3, NULL, decode($6, 'hex'), 7500000, decode($10, 'hex'))",
    [
      BASE + 1,
      BASE + 2,
      BASE + 3,
      H160_HELD.slice(2),
      H160_LOST.slice(2),
      H160_STORAGE.slice(2),
      keyHex(1),
      keyHex(2),
      keyHex(3),
      keyHex(4),
    ],
  );
  // LimitOrders.Orders as the storage snapshot keeps it: ALICE's order
  // fulfilled (partly filled before), CAROL's partly filled, BOB's cancelled.
  await exec(
    "INSERT INTO state.storage_entries (pallet, item, key_suffix, valid_from, valid_to, key, value, digest) " +
      "SELECT 'LimitOrders', 'Orders', decode(o.suffix, 'hex'), o.valid_from, o.valid_to, " +
      "jsonb_build_array('0x' || right(o.suffix, 64)), o.value, sha256(decode(o.suffix, 'hex')) " +
      "FROM jsonb_to_recordset($1::jsonb) AS o(suffix text, valid_from bigint, valid_to bigint, value jsonb)",
    [
      JSON.stringify(
        [
          [ORDER.executed, 10, 20, { name: "PartiallyFilled", values: [1] }],
          [ORDER.executed, 20, null, { name: "Fulfilled", values: [] }],
          [ORDER.skipped, 20, null, { name: "PartiallyFilled", values: [7] }],
          [ORDER.cancelled, 20, null, { name: "Cancelled", values: [] }],
        ].map(([id, valid_from, valid_to, value]) => ({
          suffix: orderStatusKeySuffix(id as string),
          valid_from,
          valid_to,
          value,
        })),
      ),
    ],
  );
  await exec(
    "INSERT INTO state.observations (family, block_number, observed_at) " +
      "SELECT f, $1::bigint, to_timestamp($2::double precision / 1000) " +
      "FROM unnest(ARRAY['identities', 'proxies', 'coldkey_swaps', 'evm_associations']) f",
    [BASE + 20, OBSERVED_MS],
  );
}

type Row = Record<string, unknown>;
export interface Stores {
  proxies: { rows(delegator: string): Promise<Row[]> };
  coldkeySwaps: {
    pending(): Promise<Row[]>;
    announcement(coldkey: string): Promise<Row[]>;
    policy(): Promise<Row[]>;
    lineage(key: string): Promise<Row[]>;
  };
  evm: { byH160(h160: string): Promise<Row[]> };
  multisigs: { byMember(ss58: string): Promise<Row[]> };
  limitOrders: { rows(netuid: number): Promise<Row[]> };
  identity: AccountIdentityStateStore;
}

/** The reads each switched store makes of the fixture, as the routes'
 * builders receive them. */
export async function assertRelationStateReads(stores: Stores): Promise<void> {
  await assertProxyReads(stores.proxies);
  await assertColdkeySwapReads(stores.coldkeySwaps);
  await assertEvmAssociationReads(stores.evm);
  await assertMultisigReads(stores.multisigs);
  await assertLimitOrderReads(stores.limitOrders);
  await assertIdentityReads(stores.identity);
}

/** Proxies: the current definitions, by delegate address, type and delay. */
export async function assertProxyReads(
  proxies: Stores["proxies"],
): Promise<void> {
  assert.deepEqual(await proxies.rows(ALICE), [
    {
      delegate: BOB,
      proxy_type: "Any",
      delay: "10",
      deposit: "1000000000",
      captured_at: OBSERVED_MS,
    },
    {
      delegate: BOB,
      proxy_type: "Staking",
      delay: "0",
      deposit: "1000000000",
      captured_at: OBSERVED_MS,
    },
    {
      delegate: CAROL,
      proxy_type: "Staking",
      delay: "0",
      deposit: "1000000000",
      captured_at: OBSERVED_MS,
    },
  ]);
  assert.deepEqual(await proxies.rows(DAVE), []);
  await assert.rejects(
    proxies.rows("not-an-address"),
    /Invalid native account proxies identity/,
  );
}

/** Coldkey swaps: soonest-executable first, the dispute derived from its
 * block, the announcement block from the newest ColdkeySwapAnnounced or
 * ColdkeySwapScheduled, and a scheduled swap's destination where the
 * announcement's hash commits to it. */
export async function assertColdkeySwapReads(
  coldkeySwaps: Stores["coldkeySwaps"],
): Promise<void> {
  const pending = await coldkeySwaps.pending();
  assert.deepEqual(pending, [
    {
      coldkey: BOB,
      new_coldkey: DAVE,
      announcement_hash: SCHEDULED_HASH,
      announced_at: String(BASE + 5),
      execute_at: "5035000",
      disputed: true,
      disputed_at: "5001000",
      policy_snapshot: null,
      // Read at BASE + 20: BOB's dispute decides, ALICE waits for 5,036,000,
      // and CAROL carries neither.
      status: "disputed",
      captured_at: OBSERVED_MS,
    },
    {
      coldkey: ALICE,
      new_coldkey: BOB,
      announcement_hash: ANNOUNCEMENT_HASH,
      announced_at: String(BASE + 7),
      execute_at: "5036000",
      disputed: false,
      disputed_at: null,
      policy_snapshot: true,
      status: "pending",
      captured_at: OBSERVED_MS,
    },
    {
      coldkey: CAROL,
      new_coldkey: null,
      announcement_hash: null,
      announced_at: String(BASE + 5),
      execute_at: null,
      disputed: null,
      disputed_at: null,
      policy_snapshot: null,
      status: null,
      captured_at: OBSERVED_MS,
    },
  ]);
  assert.deepEqual(await coldkeySwaps.announcement(ALICE), [pending[1]]);
  assert.deepEqual(await coldkeySwaps.announcement(DAVE), []);
  await assert.rejects(
    coldkeySwaps.announcement("not-an-address"),
    /Invalid native coldkey swap identity/,
  );
  assert.deepEqual(await coldkeySwaps.policy(), [
    {
      announcement_delay: "36000",
      reannouncement_delay: "7200",
      captured_at: OBSERVED_MS,
    },
  ]);
  assert.deepEqual(await coldkeySwaps.lineage(ALICE), [
    {
      kind: "coldkey",
      netuid: null,
      successor: BOB,
      root: null,
      captured_at: OBSERVED_MS,
    },
    {
      kind: "hotkey",
      netuid: 3,
      successor: BOB,
      root: BOB,
      captured_at: OBSERVED_MS,
    },
    {
      kind: "hotkey",
      netuid: 7,
      successor: null,
      root: BOB,
      captured_at: OBSERVED_MS,
    },
  ]);
  await assert.rejects(
    coldkeySwaps.lineage(""),
    /Invalid native key lineage identity/,
  );
}

/** EVM associations: every range, newest first, `current` on those held. */
export async function assertEvmAssociationReads(
  evm: Stores["evm"],
): Promise<void> {
  assert.deepEqual(await evm.byH160(H160_HELD), [
    {
      ss58: null,
      netuid: 64,
      uid: 7,
      associated_at: "9000100",
      captured_at: blockMs(BASE + 3),
      current: true,
    },
    {
      ss58: BOB,
      netuid: 2,
      uid: 1,
      associated_at: "8000000",
      captured_at: blockMs(BASE + 2),
      current: true,
    },
    {
      ss58: ALICE,
      netuid: 64,
      uid: 7,
      associated_at: "9000000",
      captured_at: blockMs(BASE + 1),
      current: false,
    },
  ]);
  assert.deepEqual(await evm.byH160(H160_LOST), [
    {
      ss58: CAROL,
      netuid: 5,
      uid: 5,
      associated_at: "7000000",
      captured_at: blockMs(BASE + 1),
      current: false,
    },
  ]);
  assert.deepEqual(await evm.byH160(`0x${"ef".repeat(20)}`), []);
  await assert.rejects(
    evm.byH160("not-an-address"),
    /Invalid native evm association identity/,
  );
}

/** Multisigs: membership from any side, the composition its hash proves. */
export async function assertMultisigReads(
  multisigs: Stores["multisigs"],
): Promise<void> {
  const multisig = {
    multisig: MULTISIG,
    threshold: "2",
    signatories: [ALICE, BOB, CAROL],
    captured_at: blockMs(BASE + 9),
  };
  assert.deepEqual(await multisigs.byMember(CAROL), [multisig]);
  assert.deepEqual(await multisigs.byMember(ALICE), [multisig]);
  assert.deepEqual(await multisigs.byMember(MULTISIG), [multisig]);
  assert.deepEqual(await multisigs.byMember(DAVE), []);
  assert.deepEqual(await multisigs.byMember(NOT_A_MULTISIG), []);
  await assert.rejects(
    multisigs.byMember("5short"),
    /Invalid native account multisigs identity/,
  );
}

/** Limit orders: the subnet's executed orders, each as its newest event
 * says, newest first; the price the one order of the execution's extrinsic
 * with its signer, subnet and type (none where two differ), the status the
 * current LimitOrders.Orders entry, else a cancellation's. */
export async function assertLimitOrderReads(
  limitOrders: Stores["limitOrders"],
): Promise<void> {
  assert.deepEqual(await limitOrders.rows(64), [
    {
      order_id: ORDER.skipped,
      owner: CAROL,
      kind: "LimitSell",
      amount: "7",
      price: String(LIMIT_PRICE.skipped),
      status: "PartiallyFilled",
      captured_at: blockMs(BASE + 13),
    },
    {
      order_id: ORDER.cancelled,
      owner: BOB,
      kind: "TakeProfit",
      amount: "5",
      price: null,
      status: "Cancelled",
      captured_at: blockMs(BASE + 12),
    },
    {
      order_id: ORDER.executed,
      owner: ALICE,
      kind: "LimitBuy",
      amount: "65802619318",
      price: String(LIMIT_PRICE.executed),
      status: "Fulfilled",
      captured_at: blockMs(BASE + 10),
    },
  ]);
  assert.deepEqual(await limitOrders.rows(66), []);
  await assert.rejects(
    limitOrders.rows(65536),
    /Invalid native subnet limit orders identity/,
  );
}

/** Identity: the current row, every current row, and the history. */
export async function assertIdentityReads(
  identity: Stores["identity"],
): Promise<void> {
  const alice = {
    account: ALICE,
    name: "Alice Two",
    url: IDENTITY_SECOND.url,
    github: IDENTITY_SECOND.github_repo,
    image: "",
    discord: IDENTITY_SECOND.discord,
    description: IDENTITY_SECOND.description,
    additional: "",
    captured_at: OBSERVED_MS,
  };
  assert.deepEqual(await identity.current(keyHex(1)), { row: alice });
  assert.deepEqual(await identity.current(keyHex(2)), { row: null });
  assert.deepEqual(await identity.current(null), { row: null });
  assert.deepEqual(await identity.all(), [alice]);
  const page = { limit: 10, offset: 0, before: null };
  const history = await identity.history(keyHex(1), page);
  assert.deepEqual(
    history?.map((row) => [row.block_number, row.event_index, row.name]),
    [
      [String(BASE + 3), 2, "Alice Two"],
      [String(BASE + 1), 2, "Alice"],
    ],
  );
  assert.deepEqual(history?.[1], {
    block_number: String(BASE + 1),
    event_index: 2,
    observed_at: blockMs(BASE + 1),
    name: "Alice",
    url: IDENTITY_FIRST.url,
    github: IDENTITY_FIRST.github_repo,
    image: "",
    discord: IDENTITY_FIRST.discord,
    description: IDENTITY_FIRST.description,
    additional: "",
  });
  assert.deepEqual(
    (
      await identity.history(keyHex(1), {
        limit: 1,
        offset: 0,
        before: { block: BASE + 3, index: 2 },
      })
    )?.map((row) => row.name),
    ["Alice"],
  );
  assert.deepEqual(
    (await identity.history(keyHex(1), { ...page, offset: 1 }))?.map(
      (row) => row.name,
    ),
    ["Alice"],
  );
  assert.deepEqual(await identity.history(keyHex(2), page), []);
  assert.deepEqual(await identity.history(null, page), []);
}

/** The multisig key, for suites that check the hash themselves. */
export const MULTISIG_KEY_HEX = MULTISIG_HEX;
