// Internal sync contract; no public route or publication pointer.
//
// State from before live capture began, posted to the live families' own
// route, POST /api/v1/internal/state-sync/{family}, with the same token and
// `historical: true` (src/db/state-history.ts writes it). Two families have a
// historical mode of their own in schemas-src/state-sync.ts, hotkey-alpha and
// balances, and two are held from genesis already, subnets and
// subnet-identities (its subnet-history walk). Everything else is here.
//
// RANGE FAMILIES. The walk reads storage at sampled blocks, `interval` blocks
// apart, compares neighbouring samples and posts finished ranges. A row is the
// live family's own row with valid_from, the first sample that showed the
// value, and valid_to, the first that did not or the segment's end:
//
//   segment.from <= valid_from < valid_to <= segment.to <= the family's floor
//
// legacy-stake, stake before subnet pools existed, has no live lane; its floor
// is 4,920,351, the block after the last that kept it.
//
// A field the block's runtime did not keep is omitted, and stored as absent;
// null is for a field the runtime keeps and holds nothing in. Two touching rows
// of one key with equal values are one row.
//
// SEGMENTS. (family, scope, from, to, interval) names one, and no two of a
// family and scope overlap. Its chunks number from 0 with a fixed count and
// arrive in order; one with nothing to say is one chunk of empty lists. Whole
// segments that touch join: equal values under one interval become one row,
// whichever arrives first. Public reads use history from the lowest block whole
// segments reach from the floor without a gap, so the newest segment ends at
// exactly the floor. An unfinished segment is given up with `drop: true`: its
// receipt goes and its rows stay, so the same rows under the same interval can
// be posted again cut otherwise. A whole one cannot be dropped.
//
// EPOCH FAMILIES (metagraph, mechanisms, subnet-values, bonds,
// subnet-accounts). One block a body, with the live family's per-subnet
// objects. A row's key is its subnet (or storage index), its storage item for
// subnet-accounts, and its epoch block; a metagraph object marked `day_pass` is
// keyed by its UTC day instead, for a subnet whose epoch does not advance. The
// metagraph's registrations, axons and mechanisms are families of their own
// here. A segment of an epoch family has one post of its own, once every row in
// it has been sent: `rows` is the number of distinct keys the walk posted with
// from <= block_number < to, counting those answered as already held. It is
// the block the row was read at that places it, never its epoch block, which
// may lie in the segment before. Epoch block 0, a subnet that has run no
// epoch, is no row. A mechanisms row is one (netuid, mechid, epoch block).
//
// REUSED NETUIDS. GET .../state-sync/subnet-registrations answers {through,
// version, registrations: [{netuid, from, to}]}, every registration from
// genesis, root's among them, with the block it was made at and the block it
// ended at, null while it holds. `version` is a digest of the list, so a walk
// can note which list a segment was read with and see a later correction. A row
// keyed by a netuid, or by its storage index, ends at the block the netuid was
// removed at or registered again, whatever the sampling grid, and none runs
// across one. Rows that only touch there are never joined. An epoch from before
// the registration its block falls in is another subnet's, and is refused, as
// is one of a netuid that was no subnet at its block.
//
// BLOCK ROOTS: [block, block hash, state root, extrinsics root], every block of
// the segment in order.
//
// GET on the same path answers the floor, the blocks held whole, and each
// segment with the chunks it has received. `ready` is false while the live lane
// has observed nothing of the family: it has no floor yet, so ask again later.
//
// Answers, beyond the ones every history post can get (schemas-src/state-sync.ts):
//
//   200  the receipt. `applied` is false for a chunk or rows already held.
//   409  the chunk differs from the one held under its index, is not the next
//        one, reaches past the floor, or a row overlaps or contradicts one
//        already held. Nothing of the body was written. Stop the segment.
import { z } from "zod";
import {
  AccountInfoSyncSchema,
  AxonExtrasSyncSchema,
  bondsOfAnIndex,
  ChainParamsSyncSchema,
  ChildKeysSyncSchema,
  ChildkeyThresholdsSyncSchema,
  failedRule,
  HotkeyOwnersSyncSchema,
  MetagraphMechanismSchema,
  MetagraphSubnetSchema,
  STATE_SYNC_MAX_CHUNKS,
  StakeLocksSyncSchema,
  StakeSharesSyncSchema,
  StorageValuesSyncSchema,
  SubnetAccountsSyncSchema,
  SubnetHyperparamsSyncSchema,
  SubnetValuesSyncSchema,
  TakesSyncSchema,
  WeightCommitsSyncSchema,
  WeightsSyncSchema,
} from "./state-sync.ts";
import {
  ColdkeySwapsSnapshotSchema,
  EvmAssociationsSnapshotSchema,
  IdentitiesSnapshotSchema,
  ProxiesSnapshotSchema,
  StorageSnapshotSchema,
} from "./state-snapshot.ts";

