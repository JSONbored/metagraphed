import { notFound } from "@tanstack/react-router";
import { entityNotFoundMeta, isNotFoundMatch } from "./entity-not-found-meta";

/** Subnet pages share these functions in the initial route bundle. */
export function parseSubnetParams({ netuid }: { netuid: string }) {
  const n = Number(netuid);
  if (!Number.isInteger(n) || n < 0) throw notFound();
  return { netuid: n };
}

export function stringifySubnetParams({ netuid }: { netuid: number }) {
  return { netuid: String(netuid) };
}

export function subnetPageMeta(
  netuid: unknown,
  match: unknown,
  title: string,
  description: string,
) {
  if (isNotFoundMatch(match) || !Number.isInteger(Number(netuid))) {
    return entityNotFoundMeta("Subnet", "This subnet identifier is not a valid netuid.");
  }
  return {
    meta: [
      { title },
      { name: "description", content: description },
      { property: "og:title", content: title },
      { property: "og:description", content: description },
    ],
  };
}
