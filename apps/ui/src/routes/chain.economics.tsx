import { createFileRoute } from "@tanstack/react-router";
import { ChainEconomicsPage } from "./-chain-economics-page";

const TITLE = "TAO supply, halving and chain economics · Metagraphed";
const DESCRIPTION =
  "TAO issued and when it halves, what stake earns, who owns each subnet's alpha, and the chain's lending and gamma settings, read on chain.";

/**
 * The evidence /chain's emission and concentration sections used to nest
 * (#14231). The overview ranks where a block's emission goes; this page holds
 * the figures behind it, one section each.
 */
export const Route = createFileRoute("/chain/economics")({
  loader: async ({ context }) => {
    if (!import.meta.env.SSR) return;
    const { prefetchOpeningQuery } = await import("@/lib/metagraphed/opening-query");
    const { chainTokenomicsQuery } = await import("@/lib/metagraphed/queries/chain-economics");
    await prefetchOpeningQuery(context.queryClient, chainTokenomicsQuery());
  },
  head: () => ({
    meta: [
      { title: TITLE },
      { name: "description", content: DESCRIPTION },
      { property: "og:title", content: TITLE },
      { property: "og:description", content: DESCRIPTION },
    ],
  }),
  component: ChainEconomicsPage,
});
