// Internal sync contract; no public route or publication pointer.
//
// One state snapshot is a producer's complete read of one family of chain
// storage at one finalized block, replacing what the family held before. Each
// family's rows match the app table its routes already read:
//
// - `proxies`: Proxy.Proxies, delegator -> (Vec<ProxyDefinition{delegate,
//   proxy_type, delay}>, deposit), one row per definition (app.proxies,
//   migration 0055).
// - `alpha-dividends`: SubtensorModule.AlphaDividendsPerSubnet and
//   RootAlphaDividendsPerSubnet, (netuid, hotkey) -> AlphaBalance, joined on
//   their key (app.subnet_alpha_dividends, migration 0045).
// - `coldkey-swaps`: the announce-then-execute plane (ColdkeySwapAnnouncements,
//   DestinationReservations, Disputes, V2PolicySnapshots), the two chain-wide
//   delays, and the key successor lineage (Hotkey/ColdkeySuccessor and Root)
//   (app.coldkey_swap_announcements, app.coldkey_swap_policy,
//   app.key_successors, migration 0053).
// - `swap`: Swap.BalancerTaoReservoir, BalancerAlphaReservoir and FeeRate,
//   per subnet (app.swap_balancer, migration 0049), a capture series.
// - `alpha-assets`: AlphaAssets.TotalAlphaIssuance, AlphaBurned and
//   AlphaRecycled, per subnet (app.alpha_assets, migration 0049), a capture
//   series.
//
// Item names and value shapes verified against live Finney spec 497 metadata.
import { z } from "zod";
import { SS58_PATTERN } from "./query-params.ts";

export const STATE_SNAPSHOT_FAMILIES = [
  "proxies",
  "alpha-dividends",
  "coldkey-swaps",
  "swap",
  "alpha-assets",
] as const;
export type StateSnapshotFamily = (typeof STATE_SNAPSHOT_FAMILIES)[number];

/** The most rows one snapshot carries per table; a larger read is refused. */
export const STATE_SNAPSHOT_MAX_ROWS = 200_000;

const account = z.string().regex(SS58_PATTERN);
const u64 = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .refine((value) => BigInt(value) <= 18_446_744_073_709_551_615n, "u64");
const u32 = z.int().min(0).max(4_294_967_295);
const netuid = z.int().min(0).max(65_535);
/** A family whose chain map is never empty refuses an empty read, which
 * would otherwise replace its whole table with a failed decode's nothing. */
const rows = <T extends z.ZodType>(row: T, min = 0) =>
  z.array(row).min(min).max(STATE_SNAPSHOT_MAX_ROWS);

/** Where the read was taken: a finalized block and its time. */
const Read = {
  block_number: z.int().min(0),
  block_hash: z.string().regex(/^0x[0-9a-f]{64}$/),
  captured_at: z.int().min(1_000_000_000_000),
};

export const ProxiesSnapshotSchema = z.strictObject({
  family: z.literal("proxies"),
  ...Read,
  rows: rows(
    z.strictObject({
      delegator: account,
      delegate: account,
      proxy_type: z.string().min(1).max(64),
      delay: u32,
      deposit: u64.nullable(),
    }),
    1,
  ),
});

export const AlphaDividendsSnapshotSchema = z.strictObject({
  family: z.literal("alpha-dividends"),
  ...Read,
  rows: rows(
    z.strictObject({
      netuid,
      hotkey: account,
      alpha_divs: u64.nullable(),
      root_alpha_divs: u64.nullable(),
    }),
    1,
  ),
});

export const ColdkeySwapsSnapshotSchema = z.strictObject({
  family: z.literal("coldkey-swaps"),
  ...Read,
  policy: z.strictObject({
    announcement_delay: u32.nullable(),
    reannouncement_delay: u32.nullable(),
  }),
  announcements: rows(
    z.strictObject({
      coldkey: account,
      new_coldkey: account.nullable(),
      announcement_hash: z
        .string()
        .regex(/^0x[0-9a-f]{64}$/)
        .nullable(),
      execute_at: u32.nullable(),
      disputed: z.boolean(),
      disputed_at: u32.nullable(),
      policy_snapshot: z.boolean().nullable(),
    }),
  ),
  successors: rows(
    z
      .strictObject({
        key: account,
        kind: z.enum(["coldkey", "hotkey"]),
        netuid: netuid.nullable(),
        successor: account.nullable(),
        root: account.nullable(),
      })
      .refine(
        (row) => (row.kind === "coldkey") === (row.netuid === null),
        "netuid is null exactly for the coldkey plane",
      )
      .refine(
        (row) => row.successor !== null || row.root !== null,
        "a lineage row names a successor or a root",
      ),
  ),
});

export const SwapSnapshotSchema = z.strictObject({
  family: z.literal("swap"),
  ...Read,
  rows: rows(
    z.strictObject({
      netuid,
      tao_reservoir: u64.nullable(),
      alpha_reservoir: u64.nullable(),
      fee_rate: z.int().min(0).max(65_535).nullable(),
    }),
    1,
  ),
});

export const AlphaAssetsSnapshotSchema = z.strictObject({
  family: z.literal("alpha-assets"),
  ...Read,
  rows: rows(
    z.strictObject({
      netuid,
      total_issuance: u64.nullable(),
      burned: u64.nullable(),
      recycled: u64.nullable(),
    }),
    1,
  ),
});

export const StateSnapshotSchema = z.discriminatedUnion("family", [
  ProxiesSnapshotSchema,
  AlphaDividendsSnapshotSchema,
  ColdkeySwapsSnapshotSchema,
  SwapSnapshotSchema,
  AlphaAssetsSnapshotSchema,
]);
export type StateSnapshot = z.infer<typeof StateSnapshotSchema>;
