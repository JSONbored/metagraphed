// Internal sync contract; no public route or publication pointer.
//
// One state-sync body is part of a producer's pass over one family of chain
// state at one finalized block (ADR 0029 phases 2 and 3, migration 0070). A
// pass may be cut into chunks, each covering a declared range of the family's
// key, so a chunk answers for every key in its range: a key the range holds
// in the store and the chunk does not carry has left the chain. The writer
// keeps validity ranges (or per-epoch rows) and records the family's block
// once every chunk of the pass has landed.
//
// - `subnets`: NetworkRegisteredAt, SubnetOwnerHotkey, SubnetOwner and the
//   token name and symbol, per subnet (state.subnets). Keyed by netuid.
// - `subnet-identities`: SubnetIdentitiesV3 (state.subnet_identities). Keyed
//   by netuid.
// - `subnet-hyperparams`: SubnetInfoRuntimeApi::get_subnet_hyperparams_v3,
//   each value its variant's raw integer (state.subnet_hyperparams). Keyed by
//   netuid.
// - `chain-params`: chain-wide values (the emission gate, halvings,
//   network-wide registration settings), each its variant's raw integer
//   (state.chain_params). One chunk.
// - `metagraph`: SubnetInfoRuntimeApi::get_all_metagraphs and ValidatorTrust,
//   one subnet per element with its per-UID arrays (state.neuron_registrations,
//   state.axons, state.metagraph_epochs), and each mechanism above 0's
//   Incentive and LastUpdate (state.mechanism_epochs). Keyed by netuid.
// - `stake-shares`: AlphaV2 (state.stake_shares). Keyed by coldkey.
// - `hotkey-alpha`: TotalHotkeyAlpha and TotalHotkeySharesV2 grouped by
//   subnet (state.hotkey_alpha_epochs). Keyed by netuid.
// - `balances`: System.Account (state.balances, state.balance_days). Keyed by
//   account.
// - `child-keys`: ChildKeys and PendingChildKeys (state.child_keys,
//   state.pending_child_keys). One chunk.
// - `takes`: Delegates and ChildkeyTake (state.delegate_takes,
//   state.childkey_takes). One chunk.
// - `storage-values`: every entry of one storage item no other family holds
//   (state.storage_values, migration 0077), a chunk per item or per range of
//   its keys; a pass reads every such item, and once it has landed the items
//   it did not read close. Keyed by (item, storage key).
// - `account-info`: System.Account's nonce, reference counts and flags
//   (state.account_info). Keyed by account.
// - `gamma-deposit-seed`: GammaDeposits at GAMMA_DEPOSIT_SEED_BLOCK, the
//   block that applied spec 498, once (state.gamma_deposit_seed, migration 0116): the
//   starting state each subnet's deposit history sums its events onto.
//   Keyed by (netuid, hotkey); no other block is a seed.
// - `subnet-history`: a walk of every netuid's registrations, owners, token
//   names and identities from complete_from to its block, as validity ranges
//   (state.subnets and state.subnet_identities, migration 0128). Only the
//   range before each netuid's floor, the first block the forward lanes hold
//   for it, is written, and a walk replaces what an earlier one wrote there.
//   Keyed by netuid.
// - `gamma-network-history`: a walk of GammaEnabled and TaoUsdPriceOracle
//   from complete_from to its block, as validity ranges (state.gamma_network,
//   migration 0134). Only the range before the floor, the first block the
//   gamma capture holds, is written, and a walk replaces what an earlier one
//   wrote there. One chain-wide row at a time.
//
// A post marked `historical: true` (hotkey-alpha, balances), or a walk
// family's, is history: it spends a rate limit of its own, gives way to live
// passes and stops at a configured database size (src/state-history.ts).
//
// The route answers a history post with:
//
//   200  the receipt. `applied` is false where the store already held it all.
//   400  the body is malformed or contradicts itself: the answer names the
//        first path and rule that failed, never a value. Never resend it.
//   401  the token is missing or wrong.
//   409  the body disagrees with what the store or the chain core holds.
//        Never resend it unchanged.
//   413  the body is past STATE_SYNC_MAX_BYTES (src/state-sync-route.ts).
//   429  code `state_history_rate_limited`, or `state_history_busy` where a
//        live pass or the other history writes come first. Resend the same
//        body after `retry-after` seconds.
//   503  nothing is known to be written. Resend the same body, backing off.
//   507  code `state_history_storage_full`: stop posting history of every
//        family until the operator raises the size or frees space.
//
// Keys are the chain's 32-byte public keys as 0x-prefixed lowercase hex.
// Amounts that can pass 2^53 travel as decimal text.
import { z } from "zod";

