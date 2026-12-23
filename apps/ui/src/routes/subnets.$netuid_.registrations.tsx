import { createFileRoute } from "@tanstack/react-router";
import {
  TRAILING_WINDOWS,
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
import { SubnetRegistrationsPage } from "./-subnets-registrations-page";

/** Historical prices have their own source and cursor, independent of the recent totals. */
export const subnetRegistrationsSearchSchema = defineSearchSchema({
  window: enumSearch(TRAILING_WINDOWS, "30d"),
  prices: enumSearch(["chart", "metagraph", "timed"], "chart"),
  before: stringSearch(),
});

export type SubnetRegistrationsSearch = SearchOutput<typeof subnetRegistrationsSearchSchema>;

export const Route = createFileRoute("/subnets/$netuid_/registrations")({
  validateSearch: subnetRegistrationsSearchSchema,
  search: { middlewares: [stripDefaultSearchParams(subnetRegistrationsSearchSchema)] },
  parseParams: parseSubnetParams,
  stringifyParams: stringifySubnetParams,
  loaderDeps: ({ search }) => ({ window: search.window }),
  loader: async ({ context, params, deps }) => {
    if (!import.meta.env.SSR) return;
    const { prefetchOpeningQuery } = await import("@/lib/metagraphed/opening-query");
    const { subnetRegistrationsQuery } =
      await import("@/lib/metagraphed/queries/subnet-registrations");
    const options = subnetRegistrationsQuery(params.netuid, deps.window);
    await prefetchOpeningQuery(context.queryClient, options);
  },
  head: ({ params, match }) => {
    const title = `SN${params.netuid} registrations — cost, arrivals and evictions | Metagraphed`;
    const description = `What it costs to register on Bittensor subnet ${params.netuid}, every recent registration, and the UIDs each one displaced with how long they held their slot.`;
    return subnetPageMeta(params.netuid, match, title, description);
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
