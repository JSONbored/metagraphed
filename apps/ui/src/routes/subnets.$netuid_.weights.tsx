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
    const title = `SN${params.netuid} weights — who sets them, how often, and who agrees | Metagraphed`;
    const description = `The validators setting weights on Bittensor subnet ${params.netuid}: each one's share of weight sets, the gap since its last set in tempos, which are overdue, and how alike their weight vectors are.`;
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
      ],
    };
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