export const STATE_SYNC_FAMILIES = [
  "subnets",
  "subnet-identities",
  "subnet-hyperparams",
  "chain-params",
  "metagraph",
  "stake-shares",
  "hotkey-alpha",
  "balances",
  "genesis-balances",
  "child-keys",
  "takes",
  "subnet-values",
  "chain-values",
  "subnet-accounts",
  "account-subnets",
  "stake-locks",
  "weights",
  "bonds",
  "axon-extras",
  "weight-commits",
  "childkey-thresholds",
  "hotkey-owners",
  "storage-values",
  "account-info",
  "gamma-deposit-seed",
  "subnet-history",
  "gamma-network-history",
] as const;
export type StateSyncFamily = (typeof STATE_SYNC_FAMILIES)[number];

/** The most rows (or UIDs, or hotkeys) one chunk carries per list. */
export const STATE_SYNC_MAX_ROWS = 100_000;
/** The most chunks one pass may declare. */
export const STATE_SYNC_MAX_CHUNKS = 4096;

const key = z.string().regex(/^0x[0-9a-f]{64}$/);
const netuid = z.int().min(0).max(65_535);
const block = z
  .int()
  .min(0)
  .max(2 ** 40);
const u16 = z.int().min(0).max(65_535);
const decimal = (max: bigint, min = 0n) =>
  z
    .string()
    .regex(/^-?(0|[1-9][0-9]{0,38})$/)
    .refine((value) => {
      const n = BigInt(value);
      return n >= min && n <= max;
    }, "out of range");
const U64_MAX = 18_446_744_073_709_551_615n;
const u64 = decimal(U64_MAX);
/** A rao or alpha-rao amount: bounded by supply, so it fits a bigint. */
const amount = decimal(9_223_372_036_854_775_807n);
/** A share count, exact: a SafeFloat's mantissa (a u128) times a power of
 * ten, as a positive decimal. The exponent falls as a pool's shares shrink
 * against its alpha, and one value past the bound refuses the whole pass, so
 * the bound sits far beyond what a pool reaches (101 places near finney
 * block 9,783,000, #14381). The columns are unconstrained `numeric`. */
const shares = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,199})(\.[0-9]{1,1000})?$/)
  .refine((value) => /[1-9]/.test(value), "shares are positive");
/** Chain text the producer decoded as UTF-8, bounded in bytes. Its NULs,
 * which PostgreSQL text cannot hold, are removed rather than refused: the
 * chain lets anyone set a NUL in their own identity, and a refusal would
 * fail the whole pass for every other row. Text that was nothing but NULs
 * is no text (null). */
const text = (bytes: number) =>
  z
    .string()
    .min(1)
    .refine(
      (value) => new TextEncoder().encode(value).byteLength <= bytes,
      "text must be bounded",
    )
    .transform((value) => value.replaceAll("\u0000", "") || null)
    .nullable();
const list = <T extends z.ZodType>(item: T) =>
  z.array(item).max(STATE_SYNC_MAX_ROWS);

/** The first path and rule a body failed, for the producer's log. Never one
 * of its values: a key is named only where it reads as a field's name, and an
 * unknown one not at all. */
export function failedRule(error: z.ZodError): string {
  const { path, code, message } = error.issues[0]!;
  const at = path.map((part) =>
    typeof part === "number" || /^[A-Za-z_]\w{0,63}$/.test(String(part))
      ? String(part)
      : "?",
  );
  const rule = code === "unrecognized_keys" ? "Unrecognized key" : message;
  return `${at.join(".") || "body"}: ${rule}`;
}

