// GET /api/v1/subnets/{netuid}/gamma and its /history (#13164; #13161, epic
// #13142). One subnet's Gamma state, served live from app.subnet_gamma
// (migration 0047) through the native store seam. The table's writers -- the
// engine's SubnetGammaEnabled / SubnetGammaPrice / SubnetGammaEmission /
// PendingGammaEmission / UnconvertedGammaEmission /
// SubnetGammaEmissionWhitelisted decode -- land separately, so until a store
// is bound and filled these routes serve the schema-stable decline below,
// never a fabricated Gamma-off subnet.
import { z } from "zod";

export const SubnetGammaStateSchema = z
  .object({
    enabled: z
      .boolean()
      .nullable()
      .describe(
        "Whether Gamma is enabled on this subnet (SubtensorModule.SubnetGammaEnabled). Null when the capture did not carry the flag -- never coalesced to false, which would claim a measured off-switch.",
      ),
    price: z
      .string()
      .nullable()
      .describe(
        "The subnet's Gamma price (SubtensorModule.SubnetGammaPrice) -- the chain's raw price encoding as a canonical decimal string, served verbatim because the engine's decode owns the scaling. Null when not captured.",
      ),
    emission: z
      .string()
      .nullable()
      .describe(
        "Always null on the current runtime. SubtensorModule.SubnetGammaEmission is no longer one u64 counter but a list of (target subnet, share) pairs, which this u64 decimal-string field cannot hold, so the Gamma capture writes NULL here on every app.subnet_gamma row rather than serve a different quantity under this name. The shares are served as gamma_shares on GET /api/v1/subnets/{netuid}/emission-split. Never fabricated as 0.",
      ),
    pending_emission: z
      .string()
      .nullable()
      .describe(
        "Gamma emission accrued but not yet minted (SubtensorModule.PendingGammaEmission) -- u64 atomic units as a decimal string. Null when not captured.",
      ),
    unconverted_emission: z
      .string()
      .nullable()
      .describe(
        "Gamma emission minted but not yet converted (SubtensorModule.UnconvertedGammaEmission) -- u64 atomic units as a decimal string. Null when not captured.",
      ),
    whitelisted: z
      .boolean()
      .nullable()
      .describe(
        "Whether the subnet is whitelisted for Gamma emission (SubtensorModule.SubnetGammaEmissionWhitelisted). Null when the capture did not carry the flag.",
      ),
    captured_at: z.string().nullable(),
  })
  .strict()
  .describe(
    "One captured Gamma state of a subnet: the enablement flags, the raw price, and the emission counters with their capture stamp.",
  );

export const SubnetGammaArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    /**
     * NULL IS THE DECLINE. An absent state is never a measured "Gamma off" --
     * it is what an unbound or unfilled store looks like (the engine
     * dependency #13164 defers), and publishing a zeroed state would be the
     * confident-zero failure the sibling subnet surfaces' own comments are
     * about.
     */
    gamma: SubnetGammaStateSchema.nullable().describe(
      "The subnet's newest captured Gamma state. NULL when the store holds no capture for this subnet (store unbound, or the Gamma capture has not run): an absent state is never served as a zeroed one.",
    ),
    captured_at: z.string().nullable(),
  })
  .strict()
  .describe(
    "One subnet's current Gamma state (#13164). Null `gamma` until a Gamma capture is observed. Mirrors GET /api/v1/subnets/{netuid}/gamma.",
  );

export const SubnetGammaBalanceDaySchema = z
  .object({
    day: z.string().describe("The UTC day (YYYY-MM-DD)."),
    total: z
      .string()
      .describe(
        "The subnet's gamma held at no hotkey (SubtensorModule.GammaBalances) after the day's last movement -- u64 atomic units as an exact decimal string.",
      ),
    holders: z
      .int()
      .min(0)
      .describe("How many coldkeys held a nonzero balance then."),
    last_block: z
      .int()
      .min(0)
      .describe("The block of the day's last movement."),
  })
  .strict()
  .describe("One UTC day on which the subnet's coldkey gamma balances moved.");