/** The most rows a range chunk carries, over all its lists. */
export const STATE_HISTORY_MAX_ROWS = 6_000;
/** The most subnets an epoch body carries: a whole block's. How long its
 * transaction runs follows its size, which the route bounds. */
export const STATE_HISTORY_MAX_SUBNETS = 128;
/** The most bonds one storage index of an epoch body carries. An index's
 * bonds are one row however many there are, and an older epoch can hold more
 * than a live pass meets. The route's byte limit bounds the body. */
export const STATE_HISTORY_MAX_BONDS = 1_000_000;
/** The most blocks a body of block roots carries. */
const STATE_HISTORY_MAX_ROOTS = 5_000;

const key = z.string().regex(/^0x[0-9a-f]{64}$/);
const netuid = z.int().min(0).max(65_535);
const block = z
  .int()
  .min(0)
  .max(2 ** 40);
const time = z.int().min(1_577_836_800_000).max(4_102_444_800_000);
const amount = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n);

const Segment = z
  .strictObject({
    from: block,
    to: block,
    interval: z.int().min(1).max(2_147_483_647),
  })
  .refine((segment) => segment.from < segment.to, "from is below to");
export type StateHistorySegment = z.infer<typeof Segment>;
const Chunk = z
  .strictObject({
    index: z.int().min(0),
    count: z.int().min(1).max(STATE_SYNC_MAX_CHUNKS),
  })
  .refine((chunk) => chunk.index < chunk.count, "index is below count");
/** A storage item, as Pallet.Item. */
export const StateHistoryScope = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9]{0,63}\.[A-Za-z][A-Za-z0-9]{0,95}$/);

const Span = { valid_from: block, valid_to: block };
/** A list of rows that hold for a range of blocks. */
const ranged = (row: z.ZodType) =>
  z.array((row as z.ZodObject).safeExtend(Span)).max(STATE_HISTORY_MAX_ROWS);

const Prometheus = AxonExtrasSyncSchema.shape.prometheus.element;
const Axon = MetagraphSubnetSchema.shape.axons.element;
const Identity = IdentitiesSnapshotSchema.shape.rows.element;