/** Where the pass read and which part of it this body is. */
const Read = {
  block_number: block,
  block_hash: z.string().regex(/^0x[0-9a-f]{64}$/),
  /** The block's Timestamp.Now, in milliseconds. */
  block_time: z.int().min(1_577_836_800_000).max(4_102_444_800_000),
  chunk: z
    .strictObject({
      index: z.int().min(0),
      count: z.int().min(1).max(STATE_SYNC_MAX_CHUNKS),
    })
    .refine((chunk) => chunk.index < chunk.count, "index is below count"),
};

/** A chunk's netuid range, both ends inclusive; null is unbounded. */
const NetuidRange = z
  .strictObject({ from: netuid.nullable(), to: netuid.nullable() })
  .refine(
    (range) =>
      range.from === null || range.to === null || range.from <= range.to,
    "from is at most to",
  );
/** A chunk's key range, both ends inclusive and bytewise; null is unbounded. */
const KeyRange = z
  .strictObject({ from: key.nullable(), to: key.nullable() })
  .refine(
    (range) =>
      range.from === null || range.to === null || range.from <= range.to,
    "from is at most to",
  );

export const SubnetsSyncSchema = z.strictObject({
  family: z.literal("subnets"),
  ...Read,
  range: NetuidRange,
  rows: list(
    z.strictObject({
      netuid,
      registered_at_block: block,
      owner_hotkey: key,
      owner_coldkey: key,
      token_name: text(1024),
      token_symbol: text(1024),
    }),
  ),
});

export const SubnetIdentitiesSyncSchema = z.strictObject({
  family: z.literal("subnet-identities"),
  ...Read,
  range: NetuidRange,
  rows: list(
    z.strictObject({
      netuid,
      subnet_name: text(4096),
      github_repo: text(4096),
      subnet_contact: text(4096),
      subnet_url: text(4096),
      discord: text(4096),
      description: text(4096),
      logo_url: text(4096),
      additional: text(4096),
    }),
  ),
});

export const HYPERPARAM_KINDS = [
  "u8",
  "u16",
  "u32",
  "u64",
  "u128",
  "i16",
  "i32",
  "i64",
  "tao",
  "alpha",
  "peru16",
  "u64f64",
  "u96f32",
  "i32f32",
  "i64f64",
  "i96f32",
  "bool",
] as const;
export type HyperparamKind = (typeof HYPERPARAM_KINDS)[number];
/** Each variant's raw integer bounds: bits for the fixed-point ones. */
export const HYPERPARAM_BOUNDS: Readonly<
  Record<HyperparamKind, readonly [bigint, bigint]>
> = Object.freeze({
  u8: [0n, 255n],
  u16: [0n, 65_535n],
  u32: [0n, 4_294_967_295n],
  u64: [0n, U64_MAX],
  u128: [0n, (1n << 128n) - 1n],
  i16: [-32_768n, 32_767n],
  i32: [-2_147_483_648n, 2_147_483_647n],
  i64: [-(1n << 63n), (1n << 63n) - 1n],
  tao: [0n, U64_MAX],
  alpha: [0n, U64_MAX],
  peru16: [0n, 65_535n],
  u64f64: [0n, (1n << 128n) - 1n],
  u96f32: [0n, (1n << 128n) - 1n],
  i32f32: [-(1n << 63n), (1n << 63n) - 1n],
  i64f64: [-(1n << 127n), (1n << 127n) - 1n],
  i96f32: [-(1n << 127n), (1n << 127n) - 1n],
  bool: [0n, 1n],
});

export const SubnetHyperparamsSyncSchema = z.strictObject({
  family: z.literal("subnet-hyperparams"),
  ...Read,
  range: NetuidRange,
  rows: list(
    z
      .strictObject({
        netuid,
        name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
        kind: z.enum(HYPERPARAM_KINDS),
        value: z.string().regex(/^-?(0|[1-9][0-9]{0,38})$/),
      })
      .refine((row) => {
        const [min, max] = HYPERPARAM_BOUNDS[row.kind];
        const value = BigInt(row.value);
        return value >= min && value <= max;
      }, "value is outside its kind"),
  ),
});

