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
//
// Semantic search's ai_unavailable row expired on 2026-12-02: the fleet's
// model service answers it (200 with nomic-embed-text rankings).
export const DECLARED_LIVE_DEGRADATIONS: ReadonlyMap<string, string> = new Map(
  [],
);

// Routes the fleet backfill is ACTIVELY converging: they oscillate between
// recovered (200) and their declared degradation as backfill waves land --
// observed on /api/v1/extrinsics across the 02:4xZ-05:1xZ publishes
// (200, then 503, then 200 within single runs). Neither a plain-200 pin nor
// a declared-503 row can hold an oscillating truth, so these pass on EITHER
// exactly -- any other status or error code still fails the publish. Rows
// here are removed when the route holds 200 across a full day of publishes,
// and the whole file dies at cutover.
export const CONVERGING_LIVE_ROUTES: ReadonlyMap<string, string> = new Map([
  // The block and extrinsic feeds, and the account events, extrinsics,
  // transfers, registrations, serving, stake-flow and stake-moves routes,
  // left this list on 2026-12-02: each answered 200 with rows and a non-null
  // generated_at for a real account. The account feeds answer from the chain
  // core's window: a short page reaching below the floor is answered and
  // labelled degraded, and a windowed aggregate inside the window is answered
  // whole (src/chain-core-account-feed.ts), while an aggregate reaching past
  // the window still declines. The three below did not yet show that live --
  // counterparties and history answered rows with no freshness stamp, and
  // prometheus answered no rows for any account probed -- so each passes on
  // either until it holds 200 for a day.
  ["/api/v1/accounts/{ss58}/counterparties", "history_unavailable"],
  ["/api/v1/accounts/{ss58}/history", "history_unavailable"],
  ["/api/v1/accounts/{ss58}/prometheus", "history_unavailable"],
]);
