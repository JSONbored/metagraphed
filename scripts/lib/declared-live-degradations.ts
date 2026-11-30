// PRODUCTION DEGRADATION CONTRACT (#13146, #13159 — declared 2026-11-15).
//
// THIS LIST IS A CONTRACT, NOT A SKIP. smoke:live enforces it exactly:
// a declared route MUST answer 503 with precisely the declared error code —
// a 200 fails the publish as a STALE DECLARATION (remove the row), any other
// status/code fails as a new defect, and every route NOT listed here still
// fails the publish on any non-200.
//
// The history rows declared while the lakehouse tier starved have all expired:
// the chain core answers every block, extrinsic, event and account read
// wherever it holds the block (#13361), and each of those routes answered 200
// across the 2026-11-30 publishes, tripping the stale-declaration check.
export const DECLARED_LIVE_DEGRADATIONS: ReadonlyMap<string, string> = new Map([
  // Declared 2026-11-27: the fleet deployment has no inference model yet
  // (provider "unconfigured"), so semantic search answers 503 ai_unavailable.
  // Expires when a model is configured: a 200 fails the publish as stale.
  ["/api/v1/search/semantic", "ai_unavailable"],
]);

// Routes the fleet backfill is ACTIVELY converging: they oscillate between
// recovered (200) and their declared degradation as backfill waves land --
// observed on /api/v1/extrinsics across the 02:4xZ-05:1xZ publishes
// (200, then 503, then 200 within single runs). Neither a plain-200 pin nor
// a declared-503 row can hold an oscillating truth, so these pass on EITHER
// exactly -- any other status or error code still fails the publish. Rows
// here are removed when the route holds 200 across a full day of publishes,
// and the whole file dies at cutover.
export const CONVERGING_LIVE_ROUTES: ReadonlyMap<string, string> = new Map([
  ["/api/v1/extrinsics", "history_unavailable"],
  // The Sudo call table left the declared list on 2026-11-30 after answering
  // 200 (20:5xZ, 22:09Z), then answered 503 history_unavailable again from
  // 22:25Z: the extrinsics feed filtered to one module, still flipping as the
  // chain core takes the reads over. A day of 200s removes the row.
  ["/api/v1/sudo", "history_unavailable"],
  // The block feed's newest page is the chain core's once reads route past an
  // unanswerable retained copy (resolveReadBlocksSeam): 503 until the fleet
  // runs that change, 200 after. A day of 200s removes the row.
  ["/api/v1/blocks", "history_unavailable"],
  // The account feeds answer from the chain core's window once the fleet runs
  // it: a short page reaching below the floor is answered and labelled
  // degraded, and a windowed aggregate inside the window is answered whole
  // (src/chain-core-account-feed.ts). 503 until then, and an aggregate
  // reaching past the window still declines, so each passes on either until
  // it holds 200 for a day.
  ["/api/v1/accounts/{ss58}/counterparties", "history_unavailable"],
  ["/api/v1/accounts/{ss58}/events", "history_unavailable"],
  ["/api/v1/accounts/{ss58}/extrinsics", "history_unavailable"],
  ["/api/v1/accounts/{ss58}/history", "history_unavailable"],
  ["/api/v1/accounts/{ss58}/prometheus", "history_unavailable"],
  ["/api/v1/accounts/{ss58}/registrations", "history_unavailable"],
  ["/api/v1/accounts/{ss58}/serving", "history_unavailable"],
  ["/api/v1/accounts/{ss58}/stake-flow", "history_unavailable"],
  ["/api/v1/accounts/{ss58}/stake-moves", "history_unavailable"],
  ["/api/v1/accounts/{ss58}/transfers", "history_unavailable"],
]);