export const ChainParamsSyncSchema = z.strictObject({
  family: z.literal("chain-params"),
  ...Read,
  rows: list(
    z
      .strictObject({
        name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
        kind: z.enum(HYPERPARAM_KINDS),
        value: z.string().regex(/^-?(0|[1-9][0-9]{0,38})$/),
      })
      .refine((row) => {
        const [min, max] = HYPERPARAM_BOUNDS[row.kind];
        const value = BigInt(row.value);
        return value >= min && value <= max;
      }, "value is outside its kind"),
  ),
});

/** One served axon, by UID. */
const Axon = z.strictObject({
  uid: u16,
  ip: z.union([z.ipv4(), z.ipv6()]),
  ip_type: z.union([z.literal(4), z.literal(6)]),
  port: u16,
  protocol: z.int().min(0).max(255),
  version: z.int().min(0).max(4_294_967_295),
  block,
});

/** A mechanism above 0 of a subnet: the per-UID state the chain keys by its
 * storage index (netuid + mechid * 4096) rather than by the subnet. */
export const MetagraphMechanismSchema = z.strictObject({
  mechid: z.int().min(1).max(15),
  incentive: list(u16),
  last_update: list(block),
});

export const MetagraphSubnetSchema = z
  .strictObject({
    netuid,
    /** The metagraph's last_step: the block its newest epoch ran at. */
    epoch_block: block,
    /** The registration cost in rao, over the chain's whole u64 range. */
    burn: u64,
    /** SubnetMovingPrice, an I96F32, as an exact decimal. */
    moving_price: z.string().regex(/^-?(0|[1-9][0-9]{0,28})(\.[0-9]{1,32})?$/),
    hotkeys: list(key),
    coldkeys: list(key),
    registered_at_block: list(block),
    active: list(z.boolean()),
    validator_permit: list(z.boolean()),
    consensus: list(u16),
    incentive: list(u16),
    dividends: list(u16),
    validator_trust: list(u16),
    emission: list(amount),
    alpha_stake: list(amount),
    tao_stake: list(amount),
    total_stake: list(amount),
    last_update: list(block),
    axons: list(Axon),
    /** Absent (or empty) for a subnet that runs mechanism 0 alone. */
    mechanisms: list(MetagraphMechanismSchema).optional(),
  })
  .refine((subnet) => {
    const uids = subnet.hotkeys.length;
    return [
      subnet.coldkeys,
      subnet.registered_at_block,
      subnet.active,
      subnet.validator_permit,
      subnet.consensus,
      subnet.incentive,
      subnet.dividends,
      subnet.validator_trust,
      subnet.emission,
      subnet.alpha_stake,
      subnet.tao_stake,
      subnet.total_stake,
      subnet.last_update,
    ].every((values) => values.length === uids);
  }, "every per-UID list holds one element per UID")
  .refine(
    (subnet) => subnet.axons.every((axon) => axon.uid < subnet.hotkeys.length),
    "an axon names a UID the subnet holds",
  )
  .refine((subnet) => {
    const mechids = (subnet.mechanisms ?? []).map((m) => m.mechid);
    return new Set(mechids).size === mechids.length;
  }, "a subnet carries each mechanism once")
  .refine(
    (subnet) => subnet.netuid < 4096 || !subnet.mechanisms?.length,
    "only a subnet below 4096 has a mechanism storage index",
  );

export const MetagraphSyncSchema = z.strictObject({
  family: z.literal("metagraph"),
  ...Read,
  range: NetuidRange,
  subnets: list(MetagraphSubnetSchema),
});

export const StakeSharesSyncSchema = z.strictObject({
  family: z.literal("stake-shares"),
  ...Read,
  range: KeyRange,
  rows: list(z.strictObject({ coldkey: key, hotkey: key, netuid, shares })),
});