export const SubnetGammaBalanceHistorySchema = z
  .object({
    through_block: z
      .int()
      .min(0)
      .describe(
        "The block the chain's events are derived whole through: the series holds every movement up to it.",
      ),
    days: z
      .array(SubnetGammaBalanceDaySchema)
      .describe(
        "Each day a balance moved, oldest first; a day absent held the previous day's values. Empty when none has moved since spec 498 (block 9,638,795), when the map began.",
      ),
  })
  .strict()
  .describe(
    "The subnet's coldkey gamma balances per day, summed from the three events that move them (GammaDeposited, GammaWithdrawn, GammaTransferred).",
  );

export const SubnetGammaDepositDaySchema = z
  .object({
    day: z.string().describe("The UTC day (YYYY-MM-DD)."),
    total: z
      .string()
      .describe(
        "The subnet's gamma held in deposits (SubtensorModule.GammaDeposits) after the day's last movement -- u64 atomic units as an exact decimal string.",
      ),
    depositors: z
      .int()
      .min(0)
      .describe("How many coldkeys owned a nonzero deposit then."),
    last_block: z
      .int()
      .min(0)
      .describe(
        "The block of the day's last movement; on the first day, the seed block when nothing moved after it.",
      ),
  })
  .strict()
  .describe(
    "One UTC day of the subnet's gamma deposits: the seed's day, and each day a deposit moved.",
  );

export const SubnetGammaDepositHistorySchema = z
  .object({
    seed_block: z
      .int()
      .min(0)
      .describe(
        "The block GammaDeposits was read at to start the series: spec 498's first block, 9,638,795.",
      ),
    through_block: z
      .int()
      .min(0)
      .describe(
        "The block the chain's events are derived whole through: the series holds every movement up to it.",
      ),
    days: z
      .array(SubnetGammaDepositDaySchema)
      .describe(
        "The seed's day, then each day a deposit moved, oldest first; a day absent held the previous day's values.",
      ),
  })
  .strict()
  .describe(
    "The subnet's gamma deposits per day: GammaDeposits at the seed block plus every Gamma event that moved a deposit after it (GammaMinted, GammaEmissionMinted, GammaSpent, GammaMoved, GammaDeposited, GammaWithdrawn, GammaTransferred, GammaDepositClosed).",
  );

export const SubnetGammaHistoryArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    /**
     * NULL IS THE DECLINE, and 0 is deliberately not expressible. An empty
     * series is never a measured "no history" -- it is what an unbound or
     * unfilled store looks like (the engine dependency #13164 defers).
     */
    point_count: z
      .int()
      .min(1)
      .nullable()
      .describe(
        "How many captures this answer carries -- `points.length`. NULL when the series holds no rows for this subnet (store unbound, or the Gamma capture has not run): a zero count is never a measurement and is not published.",
      ),
    captured_at: z.string().nullable(),
    points: z
      .array(SubnetGammaStateSchema)
      .describe("The subnet's captured Gamma states, newest first."),
    deposits: SubnetGammaDepositHistorySchema.nullable().describe(
      "The subnet's gamma deposits per day. NULL until the deposit seed has landed and the chain's events are derived whole after it, and when a subnet's movements exceed 65,536 or do not sum onto the seed: a partial sum is never served as a total.",
    ),
    balances: SubnetGammaBalanceHistorySchema.nullable().describe(
      "The subnet's coldkey gamma balances per day. NULL until the chain's events are derived whole since block 9,638,795, and when a subnet's movements exceed 65,536: a partial sum is never served as a balance.",
    ),
  })
  .strict()
  .describe(
    "One subnet's Gamma capture series (#13164). Empty with a null point_count until a Gamma capture is observed. Mirrors GET /api/v1/subnets/{netuid}/gamma/history.",
  );
