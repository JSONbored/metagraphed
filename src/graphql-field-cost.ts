// What one GraphQL request SPENDS against its caller's limits.
//
// Every GraphQL request is POST /api/v1/graphql, which matches no cost family
// until the `edge` catch-all, so a document reading a window's stake flow from
// the account index cost the same as one reading a cached artifact, and only
// the per-IP request limiter stood in front of it. The REST routes and MCP
// tools for the same work are priced by family (src/route-cost-weights.ts,
// src/mcp-tool-cost.ts); this prices a document's fields the same way.
//
// THE SAME DISCIPLINE AS MCP_TOOL_COST_PATHS. A field maps to a REST path in
// its cost family, which `routeCost` then prices, and the table lists only the
// fields that are not default-priced. tests/graphql-field-cost.test.ts holds
// every entry to a field the schema has and to a non-default family.

import type {
  DocumentNode,
  FragmentDefinitionNode,
  SelectionNode,
} from "graphql";
import { Kind } from "graphql";
import { DEFAULT_ROUTE_COST_WEIGHT, routeCost } from "./route-cost-weights.ts";

/**
 * Query field -> a REST path in the SAME cost family. Paths are
 * representative, not routed: a concrete netuid or ref stands in where the
 * family's pattern needs one.
 */
export const GRAPHQL_FIELD_COST_PATHS: Record<string, string> = {
  // deep-history (5): request-time aggregates and scans of the chain core.
  account_events: "/api/v1/accounts/{ss58}/events",
  account_history: "/api/v1/accounts/{ss58}/history",
  account_positions: "/api/v1/accounts/{ss58}/positions",
  account_transfers: "/api/v1/accounts/{ss58}/transfers",
  block: "/api/v1/blocks",
  block_chain_events: "/api/v1/blocks/{block_number}/chain-events",
  block_events: "/api/v1/blocks/{ref}/events",
  block_extrinsics: "/api/v1/blocks/{ref}/extrinsics",
  blocks: "/api/v1/blocks",
  chain_events: "/api/v1/chain-events",
  chain_events_stats: "/api/v1/chain-events/stats",
  chain_stake_flow: "/api/v1/chain/stake-flow",
  extrinsic: "/api/v1/extrinsics",
  extrinsics: "/api/v1/extrinsics",
  subnet_conviction: "/api/v1/subnets/1/conviction",
  subnet_lease: "/api/v1/subnets/1/lease",
  subnet_ownership_history: "/api/v1/subnets/1/ownership-history",
  subnet_stake_flow: "/api/v1/subnets/1/stake-flow",
};

/** What one selection of this field spends. Unknown -> nothing extra. */
export function graphqlFieldCostUnits(name: string): number {
  const path = GRAPHQL_FIELD_COST_PATHS[name];
  return path ? routeCost(path).weight : 0;
}

/**
 * What one document spends in total: each priced root field's weight for every
 * time an operation selects it, so aliasing one costly field ten times costs
 * ten times, or the default when it selects none. Only root fields are
 * priced, since a nested field of the same name is not the same read; a root
 * selection inside a fragment, spread or inline, is still a root selection.
 */
export function graphqlCostUnits(document: DocumentNode): number {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions)
    if (definition.kind === Kind.FRAGMENT_DEFINITION)
      fragments.set(definition.name.value, definition);
  const seen = new Set<string>();
  const price = (selections: readonly SelectionNode[]): number => {
    let units = 0;
    for (const selection of selections) {
      if (selection.kind === Kind.FIELD) {
        units += graphqlFieldCostUnits(selection.name.value);
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        units += price(selection.selectionSet.selections);
      } else {
        const name = selection.name.value;
        const fragment = fragments.get(name);
        if (!fragment || seen.has(name)) continue;
        seen.add(name);
        units += price(fragment.selectionSet.selections);
        seen.delete(name);
      }
    }
    return units;
  };
  let priced = 0;
  for (const definition of document.definitions)
    if (definition.kind === Kind.OPERATION_DEFINITION)
      priced += price(definition.selectionSet.selections);
  return priced > 0 ? priced : DEFAULT_ROUTE_COST_WEIGHT;
}