export const HotkeyAlphaSyncSchema = z.strictObject({
  family: z.literal("hotkey-alpha"),
  /** One independent group of historical subnet epochs. Never a live pass. */
  historical: z.literal(true).optional(),
  ...Read,
  range: NetuidRange,
  subnets: list(
    z
      .strictObject({
        netuid,
        epoch_block: block,
        hotkeys: list(key),
        total_alpha: list(amount),
        total_shares: list(z.union([shares, z.literal("0")])),
      })
      .refine(
        (subnet) =>
          subnet.total_alpha.length === subnet.hotkeys.length &&
          subnet.total_shares.length === subnet.hotkeys.length,
        "every list holds one element per hotkey",
      ),
  ),
});

// Finney genesis has no Timestamp.Now. At this immutable hash two full
// key walks agreed, and free plus reserved matched Balances.TotalIssuance.
// Each record is AccountId32 followed by the four original little-endian
// u64 fields. The writer checks SHA-256 over all records in AccountId order.
export const GenesisBalancesSyncSchema = z.strictObject({
  family: z.literal("genesis-balances"),
  block_number: z.literal(0),
  block_hash: z.literal(
    "0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03",
  ),
  block_time: z.null(),
  chunk: z.strictObject({ index: z.literal(0), count: z.literal(1) }),
  ledger_sha256: z.literal(
    "29ec80f6a7e03d020300c9be6a28e2984eaa9b49d373385f9223863431aaf63c",
  ),
  records: z.array(z.string().regex(/^[0-9a-f]{128}$/)).length(18_619),
});

export const BalancesSyncSchema = z.strictObject({
  family: z.literal("balances"),
  /** Independent daily changes. Missing accounts never imply deletion. */
  historical: z.literal(true).optional(),
  /** Ordered historical ranges. A seed includes every funded account. */
  close_kind: z.enum(["seed", "changes"]).optional(),
  ...Read,
  range: KeyRange,
  rows: list(
    z.union([
      z.strictObject({
        account: key,
        free: amount,
        reserved: amount,
        frozen: amount,
      }),
      z.strictObject({
        account: key,
        free: amount,
        reserved: amount,
        misc_frozen: u64,
        fee_frozen: u64,
      }),
    ]),
  ),
});

export const ChildKeysSyncSchema = z.strictObject({
  family: z.literal("child-keys"),
  ...Read,
  children: list(
    z.strictObject({ parent: key, netuid, child: key, proportion: u64 }),
  ),
  pending: list(
    z.strictObject({
      parent: key,
      netuid,
      child: key,
      proportion: u64,
      cool_down_block: block,
    }),
  ),
});

export const TakesSyncSchema = z.strictObject({
  family: z.literal("takes"),
  ...Read,
  delegates: list(z.strictObject({ hotkey: key, take: u16 })),
  childkeys: list(z.strictObject({ hotkey: key, netuid, take: u16 })),
});

/** A storage item's name as the dimension spells it: the runtime's own
 * name in snake case. */
const itemName = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
/** Storage values decoded losslessly, by item name. */
const values = z.record(itemName, z.json());
const rawInteger = z.string().regex(/^-?(0|[1-9][0-9]{0,38})$/);

export const SubnetValuesSyncSchema = z.strictObject({
  family: z.literal("subnet-values"),
  ...Read,
  range: NetuidRange,
  subnets: list(z.strictObject({ netuid, epoch_block: block, values })),
});

export const ChainValuesSyncSchema = z.strictObject({
  family: z.literal("chain-values"),
  ...Read,
  values,
});

/** One storage item keyed by subnet and account, for one subnet: each
 * account holding a value and its raw integer. */
const SubnetAccountItem = z
  .strictObject({
    name: itemName,
    kind: z.enum(HYPERPARAM_KINDS),
    accounts: list(key),
    values: list(rawInteger),
  })
  .refine(
    (item) => item.values.length === item.accounts.length,
    "one value per account",
  )
  .refine(
    (item) =>
      item.values.every((value) => {
        const [min, max] = HYPERPARAM_BOUNDS[item.kind];
        return BigInt(value) >= min && BigInt(value) <= max;
      }),
    "a value is outside its kind",
  );
