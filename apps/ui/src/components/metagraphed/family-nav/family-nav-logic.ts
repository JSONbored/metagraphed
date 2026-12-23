export interface FamilyNavItem {
  id: string;
  name: string;
  href: string;
  current: boolean;
}

/**
 * Sibling destinations for the two page families that had none (#14231).
 *
 * A subnet has eight pages and the chain has six, and each was reachable
 * only from links inside the overview's body -- so a reader on Holders who
 * wanted Weights went back to the overview and hunted for the link. The APIs
 * family already answers this with `apisNav`; these are the same shape so one
 * nav primitive carries all three.
 *
 * Matching is exact on purpose. Prefix matching would light Overview on every
 * child route, which is the bug `apisNav` documents.
 */
function withCurrent(
  items: readonly { id: string; name: string; href: string }[],
  pathname: string,
): FamilyNavItem[] {
  const path = pathname.replace(/\/+$/, "");
  return items.map((item) => ({ ...item, current: item.href === path }));
}

const SUBNET_PAGES = [
  { id: "overview", name: "Overview", segment: "" },
  { id: "chart", name: "Chart", segment: "/chart" },
  { id: "metagraph", name: "Metagraph", segment: "/metagraph" },
  { id: "holders", name: "Holders", segment: "/holders" },
  { id: "distribution", name: "Distribution", segment: "/distribution" },
  { id: "statistics", name: "Statistics", segment: "/statistics" },
  { id: "registrations", name: "Registrations", segment: "/registrations" },
  { id: "weights", name: "Weights", segment: "/weights" },
] as const;

export function subnetNav(netuid: number, pathname: string): FamilyNavItem[] {
  return withCurrent(
    SUBNET_PAGES.map(({ id, name, segment }) => ({
      id: `subnet-${id}`,
      name,
      href: `/subnets/${netuid}${segment}`,
    })),
    pathname,
  );
}

const CHAIN_PAGES = [
  { id: "chain-overview", name: "Overview", href: "/chain" },
  { id: "chain-economics", name: "Economics", href: "/chain/economics" },
  { id: "chain-blocks", name: "Blocks", href: "/chain/blocks" },
  { id: "chain-extrinsics", name: "Extrinsics", href: "/chain/extrinsics" },
  { id: "chain-events", name: "Events", href: "/chain/events" },
  { id: "chain-runtime", name: "Runtime", href: "/chain/runtime" },
] as const;

export function chainNav(pathname: string): FamilyNavItem[] {
  return withCurrent(CHAIN_PAGES, pathname);
}
