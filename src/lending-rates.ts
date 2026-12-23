// What a Lending position costs, live: one subnet's short and long rates, and
// one account's open positions with the rate each accrues at. Shared by REST,
// GraphQL and MCP. Every rate is the runtime's own integer, asked of its
// LendingRuntimeApi at the finalized head:
//
//   market_v2(netuid: u16) -> Option<MarketView>
//   params() -> ParamsView                long_params() -> LongParamsView
//   positions_of(account) -> Vec<PositionView>
//   longs_of(account), buy_longs_of(account) -> Vec<LongPositionView>
//
// The shapes and the rate formulas are the same in the tagged sources of
// runtimes 508, 509, 600, 601 and 602 (pallets/lending views.rs, math.rs,
// positions.rs). A shape that moves does not decode, and the answer declines.
//
// The runtime gives the short rate and not what made it, so the open interest
// is read beside it and served only when it reproduces that rate to the basis
// point. A runtime that counts something else then shows its rate alone.
import type { z } from "zod";
import type {
  AccountLendingRatesArtifactSchema,
  SubnetLendingArtifactSchema,
} from "../schemas-src/routes/lending.ts";
import { decode, type Scale } from "./chain-storage-read.ts";
import {
  accountHex,
  cachedAnswer,
  callAt,
  le,
  readDecoded,
  runtimeApiUrl,
  type RuntimeApiEnv,
  type RuntimeCall,
} from "./runtime-api-reads.ts";
import { bytesToHex, storageMapPrefix } from "./twox-storage-key.ts";

export type SubnetLendingResult = z.infer<typeof SubnetLendingArtifactSchema>;
export type AccountLendingRatesResult = z.infer<
  typeof AccountLendingRatesArtifactSchema
>;
type ShortRow = NonNullable<AccountLendingRatesResult["shorts"]>[number];
type LongRow = NonNullable<AccountLendingRatesResult["longs"]>[number];

const BPS = 10_000n;
/** MaxPositionsPerHolder: the most positions one account can hold. */
const MAX_POSITIONS = 256;
/** The most subnets one answer asks the rate of: each is a runtime call, and
 * no account needs near this many. Past it a position keeps its own rate. */
export const MAX_RATED_SUBNETS = 32;

const u32 = (s: Scale) => Number(s.uint(4));
const u64 = (s: Scale) => s.uint(8).toString();

/**
 * The runtime's `utilisation_scaled_rate_bps`: the base rate raised toward the
 * cap in proportion to the open interest over the pool share shorts may use,
 * rounded down, and never above the cap. With no share to use, any open
 * interest pays the cap.
 */
export function utilizationRateBps(
  base: bigint,
  cap: bigint,
  openInterest: bigint,
  poolTao: bigint,
  shareBps: bigint,
): bigint {
  if (base >= cap) return cap;
  const limit = shareBps * poolTao;
  if (limit === 0n) return openInterest === 0n ? base : cap;
  const rate = base + ((cap - base) * openInterest * BPS) / limit;
  return rate < cap ? rate : cap;
}

/** MarketView, whole. */
function market(hex: string) {
  return decode(hex, (s) =>
    s.option(() => {
      const pool_tao = s.uint(8);
      const pool_alpha_rao = u64(s);
      s.uint(16); // spot_price
      s.uint(8); // synthetic_outstanding
      s.uint(8); // residual_alpha
      s.uint(8); // short_proceeds_total
      const short_room_rao = u64(s);
      const short_yield_bps = u32(s);
      const short_rate_bps = u32(s);
      const lifted_tao_rao = u64(s);
      const long_room_rao = u64(s);
      const long_yield_bps = u32(s);
      const long_rate_bps = u32(s);
      s.bool(); // in_emission_set
      return {
        pool_tao,
        pool_alpha_rao,
        short_room_rao,
        short_yield_bps,
        short_rate_bps,
        lifted_tao_rao,
        long_room_rao,
        long_yield_bps,
        long_rate_bps,
        dissolving: s.bool(),
      };
    }),
  );
}

/** ParamsView: the short switch, ShortParams and LendingParams. */
function shortTerms(hex: string) {
  return decode(hex, (s) => {
    const enabled = s.bool();
    s.uint(4); // cover_bps
    const share_bps = s.uint(4);
    s.uint(4); // max_short_duration_blocks
    s.uint(8); // min_notional
    s.uint(4); // apr_bps, which no short has paid since runtime 508
    s.uint(4); // yield_margin_bps
    const cap_bps = s.uint(4);
    s.uint(4); // charge_interval_blocks
    return { enabled, share_bps, cap_bps };
  });
}

