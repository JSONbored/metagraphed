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
import { costCursor } from "@/components/metagraphed/subnet-metagraph/registration-logic";
import { SubnetRegistrationsPage } from "./-subnets-registrations-page";

/** Historical prices have their own source and cursor, independent of the recent totals. */
export const subnetRegistrationsSearchSchema = defineSearchSchema({
  window: enumSearch(TRAILING_WINDOWS, "30d"),
  prices: enumSearch(["chart", "metagraph", "timed"], "chart"),
  before: costCursor,
});

export type SubnetRegistrationsSearch = SearchOutput<typeof subnetRegistrationsSearchSchema>;

export const Route = createFileRoute("/subnets/$netuid_/registrations")({
  validateSearch: subnetRegistrationsSearchSchema,
  search: { middlewares: [stripDefaultSearchParams(subnetRegistrationsSearchSchema)] },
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
    const title = `SN${params.netuid} registrations — cost, arrivals and evictions | Metagraphed`;
    const description = `What it costs to register on Bittensor subnet ${params.netuid}, every recent registration, and the UIDs each one displaced with how long they held their slot.`;
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
      ],
    };
  },
  component: SubnetRegistrationsPage,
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