const SubnetAccountsBody = {
  ...Read,
  range: NetuidRange,
  subnets: list(
    z.strictObject({
      netuid,
      epoch_block: block,
      items: list(SubnetAccountItem),
    }),
  ),
};
export const SubnetAccountsSyncSchema = z.strictObject({
  family: z.literal("subnet-accounts"),
  ...SubnetAccountsBody,
});
export const AccountSubnetsSyncSchema = z.strictObject({
  family: z.literal("account-subnets"),
  ...SubnetAccountsBody,
});

const LockState = {
  locked_mass: amount,
  /** FixedU128 bits. */
  conviction: decimal((1n << 128n) - 1n),
  last_update: block,
};
export const StakeLocksSyncSchema = z.strictObject({
  family: z.literal("stake-locks"),
  ...Read,
  locks: list(
    z.strictObject({ coldkey: key, netuid, hotkey: key, ...LockState }),
  ),
  hotkey_locks: list(
    z.strictObject({
      netuid,
      hotkey: key,
      decaying: z.boolean(),
      ...LockState,
    }),
  ),
  decaying: list(
    z.strictObject({ coldkey: key, netuid, decaying: z.boolean() }),
  ),
});

/** u16 lists of equal length. */
const pairs = <T extends z.ZodRawShape>(
  shape: T,
  left: string,
  right: string,
) =>
  z
    .strictObject(shape)
    .refine(
      (row) =>
        (row as Record<string, unknown[]>)[left].length ===
        (row as Record<string, unknown[]>)[right].length,
      "the lists align",
    );
export const WeightsSyncSchema = z.strictObject({
  family: z.literal("weights"),
  ...Read,
  rows: list(
    pairs(
      { netuid_index: u16, uid: u16, targets: list(u16), weights: list(u16) },
      "targets",
      "weights",
    ),
  ),
});

/** One storage index's bonds at an epoch, as aligned (uid, target, bond)
 * lists of at most `max` entries. An index's bonds are one row, so they are
 * never split over chunks. */
export const bondsOfAnIndex = (max: number) =>
  z
    .strictObject({
      netuid_index: u16,
      epoch_block: block,
      uids: z.array(u16).max(max),
      targets: z.array(u16).max(max),
      bonds: z.array(u16).max(max),
    })
    .refine(
      (row) =>
        row.targets.length === row.uids.length &&
        row.bonds.length === row.uids.length,
      "the lists align",
    );
export const BondsSyncSchema = z.strictObject({
  family: z.literal("bonds"),
  ...Read,
  subnets: list(bondsOfAnIndex(STATE_SYNC_MAX_ROWS)),
});

export const AxonExtrasSyncSchema = z.strictObject({
  family: z.literal("axon-extras"),
  ...Read,
  prometheus: list(
    z.strictObject({
      netuid,
      hotkey: key,
      ip: z.union([z.ipv4(), z.ipv6()]),
      ip_type: z.union([z.literal(4), z.literal(6)]),
      port: u16,
      version: z.int().min(0).max(4_294_967_295),
      block,
    }),
  ),
  certificates: list(
    z.strictObject({
      netuid,
      hotkey: key,
      algorithm: z.int().min(0).max(255),
      public_key: z.string().regex(/^0x([0-9a-f]{2}){0,1024}$/),
    }),
  ),
});

export const WeightCommitsSyncSchema = z.strictObject({
  family: z.literal("weight-commits"),
  ...Read,
  hash_commits: list(
    z.strictObject({
      netuid_index: u16,
      hotkey: key,
      commits: z.array(z.json()).max(STATE_SYNC_MAX_ROWS),
    }),
  ),
  epoch_commits: list(
    z.strictObject({
      netuid_index: u16,
      epoch: block,
      item: z.enum(["crv3", "crv3_v2", "timelocked"]),
      commits: z.array(z.json()).max(STATE_SYNC_MAX_ROWS),
    }),
  ),
});