/** LongParamsView: both long switches and LongParams. */
function longTerms(hex: string) {
  return decode(hex, (s) => {
    const enabled = s.bool();
    const buy_longs_enabled = s.bool();
    s.uint(4); // dump_cover_bps
    s.uint(4); // max_long_share_bps
    s.uint(4); // max_long_duration_blocks
    return {
      enabled,
      buy_longs_enabled,
      apr_floor_bps: u32(s),
      rate_cap_bps: u32(s),
    };
  });
}

/** A stored u64. An absent one is the map's default, zero. */
const stored = (hex: string) =>
  hex === "0x00" ? 0n : decode(hex, (s) => s.uint(8));

/** The pool's TAO at the start of `block`, or null when the record is absent
 * or of an earlier block, which the runtime does not read either. */
function blockStartTao(hex: string, block: number): bigint | null {
  if (hex === "0x00") return null;
  return decode(hex, (s) => {
    const at = u32(s);
    const tao = s.uint(8);
    s.uint(8); // alpha
    s.uint(16); // spot
    return at === block ? tao : null;
  });
}

/** One subnet's Lending market at the finalized head. */
export async function loadSubnetLending(
  env: RuntimeApiEnv | undefined,
  netuid: number,
  fetchImpl?: typeof fetch,
): Promise<SubnetLendingResult> {
  const id = le(BigInt(netuid), 2);
  const book = (item: string): RuntimeCall => ({
    method: item,
    args: bytesToHex(storageMapPrefix("Lending", item)) + id,
    storage: true,
  });
  return cachedAnswer(env, `runtime-api:subnet-lending:${netuid}`, async () => {
    const { read, value } = await readDecoded(
      env,
      [
        { method: "LendingRuntimeApi_market_v2", args: `0x${id}` },
        { method: "LendingRuntimeApi_params", args: "0x" },
        { method: "LendingRuntimeApi_long_params", args: "0x" },
        book("ShortCapPrincipalTotal"),
        book("ShortLiftTotal"),
        book("ShortClosedCountedThisBlock"),
        book("BlockStartPools"),
      ],
      (answers, block): SubnetLendingResult["market"] => {
        const view = market(answers[0]);
        const short = shortTerms(answers[1]);
        const long = longTerms(answers[2]);
        if (view === null) return null;
        const openInterest =
          stored(answers[3]) + stored(answers[4]) + stored(answers[5]);
        const start = blockStartTao(answers[6], block);
        const pool =
          start !== null && start < view.pool_tao ? start : view.pool_tao;
        const cap = Number(short.cap_bps);
        const base = Math.min(view.short_yield_bps, cap);
        const explained =
          utilizationRateBps(
            BigInt(base),
            short.cap_bps,
            openInterest,
            pool,
            short.share_bps,
          ) === BigInt(view.short_rate_bps);
        return {
          dissolving: view.dissolving,
          pool_tao_rao: view.pool_tao.toString(),
          pool_alpha_rao: view.pool_alpha_rao,
          shorts: {
            enabled: short.enabled,
            staker_yield_bps: view.short_yield_bps,
            base_rate_bps: base,
            rate_bps: view.short_rate_bps,
            rate_cap_bps: cap,
            open_interest_rao: explained ? openInterest.toString() : null,
            open_interest_limit_rao: explained
              ? ((short.share_bps * pool) / BPS).toString()
              : null,
            room_rao: view.short_room_rao,
          },
          longs: {
            ...long,
            staker_yield_bps: view.long_yield_bps,
            rate_bps: view.long_rate_bps,
            lifted_tao_rao: view.lifted_tao_rao,
            room_rao: view.long_room_rao,
          },
        };
      },
      fetchImpl,
    );
    return { schema_version: 1, netuid, ...read, market: value };
  });
}

type Unrated<T> = Omit<T, "subnet_rate_bps">;

/** Vec<PositionView>: each open short as stored, then what the runtime derives
 * from it. */
