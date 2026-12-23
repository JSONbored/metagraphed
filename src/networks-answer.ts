import { CHAIN_HISTORY_OFF_MAINNET_ROUTE_PATHS } from "./chain-history-routes.ts";
import { API_ROUTES, isMainnetOnlyRouteTemplate } from "./contracts.ts";
import { LIVE_CHAIN_ROUTE_PATHS } from "./live-chain-routes.ts";
import { NETWORK_PUBLISHED_ARTIFACT_PATHS } from "./network-artifacts.ts";
import { buildNetworksPayload } from "./network-capabilities.ts";
import {
  CHAIN_CORE_TABLE_ROUTE_PATHS,
  PROJECTION_ROUTE_PATHS,
} from "./projection-routes.ts";

// Multi-network addressing (cosmos.directory-style). The friendly URL/UI segment
// (mainnet/testnet/local) maps to the chain-accurate value the data carries
// (finney/test/local) and to the R2 key prefix for non-default networks. Mainnet
// is the default: bare /api/v1/... and /metagraph/... resolve to it unprefixed,
// so every pre-network URL keeps working byte-for-byte. The chain names finney/
// test are accepted as aliases.
export const NETWORKS = {
  mainnet: { id: "mainnet", chain: "finney", prefix: "", isDefault: true },
  finney: { id: "mainnet", chain: "finney", prefix: "", isDefault: true },
  testnet: {
    id: "testnet",
    chain: "test",
    prefix: "testnet",
    isDefault: false,
  },
  test: { id: "testnet", chain: "test", prefix: "testnet", isDefault: false },
  local: { id: "local", chain: "local", prefix: "local", isDefault: false },
};

/**
 * GET /api/v1/networks, for REST, GraphQL and MCP alike. The MCP tool once
 * listed fewer servable routes than the router, so it told an agent that
 * testnet served less than it does (#14194).
 */
export function answerNetworks() {
  return buildNetworksPayload({
    routes: API_ROUTES,
    networks: NETWORKS,
    isMainnetOnly: isMainnetOnlyRouteTemplate,
    publishedArtifacts: NETWORK_PUBLISHED_ARTIFACT_PATHS,
    nonArtifactRoutes: [
      ...LIVE_CHAIN_ROUTE_PATHS,
      ...CHAIN_HISTORY_OFF_MAINNET_ROUTE_PATHS,
      ...PROJECTION_ROUTE_PATHS,
      ...CHAIN_CORE_TABLE_ROUTE_PATHS,
    ],
  });
}
