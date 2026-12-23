// Route-family cost weights for quota accounting (#8608).
//
// A daily quota that counts every request as 1 treats a cached artifact read
// the same as a deep-history Postgres scan or an LLM call. Routes bound by
// fixed operator capacity (deep history, bulk archive) cost more than metered
// edge routes, so a flat count misstates them.
//
// So a quota unit is a COST unit, not a request. The families and their
// ordering follow the four cost shapes (ADR 0022); the magnitudes are
// deliberately small integers rather than false precision.
//
// #8597 makes real per-family usage queryable. These weights encode the SHAPE
// (which family is dearer than which, and roughly by how much), not a
// measurement. Retune the numbers when #8597 produces data; the shape is
// unlikely to move.
export const DEFAULT_ROUTE_COST_WEIGHT = 1;

export interface RouteCostFamily {
  /** ADR 0022 cost-shape name. */
  family: string;
  weight: number;
  /**
   * Matched against the request pathname, in order.
   *
   * Families end at a PATH-SEGMENT boundary -- `(?=[/?]|$)`, not `\b`. `\b`
   * treats a hyphen as a boundary, so `/subnets/18/lease-terms` matched the
   * `lease` family and would have been billed 5 units as a deep-history scan.
   * Any hyphenated sibling of a listed route had the same problem.
   */
  test: RegExp;
}

export const ROUTE_COST_WEIGHTS: RouteCostFamily[] = [
  {
    // The one route family with a real, immediate per-call cost; already
    // carries the tightest limiter in the codebase (AI_RATE_LIMITER, 20/60s).
    family: "ai",
    weight: 25,
    test: /^\/(api\/v1\/)?(ask|search\/semantic)(?=[/?]|$)/,
  },
  {
    // The EXPORT family (#11600): one call that returns what a paginated read
    // returns in fifty, over a window the free tier does not offer.
    //
    // Weight 60 because that is roughly what it costs. A paginated
    // deep-history read is 5 and bounded by its page size; an export is
    // bounded only by the cap it declares, and the lakehouse bills per byte
    // SCANNED, not per row returned -- an unpruned predicate reads the table.
    // Pricing it as twelve deep-history calls is the conservative direction:
    // the alternative is a number that stops describing what it charges for
    // the first time somebody widens the window.
    //
    // MUST sort before `deep-history`: /api/v1/export/chain-events would
    // otherwise match that family's pattern and be priced at a twelfth.
    family: "export",
    weight: 60,
    test: /^\/api\/v1\/export\/[a-z-]+(?=[/?]|$)/,
  },
  {
    // Storage and egress: the one family whose cost scales with bandwidth.
    family: "archive",
    weight: 10,
    test: /^\/(datasets|metagraph\/history)(?=[/?]|$)/,
  },
  {
    // Bound by fixed database capacity: a heavy caller's cost here is
    // connection-pool contention crowding out other callers. Exactly the
    // families #8386 tiered first.
    family: "deep-history",
    weight: 5,
    test: /^\/api\/v1\/(chain-events|chain\/(stake-flow|watchlist-changes)|accounts\/[^/]+\/(events|history|transfers|positions|performance)|subnets\/\d+\/(ownership-history|conviction|lease|stake-flow|emission-recipients)|extrinsics|blocks)(?=[/?]|$)/,
  },
  {
    // Metered edge reads with near-zero marginal cost: a cache hit costs the
    // same regardless of who's asking. The default, and the overwhelming
    // majority.
    family: "edge",
    weight: DEFAULT_ROUTE_COST_WEIGHT,
    test: /^\//,
  },
];

/**
 * What one export debits from an ANONYMOUS client's minute of data requests.
 *
 * The family's weight is that whole minute (60 of 60), so a client that had
 * made any other data request in the last minute could never export. This still
 * admits one export a minute, never two, and leaves room for ordinary reads
 * beside it (#14231). Keys keep paying the full weight, on both budgets.
 */
export const ANONYMOUS_EXPORT_MINUTE_COST = 40;

/** The cost family a pathname belongs to, and what one call against it spends. */
export function routeCost(pathname: string): {
  family: string;
  weight: number;
} {
  for (const entry of ROUTE_COST_WEIGHTS) {
    if (entry.test.test(pathname)) {
      return { family: entry.family, weight: entry.weight };
    }
  }
  return { family: "edge", weight: DEFAULT_ROUTE_COST_WEIGHT };
}