function shortPositions(hex: string): Unrated<ShortRow>[] {
  return decode(hex, (s) =>
    Array.from({ length: s.length(MAX_POSITIONS) }, () => {
      const netuid = Number(s.uint(2));
      const owed_alpha_rao = u64(s);
      const proceeds_tao_rao = u64(s);
      const collateral_tao_rao = u64(s);
      const opened_at_block = u32(s);
      s.fixed(3 * 32 + 16); // the accrual's sums and carried fraction
      const interest_due_tao_rao = u64(s);
      const charge_by_block = u32(s);
      const funding: ShortRow["funding"] = s.variant(2) === 0 ? "lift" : "mint";
      const lifted_tao_rao = u64(s);
      const interest_base_tao_rao = s.option(() => u64(s));
      s.fixed(32); // the custody account
      return {
        netuid,
        opened_at_block,
        charge_by_block,
        funding,
        owed_alpha_rao,
        proceeds_tao_rao,
        collateral_tao_rao,
        lifted_tao_rao,
        interest_base_tao_rao,
        interest_due_tao_rao,
        debt_value_tao_rao: u64(s),
        rate_bps: u32(s),
        ends_from_block: u32(s),
        ends_by_block: u32(s),
      };
    }),
  );
}

/** Vec<LongPositionView>: longs and buy longs share the shape. */
function longPositions(hex: string): Unrated<LongRow>[] {
  return decode(hex, (s) =>
    Array.from({ length: s.length(MAX_POSITIONS) }, () => {
      const netuid = Number(s.uint(2));
      const lifted_tao_rao = u64(s);
      const lifted_alpha_rao = u64(s);
      const collateral_alpha_rao = u64(s);
      const hotkey = s.account();
      const opened_at_block = u32(s);
      s.fixed(3 * 16); // the accrual's sums and carried fraction
      return {
        netuid,
        opened_at_block,
        charge_by_block: u32(s),
        hotkey,
        collateral_alpha_rao,
        lifted_tao_rao,
        lifted_alpha_rao,
        sale_value_tao_rao: u64(s),
        rate_bps: u32(s),
        ends_from_block: u32(s),
        ends_by_block: u32(s),
      };
    }),
  );
}

/** Each subnet's short and long rate at `hash`; empty when they could not be
 * read, which leaves the positions' own rates whole. */
async function subnetRates(
  env: RuntimeApiEnv | undefined,
  hash: string,
  netuids: number[],
  fetchImpl?: typeof fetch,
): Promise<Map<number, { short: number; long: number }>> {
  const rates = new Map<number, { short: number; long: number }>();
  if (netuids.length === 0) return rates;
  const answers = await callAt(
    runtimeApiUrl(env),
    hash,
    netuids.map((netuid) => ({
      method: "LendingRuntimeApi_market_v2",
      args: `0x${le(BigInt(netuid), 2)}`,
    })),
    fetchImpl,
  );
  try {
    for (const [index, answer] of (answers ?? []).entries()) {
      const view = market(answer);
      if (view)
        rates.set(netuids[index], {
          short: view.short_rate_bps,
          long: view.long_rate_bps,
        });
    }
  } catch {
    rates.clear();
  }
  return rates;
}

/** One account's open positions at the finalized head, each with its rate and
 * the subnet rate it starts from. */
export async function loadAccountLendingRates(
  env: RuntimeApiEnv | undefined,
  ss58: string,
  fetchImpl?: typeof fetch,
): Promise<AccountLendingRatesResult> {
  const args = `0x${accountHex(ss58)}`;
  return cachedAnswer(env, `runtime-api:account-lending:${ss58}`, async () => {
    const { read, value } = await readDecoded(
      env,
      [
        { method: "LendingRuntimeApi_positions_of", args },
        { method: "LendingRuntimeApi_longs_of", args },
        { method: "LendingRuntimeApi_buy_longs_of", args },
      ],
      ([shorts, longs, buyLongs]) => ({
        shorts: shortPositions(shorts),
        longs: longPositions(longs),
        buy_longs: longPositions(buyLongs),
      }),
      fetchImpl,
    );
    if (read.block_hash === null || value === null)
      return {
        schema_version: 1,
        ss58,
        ...read,
        shorts: null,
        longs: null,
        buy_longs: null,
      };
    const held = [...value.shorts, ...value.longs, ...value.buy_longs];
    const rates = await subnetRates(
      env,
      read.block_hash,
      [...new Set(held.map((row) => row.netuid))].slice(0, MAX_RATED_SUBNETS),
      fetchImpl,
    );
    const rated = <T extends { netuid: number }>(
      rows: T[],
      side: "short" | "long",
    ) =>
      rows.map((row) => ({
        ...row,
        subnet_rate_bps: rates.get(row.netuid)?.[side] ?? null,
      }));
    return {
      schema_version: 1,
      ss58,
      ...read,
      shorts: rated(value.shorts, "short"),
      longs: rated(value.longs, "long"),
      buy_longs: rated(value.buy_longs, "long"),
    };
  });
}
