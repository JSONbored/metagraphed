import {
  CHAIN_HISTORY_ROUTE_PATHS,
  CHAIN_HISTORY_SERVED_OFF_MAINNET,
} from "../../../../../src/chain-history-routes.ts";
import { apiFetch, ApiError, buildUrl } from "./client";
import { getNetwork, getNetworkPrefix } from "./config";

/** The router's own parameter shapes (workers/config.ts): a block ref is a
 * number or a 0x block hash, an extrinsic a 0x hash or block-index pair. Narrower than "any
 * segment" on purpose: `/api/v1/blocks/summary` is a projection route that is
 * served off mainnet. */
const PARAMETER: Record<string, string> = {
  "{ref}": "(?:\\d+|0x[0-9a-fA-F]{64})",
  "{hash}": "(?:0x[0-9a-fA-F]{64}|\\d+-\\d+)",
};

/**
 * The API's chain-history routes as anchored path patterns, from the API's own
 * template list (src/chain-history-routes.ts), so the UI cannot name a set the
 * router does not. A template with a parameter this table does not know
 * matches nothing rather than every segment.
 */
const CHAIN_HISTORY_PATTERNS: readonly RegExp[] = CHAIN_HISTORY_ROUTE_PATHS.map(
  (template) =>
    new RegExp(`^${template.replace(/\{[^/]+\}/g, (name) => PARAMETER[name] ?? "(?!)")}$`),
);

/**
 * Whether a bare `/api/v1/...` path asks for chain history a network other
 * than mainnet is not served.
 *
 * Chain history is mainnet-only while no other network is ingested
 * (CHAIN_HISTORY_SERVED_OFF_MAINNET), and the API answers it there with the
 * network-partition 404. The UI does not issue that request at all: the
 * query layer raises the same `not_found` error with the network set
 * (refuseUnservedChainHistory), which ErrorState renders as the "not on this
 * network" notice. Kept out of apiFetch so the global entry does not carry the
 * route table.
 */
export function chainHistoryUnservedOffMainnet(path: string): boolean {
  if (CHAIN_HISTORY_SERVED_OFF_MAINNET) return false;
  return CHAIN_HISTORY_PATTERNS.some((pattern) => pattern.test(path));
}

/** Throw the API's network-partition `not_found` for chain history the
 * selected network is not served, before any request; otherwise return. */
export function refuseUnservedChainHistory(path: string): void {
  if (getNetworkPrefix() === "" || !chainHistoryUnservedOffMainnet(path)) return;
  const network = getNetwork().id;
  throw new ApiError(`${path} is only available on mainnet, not the ${network} network.`, {
    status: 404,
    code: "not_found",
    url: buildUrl(path),
    network,
  });
}

/** apiFetch for a chain-history route: refused before the request where the
 * selected network is not served chain history (chain-history-network.ts). */
export function chainHistoryFetch<T>(path: string, opts?: Parameters<typeof apiFetch>[1]) {
  refuseUnservedChainHistory(path);
  return apiFetch<T>(path, opts);
}
