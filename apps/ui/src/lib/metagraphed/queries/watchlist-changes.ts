/** What changed across the subnets a reader watches. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch } from "../client";
import type { ApiSchema } from "../types";
import { STALE_MED, metagraphedQueryKey } from "./shared";

/** The most subnets one watchlist read or alert names. */
export const WATCHED_SUBNETS_MAX = 64;

/** What changed on the watched subnets over the last days. An older page
 * repeats the first page's end, so no change moves between pages. */
export const watchlistChangesQuery = ({
  netuids,
  days,
  page,
}: {
  netuids: readonly number[];
  days: number;
  page: { cursor: string; until: string } | null;
}) =>
  queryOptions({
    queryKey: metagraphedQueryKey("watchlist-changes", { netuids, days, page }),
    queryFn: ({ signal }) => {
      // To the minute: a rolling start is then one shared request.
      const end = page ? Date.parse(page.until) : Math.floor(Date.now() / 60_000) * 60_000;
      return apiFetch<ApiSchema<"WatchlistChangesArtifact">>("/api/v1/chain/watchlist-changes", {
        signal,
        params: {
          netuids: netuids.join(","),
          since: new Date(end - days * 86_400_000).toISOString(),
          until: new Date(end).toISOString(),
          cursor: page?.cursor,
          limit: 20,
        },
      });
    },
    staleTime: STALE_MED,
  });
