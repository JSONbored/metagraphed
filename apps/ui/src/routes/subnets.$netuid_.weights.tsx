import { createFileRoute } from "@tanstack/react-router";
import {
  defineSearchSchema,
  enumSearch,
  stripDefaultSearchParams,
  type SearchOutput,
} from "@/lib/metagraphed/url-state";
import { AppShell } from "@/components/metagraphed/app-shell";
import { EmptyState, PageHeading } from "@/components/metagraphed/states";
import {
  parseSubnetParams,
  stringifySubnetParams,
  subnetPageMeta,
} from "@/lib/metagraphed/subnet-page";
import { WEIGHT_WINDOWS } from "@/components/metagraphed/subnet-metagraph/weight-windows";
import { SubnetWeightsPage } from "./-subnets-weights-page";

/** One control, the window the setters are counted over. */
export const subnetWeightsSearchSchema = defineSearchSchema({
  window: enumSearch(WEIGHT_WINDOWS, "30d"),
});

export type SubnetWeightsSearch = SearchOutput<typeof subnetWeightsSearchSchema>;

export const Route = createFileRoute("/subnets/$netuid_/weights")({
  validateSearch: subnetWeightsSearchSchema,
  search: { middlewares: [stripDefaultSearchParams(subnetWeightsSearchSchema)] },
  parseParams: parseSubnetParams,
  stringifyParams: stringifySubnetParams,
  loaderDeps: ({ search }) => ({ window: search.window }),
  loader: async ({ context, params, deps }) => {
    if (!import.meta.env.SSR) return;
    const { prefetchOpeningQuery } = await import("@/lib/metagraphed/opening-query");
    const { subnetWeightSettersQuery } = await import("@/lib/metagraphed/queries/subnet-weights");
    const options = subnetWeightSettersQuery(params.netuid, deps.window);
    await prefetchOpeningQuery(context.queryClient, options);
  },
  head: ({ params, match }) => {
    const title = `SN${params.netuid} weights — who sets them, how often, and who agrees | Metagraphed`;
    const description = `The validators setting weights on Bittensor subnet ${params.netuid}: each one's share of weight sets, the gap since its last set in tempos, which are overdue, and how alike their weight vectors are.`;
    return subnetPageMeta(params.netuid, match, title, description);
  },
  component: SubnetWeightsPage,
  notFoundComponent: () => (
    <AppShell>
      <PageHeading
        title="Subnet not found"
        description="No active Finney netuid matches this URL."
      />
      <EmptyState
        title="Subnet not found"
        description="No active Finney netuid matches this URL. Browse the registry to find an active subnet."
        action={{ label: "Back to registry", href: "/subnets" }}
      />
    </AppShell>
  ),
});
