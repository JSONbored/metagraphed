/** The subnet screener page's one read. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch } from "../client";
import type { ApiSchema } from "../types";
import { STALE_MED, metagraphedQueryKey as k } from "./shared";

type Screen = ApiSchema<"SubnetScreenerArtifact">;

export interface SubnetScreenInput {
  window: Screen["window"];
  exit: number;
  filter: string;
  subnets: string;
  sort: string;
  order: string;
}

/** The API's own parameters for a screen, shared by the read and the CSV. */
export const subnetScreenParams = ({
  window,
  exit,
  filter,
  subnets,
  sort,
  order,
}: SubnetScreenInput) => ({
  window,
  exit_tao: exit,
  limit: 256,
  ...(filter ? { filter } : {}),
  ...(subnets ? { netuids: subnets } : {}),
  ...(sort ? { sort, order } : {}),
});

/** Every active subnet under one set of filters. The page is large enough to
 * hold the network, so the table always shows the whole answer. */
export const subnetScreenQuery = (screen: SubnetScreenInput) =>
  queryOptions({
    queryKey: k("subnet-screen", screen),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Screen>("/api/v1/chain/subnet-screener", {
        signal,
        params: subnetScreenParams(screen),
      });
      const data = res.data;
      // A null total is the API's unavailable read, not an empty network.
      if (typeof data?.total !== "number" || !Array.isArray(data.subnets))
        throw new Error("The subnet screen is unavailable");
      return data;
    },
    staleTime: STALE_MED,
    retry: 0,
  });
