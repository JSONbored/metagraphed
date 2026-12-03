import {
  type ChainNetworkId,
  DEFAULT_CHAIN_NETWORK,
  INGESTED_CHAIN_NETWORKS,
} from "./chain-network.ts";

/**
 * Route templates answered from the chain-history lakehouse rather than from a
 * published artifact (#8700).
 *
 * The sibling of `src/live-chain-routes.ts`, and separate from it on purpose.
 * Both are "served on a network without publishing an artifact", which is what
 * the capability matrix needs to know — but they are served that way for
 * different reasons, and the difference decides what happens when a network is
 * added:
 *
 *   live-chain    reads chain STATE at request time. Works on any chain running
 *                 a compatible runtime, the moment an endpoint exists.
 *   chain-history reads DECODED history from that network's Iceberg namespace.
 *                 Works only where a decode lane has actually run.
 *
 * So a third network would get the live routes immediately and these only once
 * its lane is filling `chain_<network>`. Collapsing them into one list would
 * lose exactly that distinction and invite opening these before their data
 * exists — which #8700's own rule forbids, because a route returning `[]`
 * forever reads as broken rather than unsupported.
 *
 * DERIVED, NOT TRUSTED, the same as its sibling: this list is not the authority
 * on what the router does. `dispatchChainHistoryRoute` in workers/api.ts is,
 * and tests/chain-history-networks.test.ts holds the two together.
 *
 * Testnet's lane was its lakehouse decode lane, which retired with the
 * lakehouse; nothing ingests testnet since (INGESTED_CHAIN_NETWORKS in
 * src/chain-network.ts). Served there, every one of these routes could only
 * answer 503 `history_unavailable`, which tells a caller to retry for data no
 * lane will ever write. So they are served off mainnet exactly while a network
 * other than mainnet is ingested, and are otherwise mainnet-only: the
 * documented 404 `not_found` naming mainnet, and absent from the capability
 * matrix, the OpenAPI network twins and the GraphQL `network` arguments, all of
 * which derive from that one predicate.
 */
export const CHAIN_HISTORY_ROUTE_PATHS: readonly string[] = [
  "/api/v1/blocks",
  "/api/v1/blocks/{ref}",
  "/api/v1/blocks/{ref}/chain-events",
  "/api/v1/blocks/{ref}/events",
  "/api/v1/blocks/{ref}/extrinsics",
  "/api/v1/chain-events",
  "/api/v1/chain-events/stats",
  // The paid export tier (#11600) reads the same per-network Iceberg namespace
  // its free twin does, through the same reader, so it is served wherever that
  // network's decode lane has run -- and belongs here rather than in
  // live-chain-routes for exactly the reason this file's header gives.
  "/api/v1/export/chain-events",
  "/api/v1/extrinsics",
  "/api/v1/extrinsics/{hash}",
];

export const CHAIN_HISTORY_ROUTE_SET: ReadonlySet<string> = new Set(
  CHAIN_HISTORY_ROUTE_PATHS,
);

/** Whether a route template is answered from decoded chain history. */
export function isChainHistoryRouteTemplate(path: string): boolean {
  return CHAIN_HISTORY_ROUTE_SET.has(path);
}

/** Whether any network in `ingested` is not mainnet, so has chain history to
 * serve off mainnet. A network joins INGESTED_CHAIN_NETWORKS in the change
 * that gives the chain core a way to write it, and these routes open there
 * with it. */
export function servesChainHistoryOffMainnet(
  ingested: readonly ChainNetworkId[],
): boolean {
  return ingested.some((network) => network !== DEFAULT_CHAIN_NETWORK);
}

export const CHAIN_HISTORY_SERVED_OFF_MAINNET: boolean =
  servesChainHistoryOffMainnet(INGESTED_CHAIN_NETWORKS);

/** The chain-history templates a network other than mainnet is served (all
 * of them once one is ingested, none before), and the ones that are
 * mainnet-only (the complement). */
export function chainHistoryRoutesByReach(servedOffMainnet: boolean): {
  offMainnet: readonly string[];
  mainnetOnly: readonly string[];
} {
  return servedOffMainnet
    ? { offMainnet: CHAIN_HISTORY_ROUTE_PATHS, mainnetOnly: [] }
    : { offMainnet: [], mainnetOnly: CHAIN_HISTORY_ROUTE_PATHS };
}

const REACH = chainHistoryRoutesByReach(CHAIN_HISTORY_SERVED_OFF_MAINNET);

/** Read by the capability matrix and the route-declaration tests. */
export const CHAIN_HISTORY_OFF_MAINNET_ROUTE_PATHS: readonly string[] =
  REACH.offMainnet;

/** Read by MAINNET_ONLY_ROUTE_PATHS (src/contracts.ts). */
export const CHAIN_HISTORY_MAINNET_ONLY_ROUTE_PATHS: readonly string[] =
  REACH.mainnetOnly;
