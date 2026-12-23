import { createFileRoute } from "@tanstack/react-router";
import { NewestRuntimePanel } from "./-chain-runtime-page";

const TITLE = "Bittensor runtime upgrade timeline — Metagraphed";
const DESCRIPTION =
  "Every Finney runtime from genesis to now: when each spec version went live, what it changed, and its upstream release.";

export const Route = createFileRoute("/chain/runtime/")({
  head: () => ({
    meta: [
      { title: TITLE },
      { name: "description", content: DESCRIPTION },
      { property: "og:title", content: TITLE },
      { property: "og:description", content: DESCRIPTION },
    ],
  }),
  component: NewestRuntimePanel,
});
