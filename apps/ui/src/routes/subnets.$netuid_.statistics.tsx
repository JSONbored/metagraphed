import { createFileRoute } from "@tanstack/react-router";
import {
  TRAILING_WINDOWS,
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
import { STAT_METRICS } from "@/components/metagraphed/subnet-metagraph/stat-metrics";
import { SubnetStatisticsPage } from "./-subnets-statistics-page";

/** The window of days, and the one series the chart draws. */
export const subnetStatisticsSearchSchema = defineSearchSchema({
  window: enumSearch(TRAILING_WINDOWS, "90d"),
  metric: enumSearch(STAT_METRICS, "stake"),
});

export type SubnetStatisticsSearch = SearchOutput<typeof subnetStatisticsSearchSchema>;

export const Route = createFileRoute("/subnets/$netuid_/statistics")({
  validateSearch: subnetStatisticsSearchSchema,
  search: { middlewares: [stripDefaultSearchParams(subnetStatisticsSearchSchema)] },
  parseParams: parseSubnetParams,
  stringifyParams: stringifySubnetParams,
  loaderDeps: ({ search }) => ({ window: search.window }),
  loader: async ({ context, params, deps }) => {
    if (!import.meta.env.SSR) return;
    const { prefetchOpeningQuery } = await import("@/lib/metagraphed/opening-query");
    const { subnetHistoryQuery } = await import("@/lib/metagraphed/queries/subnet-overview");
    const options = subnetHistoryQuery(params.netuid, deps.window);
    await prefetchOpeningQuery(context.queryClient, options);
  },
  head: ({ params, match }) => {
    const title = `SN${params.netuid} statistics — stake, price, pool and distribution by day | Metagraphed`;
    const description = `Bittensor subnet ${params.netuid} day by day: total stake, emission, alpha price, TAO in pool, emission share, validators, active UIDs, incentive and dividend inequality, yield and the permit floor, with every hyperparameter change.`;
    return subnetPageMeta(params.netuid, match, title, description);
  },
  component: SubnetStatisticsPage,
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