export const ChildkeyThresholdsSyncSchema = z.strictObject({
  family: z.literal("childkey-thresholds"),
  ...Read,
  parents: list(
    z
      .strictObject({
        parent: key,
        pending_check: z.boolean(),
        suspended: z.boolean(),
      })
      .refine((row) => row.pending_check || row.suspended, "a flag is set"),
  ),
});

export const HotkeyOwnersSyncSchema = z.strictObject({
  family: z.literal("hotkey-owners"),
  ...Read,
  range: KeyRange,
  rows: list(z.strictObject({ hotkey: key, coldkey: key })),
});

/** A storage key past its 32-byte pallet and item prefix, as lowercase hex
 * (empty for a plain value): its bytes order an item's keyspace. */
const storageKey = z.string().regex(/^0x(?:[0-9a-f]{2}){0,2048}$/);
const u32 = z.int().min(0).max(4_294_967_295);

export const StorageValuesSyncSchema = z
  .strictObject({
    family: z.literal("storage-values"),
    ...Read,
    pallet: z.string().regex(/^[A-Z][A-Za-z0-9]{0,63}$/),
    item: z.string().regex(/^[A-Z][A-Za-z0-9]{0,95}$/),
    /** Every entry the item held at the block, across the pass's chunks of
     * it. */
    total: z.int().min(0).max(2_147_483_647),
    /** The keys this chunk answers for, [from, to) by their bytes; null is
     * the item's start or end. */
    range: z
      .strictObject({
        from: storageKey.nullable(),
        to: storageKey.nullable(),
      })
      .refine(
        (range) =>
          range.from === null || range.to === null || range.from < range.to,
        "from is below to",
      ),
    entries: list(
      z.strictObject({
        key: storageKey,
        /** The first key part that is a subnet. */
        netuid: netuid.nullable(),
        /** The key parts that are accounts, in key order. */
        accounts: z.array(key).max(8),
        key_parts: z.array(z.json()).max(16),
        value: z.json(),
      }),
    ),
  })
  .refine((body) => body.entries.length <= body.total, "total counts them");

export const AccountInfoSyncSchema = z.strictObject({
  family: z.literal("account-info"),
  ...Read,
  range: KeyRange,
  rows: list(
    z.strictObject({
      account: key,
      nonce: u32,
      consumers: u32,
      providers: u32,
      sufficients: u32,
      /** AccountData's ExtraFlags, a u128. */
      flags: decimal((1n << 128n) - 1n),
    }),
  ),
});

/** The block that applied spec 498: GammaDeposits there is the deposit history's
 * starting state, and every later change is a Gamma event. */
export const GAMMA_DEPOSIT_SEED_BLOCK = 9_638_795;

export const GammaDepositSeedSyncSchema = z
  .strictObject({
    family: z.literal("gamma-deposit-seed"),
    ...Read,
    rows: list(
      z.strictObject({
        netuid,
        hotkey: key,
        coldkey: key,
        balance: decimal(18_446_744_073_709_551_615n),
      }),
    ),
  })
  .refine(
    (body) => body.block_number === GAMMA_DEPOSIT_SEED_BLOCK,
    "the seed is read at the block that applied spec 498",
  );

/** A history row's validity range: from its first block to the first block
 * it no longer held, or null when it still held at the walk's block. */
const Span = {
  netuid,
  valid_from: block,
  valid_to: block.nullable(),
};
const spanOrdered = (row: { valid_from: number; valid_to: number | null }) =>
  row.valid_to === null || row.valid_to > row.valid_from;

