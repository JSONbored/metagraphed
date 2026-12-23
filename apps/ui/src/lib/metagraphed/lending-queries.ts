import { queryOptions } from "@tanstack/react-query";
import { ss58PathSegment } from "./accounts";
import { apiFetch } from "./client";
import { getNetwork } from "./config";
import type { ApiSchema } from "./types";

// What borrowing costs, live from the runtime: one subnet's rates and one
// account's open positions with theirs. Kept apart from queries.ts so that
// only the subnet and account pages carry them.

export type SubnetLending = ApiSchema<"SubnetLendingArtifact">;
export type AccountLendingRates = ApiSchema<"AccountLendingRatesArtifact">;

/** About a block or two: utilization and collateral move with the pool. */
const STALE = 30_000;

export const subnetLendingQuery = (netuid: number) =>
  queryOptions({
    queryKey: ["metagraphed", { network: getNetwork().id }, "subnet-lending", netuid],
    queryFn: ({ signal }) =>
      apiFetch<SubnetLending>(`/api/v1/subnets/${netuid}/lending`, { signal }),
    staleTime: STALE,
  });

export const accountLendingQuery = (ss58: string) =>
  queryOptions({
    queryKey: ["metagraphed", { network: getNetwork().id }, "account-lending", ss58],
    queryFn: ({ signal }) =>
      apiFetch<AccountLendingRates>(`/api/v1/accounts/${ss58PathSegment(ss58)}/lending`, {
        signal,
      }),
    staleTime: STALE,
  });
