import { createFileRoute, notFound } from "@tanstack/react-router";
import {
  defineSearchSchema,
  enumSearch,
  stripDefaultSearchParams,
  type SearchOutput,
} from "@/lib/metagraphed/url-state";
import { AppShell } from "@/components/metagraphed/app-shell";
import { EmptyState, PageHeading } from "@/components/metagraphed/states";
import { entityNotFoundMeta, isNotFoundMatch } from "@/lib/metagraphed/entity-not-found-meta";
import { DISTRIBUTION_METRICS } from "@/components/metagraphed/subnet-metagraph/distribution-metrics";
import { SubnetDistributionPage } from "./-subnets-distribution-page";

/** One control, the neuron field the page bins. */
export const subnetDistributionSearchSchema = defineSearchSchema({
  metric: enumSearch(DISTRIBUTION_METRICS, "stake"),
});

export type SubnetDistributionSearch = SearchOutput<typeof subnetDistributionSearchSchema>;

export const Route = createFileRoute("/subnets/$netuid_/distribution")({
  validateSearch: subnetDistributionSearchSchema,
  search: { middlewares: [stripDefaultSearchParams(subnetDistributionSearchSchema)] },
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
    const title = `SN${params.netuid} distribution — how stake, emission and rewards spread | Metagraphed`;
    const description = `How Bittensor subnet ${params.netuid}'s stake weight, emission, incentive, dividends, trust and consensus spread across its UIDs and coldkeys: histograms, the top holders' share and the Gini of each.`;
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
      ],
    };
  },
  component: SubnetDistributionPage,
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
