import { createFileRoute, notFound } from "@tanstack/react-router";
import { historyCursor } from "@/lib/metagraphed/history-cursor";
import {
  defineSearchSchema,
  enumSearch,
  stripDefaultSearchParams,
  type SearchOutput,
} from "@/lib/metagraphed/url-state";
import { AppShell } from "@/components/metagraphed/app-shell";
import { EmptyState, PageHeading } from "@/components/metagraphed/states";
import { entityNotFoundMeta, isNotFoundMatch } from "@/lib/metagraphed/entity-not-found-meta";
import {
  CHART_INTERVALS,
  CHART_RANGES,
  CHART_UNITS,
} from "@/components/metagraphed/subnet-chart/chart-intervals";
import { SubnetChartPage } from "./-subnets-chart-page";

/**
 * The candle interval, the window and the price unit. A window the interval
 * does not offer reads as that interval's own default, so every URL draws a
 * chart.
 */
export const subnetChartSearchSchema = defineSearchSchema({
  before: historyCursor,
  interval: enumSearch(CHART_INTERVALS, "4h"),
  range: enumSearch(CHART_RANGES, "30d"),
  unit: enumSearch(CHART_UNITS, "tao"),
});

export type SubnetChartSearch = SearchOutput<typeof subnetChartSearchSchema>;

export const Route = createFileRoute("/subnets/$netuid_/chart")({
  validateSearch: subnetChartSearchSchema,
  search: { middlewares: [stripDefaultSearchParams(subnetChartSearchSchema)] },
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
    const title = `SN${params.netuid} price chart — alpha candles and volume | Metagraphed`;
    const description = `Open, high, low and close of Bittensor subnet ${params.netuid}'s alpha price in five-minute to weekly candles, in TAO or US dollars, with what traded in each, from the chain's stake events.`;
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
      ],
    };
  },
  component: SubnetChartPage,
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
