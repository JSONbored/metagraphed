import { createFileRoute } from "@tanstack/react-router";
import {
  defineSearchSchema,
  enumSearch,
  stripDefaultSearchParams,
  type SearchOutput,
} from "@/lib/metagraphed/url-state";
import { ExplorerPage } from "./-explorer-page";
import { hubMeta } from "@/lib/metagraphed/hub-copy";

/**
 * Chain hub Overview — the retired /explorer (#8292, completing #8244).
 *
 * Bare /chain is the overview, so the hub's landing page is the network at a
 * glance rather than a redirect into one of its tabs.
 */
const overviewSearchSchema = defineSearchSchema({
  window: enumSearch(["7d", "30d"] as const, "7d"),
});

export type ChainOverviewSearch = SearchOutput<typeof overviewSearchSchema>;

export const Route = createFileRoute("/chain/")({
  validateSearch: overviewSearchSchema,
  search: { middlewares: [stripDefaultSearchParams(overviewSearchSchema)] },
  loaderDeps: ({ search }) => ({ window: search.window }),
  // Every figure in the hero, so the first HTML answers the page's question.
  loader: async ({ context, deps }) => {
    if (!import.meta.env.SSR) return;
    const { prefetchOpeningQuery } = await import("@/lib/metagraphed/opening-query");
    const { blocksQuery, blocksSummaryQuery } = await import("@/lib/metagraphed/queries/blocks");
    const { chainActivityQuery } = await import("@/lib/metagraphed/queries/chain");
    await Promise.all([
      prefetchOpeningQuery(context.queryClient, blocksQuery({ limit: 1 })),
      prefetchOpeningQuery(context.queryClient, blocksSummaryQuery()),
      prefetchOpeningQuery(context.queryClient, chainActivityQuery(deps.window)),
    ]);
  },
  head: () => ({
    meta: hubMeta("/chain"),
  }),
  component: ExplorerPage,
});
