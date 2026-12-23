import { QUERY_ENUM_CHAIN_SUBNET_SCREENER__WINDOW } from "@jsonbored/metagraphed";
import { createFileRoute } from "@tanstack/react-router";
import { pageMeta } from "@/lib/metagraphed/seo-meta";
import {
  defineSearchSchema,
  enumSearch,
  numberSearch,
  stripDefaultSearchParams,
  stringSearch,
  type SearchOutput,
} from "@/lib/metagraphed/url-state";
import { ScreenerPage } from "./-subnets-screener-page";

/** Everything that shapes the table is in the URL, so a link is the screen. */
export const screenerSearchSchema = defineSearchSchema({
  window: enumSearch(QUERY_ENUM_CHAIN_SUBNET_SCREENER__WINDOW, "7d"),
  exit: numberSearch(100, { min: 0.001, max: 1_000_000 }),
  // The page checks both lists. This file ships with every page, so what they
  // are checked against stays out of it. One netuid in a link is a number.
  filter: stringSearch(),
  subnets: {
    defaultValue: "",
    parse: (value: unknown) => (value == null ? "" : String(value)),
  },
  sort: stringSearch(),
  order: enumSearch(["asc", "desc"] as const, "desc"),
});

export type ScreenerSearch = SearchOutput<typeof screenerSearchSchema>;

export const Route = createFileRoute("/subnets/screener")({
  validateSearch: screenerSearchSchema,
  search: { middlewares: [stripDefaultSearchParams(screenerSearchSchema)] },
  head: () => ({
    meta: pageMeta(
      "Subnet screener — Metagraphed",
      "Filter and compare every active Bittensor subnet by returns, flows, exit liquidity, dilution and risk.",
    ),
  }),
  component: ScreenerPage,
});