/** Each range family's lists, by the names its live body gives them. */
const STATE_HISTORY_RANGE_LISTS = Object.freeze({
  "stake-shares": { rows: ranged(StakeSharesSyncSchema.shape.rows.element) },
  "subnet-hyperparams": {
    rows: ranged(SubnetHyperparamsSyncSchema.shape.rows.element),
  },
  "chain-params": { rows: ranged(ChainParamsSyncSchema.shape.rows.element) },
  "chain-values": {
    rows: z
      .array(
        z.strictObject({
          ...Span,
          /** valid_from's Timestamp.Now, in milliseconds. */
          block_time: time,
          values: z.record(
            z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
            z.json(),
          ),
        }),
      )
      .max(STATE_HISTORY_MAX_ROWS),
  },
  "neuron-registrations": {
    rows: ranged(
      z.strictObject({
        netuid,
        uid: netuid,
        hotkey: key,
        coldkey: key,
        registered_at_block: block.optional(),
      }),
    ),
  },
  axons: {
    rows: ranged(
      z.strictObject({
        netuid,
        hotkey: key,
        ip: Axon.shape.ip,
        port: Axon.shape.port,
        ip_type: Axon.shape.ip_type.optional(),
        protocol: Axon.shape.protocol.optional(),
        version: Axon.shape.version.optional(),
        served_block: block.optional(),
      }),
    ),
  },
  weights: { rows: ranged(WeightsSyncSchema.shape.rows.element) },
  "hotkey-owners": { rows: ranged(HotkeyOwnersSyncSchema.shape.rows.element) },
  "account-info": {
    rows: ranged(
      AccountInfoSyncSchema.shape.rows.element.partial({
        nonce: true,
        consumers: true,
        providers: true,
        sufficients: true,
        flags: true,
      }),
    ),
  },
  "child-keys": {
    children: ranged(ChildKeysSyncSchema.shape.children.element),
    pending: ranged(ChildKeysSyncSchema.shape.pending.element),
  },
  takes: {
    delegates: ranged(TakesSyncSchema.shape.delegates.element),
    childkeys: ranged(TakesSyncSchema.shape.childkeys.element),
  },
  "stake-locks": {
    locks: ranged(StakeLocksSyncSchema.shape.locks.element),
    hotkey_locks: ranged(StakeLocksSyncSchema.shape.hotkey_locks.element),
    decaying: ranged(StakeLocksSyncSchema.shape.decaying.element),
  },
  "axon-extras": {
    prometheus: ranged(
      Prometheus.partial({ ip_type: true, version: true, block: true }),
    ),
    certificates: ranged(AxonExtrasSyncSchema.shape.certificates.element),
  },
  "weight-commits": {
    hash_commits: ranged(WeightCommitsSyncSchema.shape.hash_commits.element),
    epoch_commits: ranged(WeightCommitsSyncSchema.shape.epoch_commits.element),
  },
  "childkey-thresholds": {
    parents: ranged(ChildkeyThresholdsSyncSchema.shape.parents.element),
  },
  "storage-values": {
    entries: ranged(StorageValuesSyncSchema.shape.entries.element),
  },
  storage: { entries: ranged(StorageSnapshotSchema.shape.entries.element) },
  identities: {
    rows: ranged(
      Identity.partial({
        name: true,
        url: true,
        github_repo: true,
        image: true,
        discord: true,
        description: true,
        additional: true,
      }),
    ),
  },
  proxies: { rows: ranged(ProxiesSnapshotSchema.shape.rows.element) },
  "evm-associations": {
    rows: ranged(EvmAssociationsSnapshotSchema.shape.rows.element),
  },
  "coldkey-swaps": {
    announcements: ranged(
      ColdkeySwapsSnapshotSchema.shape.announcements.element,
    ),
    policy: ranged(ColdkeySwapsSnapshotSchema.shape.policy),
    successors: ranged(ColdkeySwapsSnapshotSchema.shape.successors.element),
  },
  "legacy-stake": {
    rows: ranged(z.strictObject({ coldkey: key, hotkey: key, stake: amount })),
  },
});
export type StateHistoryRangeFamily = keyof typeof STATE_HISTORY_RANGE_LISTS;
/** The range families cut by storage item: their bodies name one. */
export const STATE_HISTORY_SCOPED: ReadonlySet<string> = new Set([
  "storage-values",
  "storage",
]);

/** A per-UID list the block's runtime may not keep. */
const M = MetagraphSubnetSchema.shape;
const MetagraphHistorySubnet = z
  .strictObject({
    netuid,
    epoch_block: block,
    uids: netuid,
    /** An observation of a subnet whose epoch does not advance: one a UTC
     * day, kept beside the epochs. */
    day_pass: z.literal(true).optional(),
    burn: M.burn.optional(),
    moving_price: M.moving_price.optional(),
    active: M.active.optional(),
    validator_permit: M.validator_permit.optional(),
    consensus: M.consensus.optional(),
    incentive: M.incentive.optional(),
    dividends: M.dividends.optional(),
    validator_trust: M.validator_trust.optional(),
    emission: M.emission.optional(),
    alpha_stake: M.alpha_stake.optional(),
    tao_stake: M.tao_stake.optional(),
    total_stake: M.total_stake.optional(),
    last_update: M.last_update.optional(),
  })
  .refine(
    (subnet) =>
      Object.values(subnet).every(
        (value) => !Array.isArray(value) || value.length === subnet.uids,
      ),
    "every per-UID list holds one element per UID",
  );

