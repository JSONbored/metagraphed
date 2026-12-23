/** Alpha pool performance, delegation returns and finalized swap quotes. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import { ss58PathSegment } from "../accounts";
import type { ApiSchema, SwapQuote } from "../types";
import {
  STALE_SHORT,
  STALE_MED,
  metagraphedQueryKey as k,
  isRecord,
  nonNegativeInteger,
  unsignedText,
} from "./shared";

// Performance is optional. Pin it to the observation the reader opened and
// keep ordinary history navigation independent of the market queries.
export const poolPerformanceQuery = (
  netuid: number,
  hotkey: string,
  block: number | null,
  registration: number | null = null,
) =>
  queryOptions({
    queryKey: k("pool-performance", netuid, hotkey, block, registration),
    queryFn: async ({ signal }) => {
      const key = ss58PathSegment(hotkey);
      const res = await apiFetch<ApiSchema<"AlphaPoolHistoryArtifact">>(
        `/api/v1/subnets/${netuid}/alpha-pools/${key}/history`,
        {
          signal,
          params: {
            limit: 1,
            include_performance: "true",
            ...(block === null ? {} : { before: block + 1 }),
            ...(registration === null ? {} : { registration }),
          },
        },
      );
      const data = res.data;
      const perf = data?.performance;
      const end = perf?.samples?.[0]?.block_number;
      if (
        data?.netuid !== netuid ||
        data.hotkey !== hotkey ||
        !perf ||
        !Array.isArray(perf.samples) ||
        !Array.isArray(perf.windows) ||
        !perf.windows.length ||
        end == null ||
        end !== data.history?.[0]?.block_number ||
        (block !== null && block !== end) ||
        !perf.windows.every((row) => row.end_block === end && Array.isArray(row.reasons))
      )
        return null;
      return perf;
    },
    staleTime: STALE_MED,
    retry: 0,
  });

export type ReturnWindow = ApiSchema<"DelegationReturnsArtifact">["window"];
/** One subnet's validators, or one hotkey's subnets, over the same window. */
export type ReturnsSubject = { netuid: number } | { hotkey: string };

export const delegationReturnsQuery = (subject: ReturnsSubject, window: ReturnWindow) =>
  queryOptions({
    queryKey: k("delegation-returns", subject, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<ApiSchema<"DelegationReturnsArtifact">>(
        "/api/v1/chain/delegation-returns",
        { signal, params: { ...subject, window } },
      );
      const data = res.data;
      // A null count is the API's unavailable read, not an empty comparison.
      if (data?.window !== window || typeof data.count !== "number" || !Array.isArray(data.returns))
        throw new Error("Delegation returns are unavailable");
      return data;
    },
    staleTime: STALE_MED,
    retry: 0,
  });

/** The runtime's simulated swap on one subnet's pool at the finalized head:
 * `amount` rao of TAO in (tao_for_alpha) or raw alpha in (alpha_for_tao). */
export const subnetSwapQuoteQuery = (
  netuid: number,
  direction: "tao_for_alpha" | "alpha_for_tao",
  amount: string,
) =>
  queryOptions({
    queryKey: k("subnet-swap-quote", netuid, direction, amount),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/swap-quote`, {
        signal,
        params: { direction, amount },
      });
      const d = isRecord(res.data) ? res.data : {};
      const matchesRequest =
        d.netuid === netuid &&
        d.direction === direction &&
        d.amount === amount &&
        typeof d.block_hash === "string" &&
        /^0x[0-9a-f]{64}$/i.test(d.block_hash);
      const q = matchesRequest && isRecord(d.quote) ? d.quote : null;
      const fields = [
        "tao_amount",
        "alpha_amount",
        "tao_fee",
        "alpha_fee",
        "tao_slippage",
        "alpha_slippage",
      ] as const;
      const values = q ? fields.map((field) => unsignedText(q[field])) : [];
      const quote =
        q && values.every((value) => value !== null)
          ? (Object.fromEntries(fields.map((field, i) => [field, values[i]])) as NonNullable<
              SwapQuote["quote"]
            >)
          : null;
      return {
        data: {
          block_number: quote ? nonNegativeInteger(d.block_number) : null,
          spot_price: quote ? unsignedText(d.spot_price) : null,
          quote,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SwapQuote>;
    },
    staleTime: STALE_SHORT,
  });
