import { createFileRoute } from "@tanstack/react-router";
import { AppShell } from "@/components/metagraphed/app-shell";
import { EmptyState, PageHeading } from "@/components/metagraphed/states";
import {
  parseSubnetParams,
  stringifySubnetParams,
  subnetPageMeta,
} from "@/lib/metagraphed/subnet-page";
import { SubnetHoldersPage } from "./-subnets-holders-page";

export const Route = createFileRoute("/subnets/$netuid_/holders")({
  parseParams: parseSubnetParams,
  stringifyParams: stringifySubnetParams,
  loader: async ({ context, params }) => {
    if (!import.meta.env.SSR) return;
    const { prefetchOpeningQuery } = await import("@/lib/metagraphed/opening-query");
    const { HOLDER_LIMIT, subnetHoldersQuery } =
      await import("@/lib/metagraphed/queries/subnet-holders");
    const options = subnetHoldersQuery(params.netuid, HOLDER_LIMIT);
    await prefetchOpeningQuery(context.queryClient, options);
  },
  head: ({ params, match }) => {
    const title = `SN${params.netuid} holders — who owns the subnet's alpha | Metagraphed`;
    const description = `The coldkeys holding Bittensor subnet ${params.netuid}'s alpha, each one's share, and how concentrated its stake and emission are by UID, by owner and among validators.`;
    return subnetPageMeta(params.netuid, match, title, description);
  },
  component: SubnetHoldersPage,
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
