import { createFileRoute, notFound } from "@tanstack/react-router";
import {
  TRAILING_WINDOWS,
  defineSearchSchema,
  enumSearch,
  stripDefaultSearchParams,
  type SearchOutput,
} from "@/lib/metagraphed/url-state";
import { AppShell } from "@/components/metagraphed/app-shell";
import { EmptyState, PageHeading } from "@/components/metagraphed/states";
import { entityNotFoundMeta, isNotFoundMatch } from "@/lib/metagraphed/entity-not-found-meta";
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
  parseParams: ({ netuid }) => {
    const n = Number(netuid);
    if (!Number.isInteger(n) || n < 0) throw notFound();
    return { netuid: n };
  },
  stringifyParams: ({ netuid }) => ({ netuid: String(netuid) }),
  head: ({ params, match }) => {
    if (isNotFoundMatch(match) || !Number.isInteger(Number(params.netuid))) {
      return entityNotFoundMeta("Subnet", "This subnet identifier is not a valid netuid.");
    }
    const title = `SN${params.netuid} statistics — stake, price, pool and distribution by day | Metagraphed`;
    const description = `Bittensor subnet ${params.netuid} day by day: total stake, emission, alpha price, TAO in pool, emission share, validators, active UIDs, incentive and dividend inequality, yield and the permit floor, with every hyperparameter change.`;
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
      ],
    };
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