/** Each epoch family's per-subnet object. */
const STATE_HISTORY_EPOCH_SUBNETS = Object.freeze({
  metagraph: MetagraphHistorySubnet,
  mechanisms: z.strictObject({
    netuid: z.int().min(0).max(4_095),
    epoch_block: block,
    mechanisms: z
      .array(
        MetagraphMechanismSchema.partial({
          incentive: true,
          last_update: true,
        }),
      )
      .max(15),
  }),
  "subnet-values": SubnetValuesSyncSchema.shape.subnets.element,
  bonds: bondsOfAnIndex(STATE_HISTORY_MAX_BONDS),
  "subnet-accounts": SubnetAccountsSyncSchema.shape.subnets.element,
});
export type StateHistoryEpochFamily = keyof typeof STATE_HISTORY_EPOCH_SUBNETS;

export const BLOCK_ROOTS_FAMILY = "block-roots";
export const CONTRACT_STATE_FAMILY = "contract-state";
export const CONTRACT_STATE_MAX_CODES = 64;
export const CONTRACT_STATE_MAX_ROWS = 6_000;

const Head = { historical: z.literal(true) };
const root = z.string().regex(/^0x[0-9a-f]{64}$/);
const address = z.string().regex(/^0x[0-9a-f]{40}$/);
const boundedHex = (bytes: number) =>
  z
    .string()
    .regex(/^0x(?:[0-9a-f]{2})*$/)
    .refine((value) => value.length <= 2 + bytes * 2, `at most ${bytes} bytes`);
const ContractCode = z.strictObject({
  hash: root,
  code: boundedHex(131072),
  block_number: block,
});
const ContractAssignment = z.strictObject({
  account: address,
  code_hash: root.nullable(),
  block_number: block,
});
const ContractStorage = z.strictObject({
  account: address,
  slot: root,
  block_number: block,
  value: boundedHex(32),
});

const isRange = (family: string): family is StateHistoryRangeFamily =>
  Object.hasOwn(STATE_HISTORY_RANGE_LISTS, family);
const isEpoch = (family: string): family is StateHistoryEpochFamily =>
  Object.hasOwn(STATE_HISTORY_EPOCH_SUBNETS, family);

/** Whether the family's history is written by the walk protocol above. */
export const isStateHistoryFamily = (family: string): boolean =>
  isRange(family) ||
  isEpoch(family) ||
  family === BLOCK_ROOTS_FAMILY ||
  family === CONTRACT_STATE_FAMILY;

type HistoryRow = Record<string, unknown> & {
  valid_from: number;
  valid_to: number;
};
interface Declared {
  family: string;
  scope: string;
  segment: StateHistorySegment;
}
export type StateHistoryPost =
  | (Declared & {
      kind: "ranges";
      family: StateHistoryRangeFamily;
      chunk: { index: number; count: number };
      lists: Record<string, HistoryRow[]>;
    })
  | (Declared & {
      kind: "roots";
      chunk: { index: number; count: number };
      rows: [number, string, string, string][];
    })
  | (Declared & {
      kind: "contracts";
      chunk: { index: number; count: number };
      codes: { hash: string; code: string; block_number: number }[];
      assignments: {
        account: string;
        code_hash: string | null;
        block_number: number;
      }[];
      storage: {
        account: string;
        slot: string;
        block_number: number;
        value: string;
      }[];
    })
  | (Declared & {
      kind: "close";
      family: StateHistoryEpochFamily;
      rows: number;
    })
  | (Declared & { kind: "drop" })
  | {
      kind: "epochs";
      family: StateHistoryEpochFamily;
      block_number: number;
      block_hash: string;
      block_time: number;
      subnets: ({ epoch_block: number } & Record<string, unknown>)[];
    };

