import { createFileRoute } from "@tanstack/react-router";
import {
  defineSearchSchema,
  enumSearch,
  stringSearch,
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
  before: stringSearch(),
  interval: enumSearch(CHART_INTERVALS, "4h"),
  range: enumSearch(CHART_RANGES, "30d"),
  unit: enumSearch(CHART_UNITS, "tao"),
});

export type SubnetChartSearch = SearchOutput<typeof subnetChartSearchSchema>;

export const Route = createFileRoute("/subnets/$netuid_/chart")({
  validateSearch: subnetChartSearchSchema,
  search: { middlewares: [stripDefaultSearchParams(subnetChartSearchSchema)] },
  parseParams: parseSubnetParams,
  stringifyParams: stringifySubnetParams,
  loaderDeps: ({ search: { interval, range, before } }) => ({ interval, range, before }),
  loader: async ({ context, params, deps }) => {
    if (!import.meta.env.SSR) return;
    const { prefetchOpeningQuery } = await import("@/lib/metagraphed/opening-query");
    const { rangeDays, resolveRange } =
      await import("@/components/metagraphed/subnet-chart/chart-logic");
    const { historyCursor } = await import("@/lib/metagraphed/history-cursor");
    const { subnetOhlcQuery } = await import("@/lib/metagraphed/subnet-ohlc-query");
    const { interval, range, before } = deps;
    const options = subnetOhlcQuery(params.netuid, {
      interval,
      days: rangeDays(resolveRange(interval, range)),
      before: historyCursor.parse(before) || undefined,
    });
    await prefetchOpeningQuery(context.queryClient, options);
  },
  head: ({ params, match }) => {
    const title = `SN${params.netuid} price chart — alpha candles and volume | Metagraphed`;
    const description = `Open, high, low and close of Bittensor subnet ${params.netuid}'s alpha price in five-minute to weekly candles, in TAO or US dollars, with what traded in each, from the chain's stake events.`;
    return subnetPageMeta(params.netuid, match, title, description);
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
