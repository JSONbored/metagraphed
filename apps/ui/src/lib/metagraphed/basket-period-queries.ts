import { queryOptions } from "@tanstack/react-query";
import { apiFetch } from "./client";
import { getNetwork } from "./config";
import { formatNumber, formatPct } from "./format";

// The basket reads that compare funds and report the history's reach
// (#12020): every fund's return over one shared period, and the basket
// store's backfill report. Kept apart from queries.ts so that only the
// validator page's chunk carries them.

export type BasketPeriodWindow = "1d" | "7d" | "30d";

/** One fund's return over the shared period. */
export type BasketPeriodFund = {
  rank: number | null;
  hotkey: string;
  status: string;
  staker_return: string | null;
  display_price_return: string | null;
  root_staker_return: string | null;
  root_staker_apy: string | null;
  provisional: boolean | null;
};

/** Every fund over one shared period: its blocks, its status and the funds. */
export type BasketPeriod = {
  window: string;
  status: string;
  start_block: string | null;
  end_block: string | null;
  fund_count: number | null;
  ranked_count: number | null;
  funds: BasketPeriodFund[];
};

/** How far the basket history reaches, store-wide and for one fund. */
export type BasketReach = {
  first_sample_block: string | null;
  newest_sample_block: string | null;
  sample_block_count: number | null;
  gap_count: number | null;
  largest_gap_blocks: string | null;
  funds: { hotkey: string; first_sample_block: string }[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const blockText = (value: unknown) =>
  typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) ? value : null;
const decimal = (value: unknown) =>
  typeof value === "string" && /^-?(0|[1-9][0-9]*)\.[0-9]+$/.test(value) ? value : null;
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

/** The returns route's body, or null when it declined (no period). */
export function basketPeriod(data: unknown): BasketPeriod | null {
  if (!isRecord(data) || !isRecord(data.benchmark)) return null;
  const period = data.benchmark;
  const funds = (Array.isArray(data.funds) ? data.funds : [])
    .map((raw): BasketPeriodFund | null => {
      if (!isRecord(raw)) return null;
      const hotkey = text(raw.hotkey);
      const status = text(raw.status);
      if (hotkey === null || status === null) return null;
      return {
        rank: count(raw.rank),
        hotkey,
        status,
        staker_return: decimal(raw.staker_return),
        display_price_return: decimal(raw.display_price_return),
        root_staker_return: decimal(raw.root_staker_return),
        root_staker_apy: decimal(raw.root_staker_apy),
        provisional: typeof raw.provisional === "boolean" ? raw.provisional : null,
      };
    })
    .filter((row): row is BasketPeriodFund => row !== null);
  return {
    window: text(period.window) ?? "",
    status: text(period.status) ?? "",
    start_block: blockText(period.start_block),
    end_block: blockText(period.end_block),
    fund_count: count(data.fund_count),
    ranked_count: count(data.ranked_count),
    funds,
  };
}

/** The coverage route's body, or null when it declined (no store reach). */
export function basketReach(data: unknown): BasketReach | null {
  if (!isRecord(data) || !isRecord(data.store)) return null;
  const store = data.store;
  return {
    first_sample_block: blockText(store.first_sample_block),
    newest_sample_block: blockText(store.newest_sample_block),
    sample_block_count: count(store.sample_block_count),
    gap_count: count(store.gap_count),
    largest_gap_blocks: blockText(store.largest_gap_blocks),
    funds: (Array.isArray(data.funds) ? data.funds : [])
      .map((raw) => {
        if (!isRecord(raw)) return null;
        const hotkey = text(raw.hotkey);
        const first = blockText(raw.first_sample_block);
        return hotkey === null || first === null ? null : { hotkey, first_sample_block: first };
      })
      .filter((row): row is BasketReach["funds"][number] => row !== null),
  };
}

/** The leaders over the shared period and this fund among them: the first
 * `leaders` ranked funds, then this one where it ranks below them (or is
 * not ranked, with the reason in its status). */
export function basketStandingRows(
  period: BasketPeriod | null,
  hotkey: string,
  leaders = 5,
): (BasketPeriodFund & { self: boolean })[] {
  if (period === null || period.status !== "served") return [];
  const top = period.funds.filter((f) => f.rank !== null && f.rank <= leaders);
  const own = period.funds.find((f) => f.hotkey === hotkey);
  const rows = top.map((f) => ({ ...f, self: f.hotkey === hotkey }));
  if (own && !rows.some((row) => row.self)) rows.push({ ...own, self: true });
  return rows;
}

/** Why a fund has no return over the shared period, in words. */
const UNSERVED: Record<string, string> = {
  insufficient_history: "Not enough history",
  fund_life_changed: "Fund restarted",
  unstamped_fund_life: "Baseline not stamped",
  not_sampled_at_start: "Not sampled at the start",
  not_sampled_at_end: "Not sampled at the end",
};

export type BasketStandingRow = {
  key: string;
  rank: string;
  hotkey: string;
  self: boolean;
  staker: string;
  apy: string;
  holder: string;
  staker_value: number | null;
  apy_value: number | null;
  holder_value: number | null;
};

/** The standing rows as the table shows them: each served return as a
 * percentage, otherwise the reason it is not served -- never a zero. */
export function basketStandingTable(
  period: BasketPeriod | null,
  hotkey: string,
  leaders = 5,
): BasketStandingRow[] {
  return basketStandingRows(period, hotkey, leaders).map((row) => {
    const served = row.status === "served";
    const reason = UNSERVED[row.status] ?? "Unavailable";
    const value = (text: string | null) => (served && text !== null ? Number(text) : null);
    const cell = (text: string | null) =>
      served ? `${formatPct(value(text), 2)}${row.provisional ? " (provisional)" : ""}` : reason;
    return {
      key: row.hotkey,
      rank: row.rank === null ? "—" : `${row.rank}`,
      hotkey: row.hotkey,
      self: row.self,
      staker: cell(row.root_staker_return),
      apy: cell(row.root_staker_apy),
      holder: cell(row.display_price_return),
      staker_value: value(row.root_staker_return),
      apy_value: value(row.root_staker_apy),
      holder_value: value(row.display_price_return),
    };
  });
}

type ReachFact = { label: string; value: string };

/** The history's reach as fact cells: where the store starts, where this
 * fund starts, and the holes no window can be served across. */
export function basketReachFacts(
  reach: BasketReach | null,
  hotkey: string,
): readonly [ReachFact, ReachFact, ReachFact] | null {
  if (reach === null || reach.first_sample_block === null) return null;
  const block = (text: string | null) =>
    text === null ? "—" : `block ${formatNumber(Number(text))}`;
  const own = reach.funds.find((fund) => fund.hotkey === hotkey);
  return [
    { label: "History from", value: block(reach.first_sample_block) },
    { label: "This fund from", value: own ? block(own.first_sample_block) : "Not sampled" },
    {
      label: "Holes",
      value:
        reach.gap_count === null
          ? "—"
          : reach.gap_count === 0
            ? "None"
            : `${reach.gap_count} (largest ${formatNumber(Number(reach.largest_gap_blocks))} blocks)`,
    },
  ] as const;
}

export const basketPeriodQuery = (window: BasketPeriodWindow) =>
  queryOptions({
    queryKey: ["metagraphed", { network: getNetwork().id }, "chain-basket-returns", window],
    queryFn: ({ signal }) =>
      apiFetch<unknown>("/api/v1/chain/baskets/returns", { params: { window }, signal }),
    staleTime: 60_000,
  });

export const basketReachQuery = () =>
  queryOptions({
    queryKey: ["metagraphed", { network: getNetwork().id }, "chain-basket-coverage"],
    queryFn: ({ signal }) => apiFetch<unknown>("/api/v1/chain/baskets/coverage", { signal }),
    staleTime: 300_000,
  });
