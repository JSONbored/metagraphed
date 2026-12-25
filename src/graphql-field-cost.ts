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
  account_performance: "/api/v1/accounts/{ss58}/performance",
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
  // Both read every subnet the caller names from the epoch and market history.
  delegation_returns: "/api/v1/chain/stake-flow",
  extrinsic: "/api/v1/extrinsics",
  extrinsics: "/api/v1/extrinsics",
  // ai (25): one embedding call.
  semantic_search: "/api/v1/search/semantic",
  subnet_conviction: "/api/v1/subnets/1/conviction",
  // Every epoch of the window, unnested by UID.
  subnet_emission_recipients: "/api/v1/subnets/1/emission-recipients",
  subnet_lease: "/api/v1/subnets/1/lease",
  // The uncached owner projection reads the registration's stake flow.
  subnet_owner_cut: "/api/v1/subnets/1/stake-flow",
  subnet_ownership_history: "/api/v1/subnets/1/ownership-history",
  subnet_screener: "/api/v1/chain/stake-flow",
  subnet_stake_flow: "/api/v1/subnets/1/stake-flow",
  watchlist_changes: "/api/v1/chain/watchlist-changes",
};

/**
 * Default-priced fields whose REST route still spends the caller's data
 * budget, because every request reads PostgreSQL. A document selecting one is
 * charged as that route is, one unit a selection.
 */
export const GRAPHQL_METERED_FIELDS: ReadonlySet<string> = new Set([
  // One statement over as many as 25 accounts, as its REST route admits it.
  "account_balances",
  "basket_coverage",
  "basket_returns",
  "chain_concentration_subnets",
  "chain_insider_scores",
  "feed",
  "subnet_baskets",
  "subnet_collateral",
  "subnet_insider_score",
  "subnet_insider_score_history",
  "subnet_insider_signals",
  "subnet_weight_commits",
  "validator_basket_history",
]);

/** What one selection of this field spends. Unknown -> nothing extra. */
export function graphqlFieldCostUnits(name: string): number {
  const path = GRAPHQL_FIELD_COST_PATHS[name];
  if (path) return routeCost(path).weight;
  return GRAPHQL_METERED_FIELDS.has(name) ? DEFAULT_ROUTE_COST_WEIGHT : 0;
}

/** The most selections one document's pricing visits, each fragment once.
 * Every visited selection is at least four bytes (`...a`), so the 16 KiB
 * query limit alone admits about 4,000: the budget sits well under that,
 * where a document can reach it, and well over any real one, which the
 * complexity limit holds to 50 priced fields. */
export const GRAPHQL_COST_VISIT_BUDGET = 1024;

/**
 * What one document spends in total: each priced root field's weight for every
 * time an operation selects it, so aliasing one costly field ten times costs
 * ten times, or 0 when it selects none. Only root fields are
 * priced, since a nested field of the same name is not the same read; a root
 * selection inside a fragment, spread or inline, is still a root selection.
 *
 * Each fragment is priced once and its price reused at every spread, as
 * src/graphql-limits.ts's selectionComplexity counts it, so a chain of
 * fragments each spreading the next twice is priced in time linear in the
 * document, not exponential; `seen` only stops a cycle on the current path.
 * The selections visited are bounded too (GRAPHQL_COST_VISIT_BUDGET): a
 * document past it is not priced at all, and null says the caller must
 * refuse it, never run it for free.
 */
export function graphqlCostUnits(document: DocumentNode): number | null {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions)
    if (definition.kind === Kind.FRAGMENT_DEFINITION)
      fragments.set(definition.name.value, definition);
  const memo = new Map<string, number>();
  const seen = new Set<string>();
  let visits = 0;
  const price = (selections: readonly SelectionNode[]): number | null => {
    let units = 0;
    for (const selection of selections) {
      if (++visits > GRAPHQL_COST_VISIT_BUDGET) return null;
      let spent: number | null;
      if (selection.kind === Kind.FIELD) {
        spent = graphqlFieldCostUnits(selection.name.value);
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        spent = price(selection.selectionSet.selections);
      } else {
        const name = selection.name.value;
        const fragment = fragments.get(name);
        if (!fragment || seen.has(name)) continue;
        spent = memo.get(name) ?? null;
        if (spent === null) {
          seen.add(name);
          spent = price(fragment.selectionSet.selections);
          seen.delete(name);
          if (spent !== null) memo.set(name, spent);
        }
      }
      if (spent === null) return null;
      units += spent;
    }
    return units;
  };
  let priced = 0;
  for (const definition of document.definitions)
    if (definition.kind === Kind.OPERATION_DEFINITION) {
      const units = price(definition.selectionSet.selections);
      if (units === null) return null;
      priced += units;
    }
  return priced;
}
