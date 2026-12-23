import { createFileRoute, notFound } from "@tanstack/react-router";
import { EmptyState } from "@/components/metagraphed/states";
import { chainDocumentHeaders } from "@/lib/metagraphed/chain-document";
import { entityNotFoundMeta, isNotFoundMatch } from "@/lib/metagraphed/entity-not-found-meta";
import { RuntimeVersionPanel } from "./-chain-runtime-page";

/** One runtime version, at its own URL (#14439). */
export const Route = createFileRoute("/chain/runtime/$spec")({
  parseParams: ({ spec }) => {
    if (!/^[1-9]\d{0,8}$/.test(spec)) throw notFound();
    return { spec };
  },
  loader: async ({ context, params }) => {
    const { openRuntimeVersion } = await import("@/lib/metagraphed/queries/runtime");
    const opened = await openRuntimeVersion(context.queryClient, Number(params.spec));
    if (opened === "never ran") throw notFound();
    return opened;
  },
  headers: chainDocumentHeaders,
  head: ({ params, loaderData, match }) => {
    if (isNotFoundMatch(match))
      return entityNotFoundMeta("Runtime version", "No Finney runtime had this spec version.");
    const title = `Bittensor runtime ${params.spec} — Metagraphed`;
    const description =
      loaderData?.headline ??
      `When Finney runtime ${params.spec} went live, what changed and its upstream release.`;
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
      ],
    };
  },
  notFoundComponent: () => (
    <EmptyState
      title="No such runtime version"
      description="Finney never ran this spec version. Spec numbers skip: a version can be released and never go live."
      action={{ label: "Newest version", href: "/chain/runtime" }}
    />
  ),
  component: function RuntimeVersionRoute() {
    const spec = Number(Route.useParams().spec);
    // Keyed, so a filter typed over one version's changes does not hide the next's.
    return <RuntimeVersionPanel key={spec} spec={spec} />;
  },
});
