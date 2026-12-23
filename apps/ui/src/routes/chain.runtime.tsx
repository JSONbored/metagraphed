import { createFileRoute } from "@tanstack/react-router";
import { RuntimeTimelinePage } from "./-chain-runtime-page";

/**
 * The runtime upgrade timeline (#14439).
 *
 * #11619 retired this URL into the /chain governance section, because the tab
 * it held listed spec numbers and nothing else: one more row kind in that
 * feed. Each version now has notes, sources and its declared differences, which
 * is a page of its own again, and the feed links each upgrade to it.
 *
 * A layout route: the chart and the list stay mounted while the version in
 * between changes with the URL.
 */
export const Route = createFileRoute("/chain/runtime")({
  loader: async ({ context }) => {
    if (!import.meta.env.SSR) return;
    const { prefetchOpeningQuery } = await import("@/lib/metagraphed/opening-query");
    const { runtimeTimelineQuery } = await import("@/lib/metagraphed/queries/runtime");
    await prefetchOpeningQuery(context.queryClient, runtimeTimelineQuery());
  },
  component: RuntimeTimelinePage,
});
