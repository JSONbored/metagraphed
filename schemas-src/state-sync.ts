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
//   state.axons, state.metagraph_epochs). Keyed by netuid.
// - `stake-shares`: AlphaV2 (state.stake_shares). Keyed by coldkey.
// - `hotkey-alpha`: TotalHotkeyAlpha and TotalHotkeySharesV2 grouped by
//   subnet (state.hotkey_alpha_epochs). Keyed by netuid.
// - `balances`: System.Account (state.balances, state.balance_days). Keyed by
//   account.
// - `child-keys`: ChildKeys and PendingChildKeys (state.child_keys,
//   state.pending_child_keys). One chunk.
// - `takes`: Delegates and ChildkeyTake (state.delegate_takes,
//   state.childkey_takes). One chunk.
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
  "child-keys",
  "takes",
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
 * ten, as a positive decimal. */
const shares = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,59})(\.[0-9]{1,100})?$/)
  .refine((value) => /[1-9]/.test(value), "shares are positive");
/** Chain text the producer decoded as UTF-8: no NUL, which PostgreSQL text
 * cannot hold, and bounded in bytes. */
const text = (bytes: number) =>
  z
    .string()
    .min(1)
    .refine(
      (value) =>
        !value.includes("\u0000") &&
        new TextEncoder().encode(value).byteLength <= bytes,
      "text must be NUL-free and bounded",
    )
    .nullable();
const list = <T extends z.ZodType>(item: T) =>
  z.array(item).max(STATE_SYNC_MAX_ROWS);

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
  "u16",
  "u32",
  "u64",
  "u128",
  "tao",
  "u64f64",
  "i32f32",
  "bool",
] as const;
export type HyperparamKind = (typeof HYPERPARAM_KINDS)[number];
/** Each variant's raw integer bounds: bits for the fixed-point ones. */
export const HYPERPARAM_BOUNDS: Readonly<
  Record<HyperparamKind, readonly [bigint, bigint]>
> = Object.freeze({
  u16: [0n, 65_535n],
  u32: [0n, 4_294_967_295n],
  u64: [0n, U64_MAX],
  u128: [0n, (1n << 128n) - 1n],
  tao: [0n, U64_MAX],
  u64f64: [0n, (1n << 128n) - 1n],
  i32f32: [-(1n << 63n), (1n << 63n) - 1n],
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

export const MetagraphSubnetSchema = z
  .strictObject({
    netuid,
    /** The metagraph's last_step: the block its newest epoch ran at. */
    epoch_block: block,
    /** The registration cost, in rao. */
    burn: amount,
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

export const BalancesSyncSchema = z.strictObject({
  family: z.literal("balances"),
  ...Read,
  range: KeyRange,
  rows: list(
    z.strictObject({
      account: key,
      free: amount,
      reserved: amount,
      frozen: amount,
    }),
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

export const StateSyncSchema = z.discriminatedUnion("family", [
  SubnetsSyncSchema,
  SubnetIdentitiesSyncSchema,
  SubnetHyperparamsSyncSchema,
  ChainParamsSyncSchema,
  MetagraphSyncSchema,
  StakeSharesSyncSchema,
  HotkeyAlphaSyncSchema,
  BalancesSyncSchema,
  ChildKeysSyncSchema,
  TakesSyncSchema,
]);
export type StateSync = z.infer<typeof StateSyncSchema>;