export const SubnetHistorySyncSchema = z
  .strictObject({
    family: z.literal("subnet-history"),
    ...Read,
    range: NetuidRange,
    /** The first block the walk read. */
    complete_from: block,
    /** The first block from which the walk's change blocks are the chain's
     * events rather than a bisection of its samples; null when none are. */
    exact_from: block.nullable(),
    subnets: list(
      z
        .strictObject({
          ...Span,
          registered_at_block: block,
          /** Absent before SubnetOwnerHotkey existed. */
          owner_hotkey: key.nullable(),
          owner_coldkey: key,
          token_name: text(1024),
          token_symbol: text(1024),
        })
        .refine(spanOrdered, "valid_to is after valid_from")
        .refine(
          (row) => row.registered_at_block <= row.valid_from,
          "a registration precedes its rows",
        ),
    ),
    identities: list(
      z
        .strictObject({
          ...Span,
          subnet_name: text(4096),
          github_repo: text(4096),
          subnet_contact: text(4096),
          subnet_url: text(4096),
          discord: text(4096),
          description: text(4096),
          logo_url: text(4096),
          additional: text(4096),
        })
        .refine(spanOrdered, "valid_to is after valid_from"),
    ),
    /** Each boundary block's Timestamp.Now, in milliseconds. */
    block_times: list(
      z.strictObject({
        block_number: block,
        block_time: Read.block_time,
      }),
    ),
  })
  .refine(
    (body) => body.complete_from <= body.block_number,
    "the walk starts at or before its block",
  )
  .refine(
    (body) =>
      body.exact_from === null ||
      (body.exact_from >= body.complete_from &&
        body.exact_from <= body.block_number),
    "exact_from lies inside the walk",
  )
  .refine(
    (body) =>
      [...body.subnets, ...body.identities].every(
        (row) =>
          row.valid_from >= body.complete_from &&
          (row.valid_to ?? row.valid_from) <= body.block_number &&
          row.valid_from <= body.block_number,
      ),
    "every row lies inside the walk",
  );

export const GammaNetworkHistorySyncSchema = z
  .strictObject({
    family: z.literal("gamma-network-history"),
    ...Read,
    /** The first block the walk read. */
    complete_from: block,
    /** GammaEnabled and TaoUsdPriceOracle as validity ranges, in order. */
    rows: list(
      z
        .strictObject({
          valid_from: block,
          valid_to: block.nullable(),
          enabled: z.boolean(),
          /** Absent where no oracle account is set. */
          oracle: key.nullable(),
        })
        .refine(spanOrdered, "valid_to is after valid_from"),
    ),
    /** Each boundary block's Timestamp.Now, in milliseconds. */
    block_times: list(
      z.strictObject({
        block_number: block,
        block_time: Read.block_time,
      }),
    ),
  })
  .refine(
    (body) => body.complete_from <= body.block_number,
    "the walk starts at or before its block",
  )
  .refine(
    (body) =>
      body.rows.every(
        (row) =>
          row.valid_from >= body.complete_from &&
          row.valid_from <= body.block_number &&
          (row.valid_to ?? row.valid_from) <= body.block_number,
      ),
    "every row lies inside the walk",
  )
  .refine(
    (body) =>
      body.rows.every((row, index) => {
        const previous = body.rows[index - 1];
        return (
          !previous ||
          (previous.valid_to !== null && previous.valid_to <= row.valid_from)
        );
      }),
    "the rows follow one another without overlapping",
  );

export const StateSyncSchema = z.discriminatedUnion("family", [
  SubnetsSyncSchema,
  SubnetIdentitiesSyncSchema,
  SubnetHyperparamsSyncSchema,
  ChainParamsSyncSchema,
  MetagraphSyncSchema,
  StakeSharesSyncSchema,
  HotkeyAlphaSyncSchema,
  BalancesSyncSchema,
  GenesisBalancesSyncSchema,
  ChildKeysSyncSchema,
  TakesSyncSchema,
  SubnetValuesSyncSchema,
  ChainValuesSyncSchema,
  SubnetAccountsSyncSchema,
  AccountSubnetsSyncSchema,
  StakeLocksSyncSchema,
  WeightsSyncSchema,
  BondsSyncSchema,
  AxonExtrasSyncSchema,
  WeightCommitsSyncSchema,
  ChildkeyThresholdsSyncSchema,
  HotkeyOwnersSyncSchema,
  StorageValuesSyncSchema,
  AccountInfoSyncSchema,
  GammaDepositSeedSyncSchema,
  SubnetHistorySyncSchema,
  GammaNetworkHistorySyncSchema,
]);
export type StateSync = z.infer<typeof StateSyncSchema>;