/** The body's schema, by its family and what it asks for. */
function schemaOf(
  family: string,
  body: Record<string, unknown>,
): z.ZodType | null {
  const declared = {
    ...Head,
    family: z.literal(family),
    ...(STATE_HISTORY_SCOPED.has(family) ? { scope: StateHistoryScope } : {}),
  };
  if (body.drop === true)
    return z.strictObject({
      ...declared,
      segment: Segment,
      drop: z.literal(true),
    });
  if (isRange(family))
    return z.strictObject({
      ...declared,
      segment: Segment,
      chunk: Chunk,
      ...STATE_HISTORY_RANGE_LISTS[family],
    });
  if (family === BLOCK_ROOTS_FAMILY)
    return z.strictObject({
      ...declared,
      segment: Segment.refine(
        (segment) => segment.interval === 1,
        "roots are read at every block",
      ),
      chunk: Chunk,
      rows: z
        .array(z.tuple([block, root, root, root]))
        .min(1)
        .max(STATE_HISTORY_MAX_ROOTS),
    });
  if (family === CONTRACT_STATE_FAMILY)
    return z.strictObject({
      ...declared,
      segment: Segment.refine(
        (segment) => segment.interval === 1,
        "contract state is read at every block",
      ),
      chunk: Chunk,
      codes: z.array(ContractCode).max(CONTRACT_STATE_MAX_CODES),
      assignments: z.array(ContractAssignment).max(CONTRACT_STATE_MAX_ROWS),
      storage: z.array(ContractStorage).max(CONTRACT_STATE_MAX_ROWS),
    });
  if (!isEpoch(family)) return null;
  if ("segment" in body)
    return z.strictObject({
      ...declared,
      segment: Segment,
      rows: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
    });
  return z.strictObject({
    ...declared,
    block_number: block,
    block_hash: root,
    block_time: time,
    subnets: z
      .array(
        STATE_HISTORY_EPOCH_SUBNETS[family] as z.ZodType<{
          epoch_block: number;
        }>,
      )
      .min(1)
      .max(STATE_HISTORY_MAX_SUBNETS),
  });
}

/** One history body as the writer takes it, or the first path and rule it
 * failed. Null when the walk does not write the family. */
export function parseStateHistory(
  family: string,
  body: unknown,
): { post: StateHistoryPost } | { failed: string } | null {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return { failed: "body: expected an object" };
  const parsed = schemaOf(family, body as Record<string, unknown>)?.safeParse(
    body,
  );
  if (!parsed) return null;
  if (!parsed.success) return { failed: failedRule(parsed.error) };
  const read = parsed.data as Record<string, unknown>;
  const scope = (read.scope ?? "") as string;
  const segment = read.segment as StateHistorySegment;
  if ("drop" in read) return { post: { kind: "drop", family, scope, segment } };
  if (family === CONTRACT_STATE_FAMILY) {
    const codes = read.codes as {
      hash: string;
      code: string;
      block_number: number;
    }[];
    const assignments = read.assignments as {
      account: string;
      code_hash: string | null;
      block_number: number;
    }[];
    const storage = read.storage as {
      account: string;
      slot: string;
      block_number: number;
      value: string;
    }[];
    const within = (row: { block_number: number }) =>
      row.block_number >= segment.from && row.block_number < segment.to;
    for (const [name, rows] of [
      ["codes", codes],
      ["assignments", assignments],
      ["storage", storage],
    ] as const) {
      const at = rows.findIndex((row) => !within(row));
      if (at >= 0)
        return {
          failed: `${name}.${at}: a row's block is inside its segment`,
        };
    }
    const held = new Map<string, string>();
    for (const [at, code] of codes.entries()) {
      if (held.has(code.hash) && held.get(code.hash) !== code.code)
        return { failed: `codes.${at}: one hash names other code` };
      held.set(code.hash, code.code);
    }
    const chunk = read.chunk as { index: number; count: number };
    return {
      post: {
        kind: "contracts",
        family,
        scope,
        segment,
        chunk,
        codes,
        assignments,
        storage,
      },
    };
  }
  if (isRange(family)) {
    const lists = Object.fromEntries(
      Object.keys(STATE_HISTORY_RANGE_LISTS[family]).map((name) => [
        name,
        read[name] as HistoryRow[],
      ]),
    );
    if (Object.values(lists).flat().length > STATE_HISTORY_MAX_ROWS)
      return {
        failed: `body: the lists hold at most ${STATE_HISTORY_MAX_ROWS} rows together`,
      };
    for (const [name, rows] of Object.entries(lists)) {
      const at = rows.findIndex(
        (row) =>
          row.valid_from < segment.from ||
          row.valid_from >= row.valid_to ||
          row.valid_to > segment.to,
      );
      if (at >= 0)
        return { failed: `${name}.${at}: a row's range is inside its segment` };
    }
    const chunk = read.chunk as { index: number; count: number };
    return { post: { kind: "ranges", family, scope, segment, chunk, lists } };
  }
  const kind = !isEpoch(family)
    ? "roots"
    : "segment" in read
      ? "close"
      : "epochs";
  return { post: { ...read, kind, scope } as StateHistoryPost };
}
