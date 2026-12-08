import { createFileRoute, notFound } from "@tanstack/react-router";
import {
  defineSearchSchema,
  enumSearch,
  stringSearch,
  stripDefaultSearchParams,
  type SearchOutput,
} from "@/lib/metagraphed/url-state";
import { AppShell } from "@/components/metagraphed/app-shell";
import { EmptyState, PageHeading } from "@/components/metagraphed/states";
import { entityNotFoundMeta, isNotFoundMatch } from "@/lib/metagraphed/entity-not-found-meta";
import { NEURON_ROLES } from "@/components/metagraphed/subnet-metagraph/neuron-roles";
import { SubnetMetagraphPage } from "./-subnets-metagraph-page";

/**
 * A subnet's whole metagraph, one row per UID. Its own URL (not a section of
 * /subnets/$netuid) because 256 rows of seventeen fields is a table to search,
 * filter and export, and a link to "the miners of SN19" should open exactly
 * that view.
 */
export const subnetMetagraphSearchSchema = defineSearchSchema({
  q: stringSearch(),
  role: enumSearch(NEURON_ROLES, "all"),
});

export type SubnetMetagraphSearch = SearchOutput<typeof subnetMetagraphSearchSchema>;

export const Route = createFileRoute("/subnets/$netuid_/metagraph")({
  validateSearch: subnetMetagraphSearchSchema,
  search: { middlewares: [stripDefaultSearchParams(subnetMetagraphSearchSchema)] },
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
    const title = `SN${params.netuid} metagraph — every UID's stake, incentive, consensus and emission | Metagraphed`;
    const description = `The live metagraph of Bittensor subnet ${params.netuid}: each UID's hotkey, coldkey, stake weight, trust, consensus, incentive, dividends, emission, validator permit and axon, searchable and exportable as CSV.`;
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
      ],
    };
  },
  component: SubnetMetagraphPage,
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
