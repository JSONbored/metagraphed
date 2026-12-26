// Module-scope configuration constants for the API Worker — pure literals,
// regexes, and lookup sets with no runtime dependencies. Extracted from
// workers/api.ts (issue #510, de-monolith) so handlers can share them without
// the entry file owning every constant. Import-free by design: this module must
// stay a leaf so api.ts and any future request-handler module can depend on it
// without cycles.
//
// The one import is `src/route-limits.ts`, which is itself import-free — the
// leaf that owns every per-route bound, including the window families these
// three names re-export (#10218). Re-exported rather than moved so the ~20
// existing import sites keep working, the same arrangement the per-route page
// ceilings already use.
export {
  ANALYTICS_WINDOW_DAYS,
  ANALYTICS_WINDOWS,
  DEFAULT_ANALYTICS_WINDOW,
  DEFAULT_UPTIME_WINDOW,
  UPTIME_WINDOW_DAYS,
  UPTIME_WINDOWS,
} from "../src/route-limits.ts";

// Cron schedule strings (must match wrangler.jsonc `triggers.crons`). The hourly
// trigger prunes the D1 time-series; every other trigger runs the 15-minute
// probe. The former fast (*/3) staged-batch-drain trigger (#1346 Option A,
// EVENTS_LOAD_CRON) is retired: its last consumer (loadStagedAccountIdentity)
// was removed once refresh-account-identity moved to a direct-to-Postgres sync.
export const HEALTH_PRUNE_CRON = "0 * * * *";
// Daily embedding-sync trigger (Worker-runtime, since CI has no AI bindings).
// Distinct minute (odd) so it never collides with the 15-minute probe or the
// top-of-hour prune. Must match a wrangler.jsonc `triggers.crons` entry.
export const EMBEDDING_SYNC_CRON = "37 3 * * *";
// #8611: daily per-key abuse scan. Daily rather than hourly because every
// signal is an aggregate over whole days -- sustained ceiling-riding needs a
// multi-day run to fire at all -- so a tighter cadence would re-report the same
// standing set of accounts and train whoever watches the ops channel to ignore
// it. Offset from the other daily crons so they do not contend for the same
// Postgres pool.
export const ABUSE_SCAN_CRON = "53 4 * * *";
// #8702: runtime upgrade radar. Twice hourly, on odd minutes that collide with
// nothing else above. The cadence is set by the GitHub side, not the chain
// side: the Worker holds no GITHUB_TOKEN, so its API calls are unauthenticated
// against a 60/hour per-IP limit on Cloudflare's shared egress. Capturing on a
// fixed schedule pins us at 4 calls/hour no matter how much traffic the radar
// route sees, which a request-path fetch could never guarantee. Two ticks an
// hour is still far inside the upstream's 2-3 day release cadence and the
// days-scale testnet soak this exists to catch.
export const UPGRADE_RADAR_CRON = "7,37 * * * *";
// Daily github-signals capture (#233 pattern), moved off the retired
// sync-github-signals.yml GitHub Actions workflow (which regenerated the
// committed registry/generated/github-signals.json via an auto-merged bot PR)
// onto this Worker-native cron writing the R2 store directly -- see
// src/github-signals-sync.ts's header for the full lane provenance. Keeps the
// workflow's historical 06:20 UTC cadence (daily: releases are a day-scale
// signal; subnet repos publish a few a week at most), on a minute/hour pair
// that collides with none of the crons above. Must match a wrangler.jsonc
// `triggers.crons` entry.
export const GITHUB_SIGNALS_SYNC_CRON = "20 6 * * *";
// Daily link-rot sweep over the registry's reference URLs (surface source_urls,
// provider URLs, and the surface kinds the health prober deliberately skips) --
// see src/link-status-sync.ts's header for the populations and the subrequest
// budget. 07:35 is deliberately AFTER github-signals at 06:20: both lanes want
// the same GITHUB_SIGNALS_TOKEN rate-limit budget, and spacing them by an hour
// keeps a slow signals capture from colliding with this one. Daily because a
// docs link rots on a scale of weeks, not minutes. Must match a wrangler.jsonc
// `triggers.crons` entry.
export const LINK_STATUS_SYNC_CRON = "35 7 * * *";
// Raw chain capture (extrinsics/events bytes -> R2), EVERY MINUTE.
//
// It was */5, and the cadence is the whole reason the lane under-performed its
// own budget. `pacedLaneBudget` derives the tick from this interval, so at */5 a
// tick was sized to spend ~4 minutes reading -- and a Worker invocation does not
// reliably live that long. Measured against production 2026-08-16: the watermark
// advanced ~35 blocks per tick against a budget of 53, in exact multiples of the
// flush chunk, which is the signature of an invocation killed partway with its
// banked chunks kept. The lane was using 27 of its 100 RPC calls/minute: the
// rate ceiling was never the constraint, the invocation lifetime was.
//
// At */1 the same derivation yields ~10 blocks over ~45 s -- comfortably inside
// one invocation, so ticks COMPLETE instead of being truncated. The sustained
// rate rises (7.5 -> ~10 blocks/min measured against a chain producing 5) purely
// by not throwing away the tail of every tick, and the per-minute RPC spend is
// unchanged because the budget is derived per minute either way.
//
// The paired budget tests hold at this cadence and are written against
// `cronStepMinutes` rather than a literal, so they move with it: a tick still
// finishes inside its interval (45 s < 60 s) and still out-runs the chain
// (600 blocks/h against 300). See src/raw-chain-capture.ts for the no-gap
// guarantee itself.
export const RAW_CAPTURE_CRON = "*/1 * * * *";

/**
 * metagraphed's own uptime probe (#9836).
 *
 * EVERY FIVE MINUTES, which is what the published series can honestly claim.
 * The frozen history this replaces was written at one check a minute (1,440 a
 * day), and matching that would mean 288 Worker invocations an hour to resolve
 * a verdict nobody reads faster than they load a page. At 5 minutes a day holds
 * 288 checks, so a single failed probe moves the day's uptime_ratio by 0.35% --
 * fine-grained enough that a real outage is visible in the ratio, coarse enough
 * that one edge blip does not read as an incident.
 *
 * The daily rows this writes are NOT comparable in `checks` to the pre-2026-08-02
 * ones, and must not be: they are a count of probes taken, and the cadence
 * changed. `uptime_ratio` is the comparable field, which is why that is the one
 * the endpoint publishes.
 *
 * Minute 3 of each 5 is free of every other lane on this Worker.
 */
export const SELF_HEALTH_PROBE_CRON =
  "3,8,13,18,23,28,33,38,43,48,53,58 * * * *";

/**
 * The registration-cost capture lane (#9402).
 *
 * Minutes 1/16/31/46 -- the ONLY 15-minute grid left that collides with none of the
 * crons in this file and stays off the 5-minute raw-capture and 15-minute probe grids
 * (computed from the trigger list, not guessed).
 *
 * One tick is a single state_queryStorageAt covering every subnet plus one batched D1
 * write, so it is cheap. The cadence is chosen for RESOLUTION rather than cost: burn
 * moves within minutes during a registration burst -- which is why the live route
 * caches for only 120s -- so an hourly sample would miss exactly the events the
 * series exists to show.
 */
export const SUBNET_BURN_CAPTURE_CRON = "1,16,31,46 * * * *";

/** #10715: ONE producer heartbeat for every queue-backed lane.
 *
 * Replaces three per-lane crons -- the attribution sweep, the origin
 * reachability check and the revenue probe -- which between them did no work:
 * each read a list and enqueued it. Three clocks for three enqueues cost three
 * minutes of a 60-minute grid that was already 97% full, and gave three chances
 * for the literal-string dispatch to collide. It did once, with
 * EMISSION_DRIFT_CHECK_CRON, caught only by a uniqueness test.
 *
 * A new lane joins LANE_PRODUCERS, not this grid. That is the property worth
 * having: the next lane needs no minute at all.
 *
 * Minute 26 was one of only two still free; retiring the others returned 17, 24
 * and 56 to the pool. Recomputed from the full trigger list 2026-08-15,
 * accounting for the `*\/5` and `*\/15` expressions that the earlier count
 * missed: 17, 24 and 56 are the ONLY free every-hour minutes.
 *
 * WHAT EACH RETIRED LANE'S CADENCE WAS FOR, since the comments that carried this
 * outlived their constants and were describing minutes nobody owns any more:
 *   - revenue-probe: hourly for CITIZENSHIP, not freshness. These are a small
 *     team's billing endpoints. SN64's `daily_revenue_summary` restates the
 *     current day all day, so an hourly pass settles each day's final value
 *     where a daily snapshot would freeze whatever it read mid-afternoon.
 *   - attribution-sweep: hourly with a SLICE. 129 subnets x up to 8 sources is
 *     ~1000 outbound requests, which is not a tick; the lane takes the eight
 *     least-recently-swept, so a full pass lands inside a day and never bursts.
 *   - origin-reachability: hourly with a SLICE. 277 origins x up to 3 samples is
 *     ~800 requests, already down from the ~2700 a per-surface pass would cost.
 */
export const LANE_HEARTBEAT_CRON = "26 * * * *";

/**
 * The rest of the heartbeat grid (#10709), spending the minutes the retired
 * per-lane crons gave back.
 *
 * A SECOND EXPRESSION RATHER THAN A WIDER FIRST ONE, deliberately. Dispatch
 * compares the literal string, so editing LANE_HEARTBEAT_CRON to
 * "17,26,56 * * * *" replaces the expression the account has registered. If the
 * code reaches production before the schedule does, it matches nothing, the
 * heartbeat stops dead, and every queue-backed lane goes silent -- precisely the
 * failure #10709 exists to remove. Appending needs no ordering assumption at
 * all: until the new trigger is applied it simply never fires, and minute 26
 * carries the lanes exactly as it does today.
 *
 * ON WHETHER A DEPLOY APPLIES TRIGGERS -- MEASURE, DO NOT ASSUME. This file
 * previously asserted that Workers Builds ships code without applying cron
 * triggers. That is NOT true of this Worker: #11362's merge deployed
 * 7c354652a at 17:40:17Z and Cloudflare's schedules API shows "17,56 * * * *"
 * with created_on 17:40:19Z, two seconds later, with no `wrangler triggers
 * deploy` run by hand. The same day, every schedule's modified_on tracked the
 * preceding deployment by two seconds. The manual step WAS needed on
 * wrangler.registry.jsonc on 2026-08-08 -- a different Worker, with its own
 * build command -- which is where the blanket claim came from. Check the Worker
 * you actually changed:
 *
 *   GET /accounts/{account}/workers/scripts/{script}/schedules
 *
 * and compare created_on against the deployment. The append-don't-edit rule
 * above stands either way, which is the point of choosing it.
 *
 * 24 is left FREE on purpose -- the last slot on the grid, kept for a lane that
 * genuinely cannot be expressed as a cadence. It would also sit two minutes
 * after 26, and LANE_DUE_TOLERANCE_MS has to stay below the smallest gap between
 * ticks or a lane could come due on two consecutive ones.
 *
 * These extra ticks do NOT make any lane run more often -- `lanesDue` gates on
 * declared cadence, and every registered lane is hourly. They shorten the worst
 * case when a tick fails: a lane that missed :26 runs at :56 instead of waiting
 * a full hour. See src/lane-scheduler.ts.
 */
export const LANE_HEARTBEAT_EXTRA_CRON = "17,56 * * * *";

/** Every expression that dispatches the lane heartbeat. Dispatch tests
 * membership rather than equality so the grid can be widened by appending, with
 * no window where the deployed triggers and the deployed code disagree. */
export const LANE_HEARTBEAT_CRONS: readonly string[] = [
  LANE_HEARTBEAT_CRON,
  LANE_HEARTBEAT_EXTRA_CRON,
];

// The remaining three machine-data lanes (#9096), moved off their retired
// GitHub Actions sync workflows onto Worker-native crons writing their R2
// stores directly. Each keeps the cadence its workflow ran on, offset onto a
// minute that collides with no other trigger here (taken: 0/15/30/45 from the
// */15 prober, 0, 7, 17, 23, 37, plus 3:37, 4:53 and 6:20).

// Hourly operational-surfaces derivation, replacing sync-operational-surfaces.yml
// (`0 * * * *`). Hourly is kept because this file backs LIVE health probing:
// a surface added to the registry should enter the probe set within the hour,
// not the day. Moved off :00 -- the top-of-hour minute already carries the
// prune and a prober tick -- to :47. See src/operational-surfaces-sync.ts.
export const OPERATIONAL_SURFACES_SYNC_CRON = "47 * * * *";

// Daily surface-verification evidence sweep, replacing
// sync-surface-verification.yml (`40 4 * * *`) -- same cadence, same minute,
// which collides with nothing. Daily is right for the same reason it always
// was: the underlying signal is a 90-day uptime window whose day_count and
// uptime_ratio move slowly, so a tighter cadence would recompute a near
// identical answer. Freshness of the health data itself is the 15-minute
// prober's job. See src/surface-verification-sync.ts.
export const SURFACE_VERIFICATION_SYNC_CRON = "40 4 * * *";

// Daily schema-index baseline promotion, replacing sync-schema-snapshots.yml
// (`0 5 * * *`). Same daily cadence and hour -- third-party OpenAPI documents
// change on the order of days-to-weeks -- shifted off :00 to :05 so it never
// shares a minute with the top-of-hour prune or a prober tick. It runs AFTER
// the 04:40 verification sweep, keeping this repo's scheduled lanes in a
// fixed, non-overlapping order. See src/schema-snapshots-sync.ts.
export const SCHEMA_SNAPSHOTS_SYNC_CRON = "5 5 * * *";

// Freshness watchdog (src/freshness-watchdog.ts) -- the alarm that replaces the
// box-side Prometheus/Alertmanager pair and the cross-box dead-man's-switch,
// neither of which survives the boxes (that design was peers watching peers,
// and there are no peers left).
//
// Hourly, offset to :23 so it does not share a minute with the top-of-hour
// prune (0), the rollup (17), or the radar (7,37). Hourly is the right cadence
// because the TIGHTEST limit any source declares for itself is 12 hours -- a
// finer tick would re-ask a question whose answer cannot have changed, and the
// watchdog's own de-dup (shouldReport) means a standing stall stays quiet after
// the first tick regardless. Must match a wrangler.jsonc cron entry.
export const FRESHNESS_WATCHDOG_CRON = "23 * * * *";

// #8696: hourly SafeMode watchdog. SafeMode is the emergency chain pause, and
// an emergency pause is not something to learn about a day late -- the job is
// two reads. Worker-native rather than an Actions job: no repository secret
// and no third-party trigger hop to ask a question this Worker can ask itself.
// It watches the CHAIN, not this Worker, so it is not the circular case a
// deploy-drift check would be.
// Must match a wrangler.jsonc cron entry.
export const SAFE_MODE_WATCHDOG_CRON = "41 * * * *";

// The emission-gate sampler (#8748/#8750), moved off its GitHub Actions
// schedule onto this Worker: the persistence route, the store state, and the
// differs already live here, so the Actions hop bought a third-party trigger
// dependency and 144 runner spins a day for a job this Worker can run
// itself. Same 10-minute cadence the box timer and the Actions schedule
// used. Must match a wrangler.jsonc cron entry.
export const EMISSION_GATE_SAMPLE_CRON = "3,13,23,33,43,53 * * * *";

/** The sampler's cadence, as milliseconds.
 *
 * Derived from the cron above rather than restated: it is what turns wall-clock
 * time into a tick ordinal, which is what rotates the archive endpoint across
 * ticks (#10742). An isolate-local counter cannot do that job -- it restarts at
 * zero on every cold start. */
export const EMISSION_GATE_SAMPLE_INTERVAL_MS = 10 * 60 * 1000;
// #8749: the live emission-drift check, formerly the 30-minute Actions
// schedule -- the same reconstruction CI pins against a fixture, held against
// live chain state. Reads and alerts, writes nothing; a divergence throws so
// the scheduled-run scaffolding records the exception. Offset to :9/:39 --
// dispatch keys on the LITERAL cron string, so this must be unique across
// workers/config.ts (":7,37" already belongs to the upgrade radar) as well as
// matching a wrangler.jsonc cron entry.
export const EMISSION_DRIFT_CHECK_CRON = "9,39 * * * *";
/**
 * ONE clock for the eight staleness watchdogs (#10849 item 5).
 *
 * Each of them used to hold a minute of its own, and the grid ran out. Counted
 * honestly -- step expressions expanded, and excluding the multiples of five
 * every comment in this file is careful to avoid because of the five-minute
 * raw-capture and fifteen-minute probe grids -- exactly ONE minute of sixty was
 * unclaimed. The eight gave 19 minutes back.
 *
 * QUARTER-hourly, not hourly as #10849 item 5 proposes. The eight run at 15, 30
 * and 60 minutes; all three divide into a 15-minute tick, so `lanesDue`
 * reproduces every cadence exactly. An hourly clock would quietly turn the two
 * 15-minute alarms into 60-minute ones, and detection latency is the only thing
 * a staleness alarm sells -- not a trade worth making for a consolidation whose
 * stated benefit is comprehensibility.
 *
 * It inherits 6,21,36,51 from the neurons watchdog, which was already the
 * fastest of the eight and already on a quarter-hourly grid clear of the five-
 * and fifteen-minute ones. A lane's cadence now lives in STALENESS_WATCHDOGS in
 * workers/api.ts, not here. Must match a wrangler.jsonc cron entry.
 */
export const WATCHDOG_HEARTBEAT_CRON = "6,21,36,51 * * * *";
// The registry writer (#9779). Four times an hour: registry changes arrive on
// merges, so the only cost of a slower tick is how stale surface_history is,
// and the only cost of a faster one is GitHub API calls against a 5,000/hour
// authenticated budget. An unchanged main is ONE conditional request -- the
// head sha is compared against KV before anything else is fetched.
//
// Minutes 10/25/40/55 tick on none of the hourly crons in this file and stay
// off the */5 raw-capture and */15 probe grids.
export const REGISTRY_SYNC_CRON = "10,25,40,55 * * * *";
/**
 * The full-registry reconciler (#10236), hourly.
 *
 * Hourly is the TICK, not the pass. A pass walks ~265 files 100 at a time and
 * then refuses to start another for 20h, so this is roughly three consecutive
 * ticks once a day. The lane's own interval gate does the pacing, because the
 * cadence that matters is "how stale may the registry tables get", not "how
 * often does the cron fire".
 *
 * Offset from REGISTRY_SYNC_CRON's minutes so the two never contend for the
 * same GitHub rate-limit window or the same sync route.
 */
export const REGISTRY_RESYNC_CRON = "35 * * * *";
/**
 * The daily-series gap check (#9781), twice a day.
 *
 * A HOLE DOES NOT HEAL, so there is nothing to gain from asking often -- unlike
 * a staleness watchdog, where the whole value is noticing quickly. Twice a day
 * bounds how long a missed rollup sits unreported while keeping the cost at two
 * grouped scans rather than ninety-six.
 *
 * 07:35 and 19:35 UTC: after both daily rollup windows, so a day being written
 * right now is already complete rather than being read mid-pass.
 */
export const DAILY_SERIES_COVERAGE_CRON = "35 7,19 * * *";
/**
 * #9628: the network-wide concentration rollup.
 *
 * :18 is the only free minute on the hourly grid that collides with none of
 * the crons above and sits on neither the five- nor the fifteen-minute
 * grid. HOURLY rather than
 * daily even though it only rolls up COMPLETE days: the pass is a single
 * anti-join when there is nothing pending, and the frequency is what drains
 * the self-backfill of the days already in neuron_daily within one working day
 * instead of a month.
 */
export const CHAIN_CONCENTRATION_ROLLUP_CRON = "18 * * * *";
// #9146: scheduled projections -- recompute the windowed-aggregate artifacts
// (every lane in src/projection-lanes.ts's PROJECTION_LANES) from the
// lakehouse. These routes cannot
// be one-shot materialized (their windows anchor to the current date, so a
// stored answer rots) and cannot query R2 SQL at request time (second-scale,
// no indexes), so a cron recomputes and the readers serve R2. Twice-hourly:
// the artifacts sit behind the same short edge-cache TTL the live tier used,
// so a finer cadence would recompute answers nothing could serve yet.
// Minutes 11/41 tick on none of the crons above and stay off the */5
// raw-capture and */15 probe grids. Must match a wrangler.jsonc
// `triggers.crons` entry.
export const PROJECTION_LANES_CRON = "11,41 * * * *";
// #9469: the top-holders net_flow_* lane -- the one column of that leaderboard
// with a live source. Its own cron rather than a slot in PROJECTION_LANES
// because its scan is priced very differently from theirs: `GROUP BY coldkey`
// over the 90-day account_events window scans 1.65 GB (measured against
// production, 2026-08-05), which is 1.65 GB/day here and would be 79 GB/day on
// the twice-hourly lane tick.
//
// #9632: HALF THAT JUSTIFICATION IS DEAD, and saying so matters because this
// comment is what the next person reads before deciding whether the cadence is
// right. It used to continue "nothing it feeds moves faster than that: the
// windows are 7/30/90 days, and the sibling holdings columns it sits beside
// are a fixed 2026-08-02 snapshot." The windows part still holds. The second
// clause does not: #9502 and its follow-ups retired that frozen artifact, so
// free_tao/delegated_tao/total_tao are composed live from the state tables
// (state.balances and state.stake_shares). The leaderboard therefore publishes
// them up to 24 h behind sources that move several times a day -- measured at
// ~225 TAO off on the top holder, three hours after a complete 364,568-account
// pass had already landed in D1.
//
// THE FLOW HALF STAYS DAILY AND THE HOLDINGS HALF NO LONGER DOES. This comment
// used to say the legs were "NOT separable as written", because
// buildTopHoldersFlowRows keeps the top-N per key across the UNION of both
// legs' sorts -- and to defer the split until account_events reached Neon and
// made the 1.65 GB GROUP BY an indexed query. Both halves of that were
// re-checked on 2026-08-15 and only one survived:
//
//   - The cutover is not close. Neon's chain_detail_account_events holds a
//     rolling 24.2 h, a SEVENTH of the shortest window the flow legs need.
//   - The union does not require re-running the scan. The flow leg's
//     contribution to it is already in the published artifact, and
//     topHoldersHoldings picks its own top-N over the FULL store tables. So a
//     holdings refresh is not a subset of a stale set.
//
// Meanwhile the error compounded: ~225 TAO behind on the top holder when filed,
// ~321 on 2026-08-09, ~792 on 2026-08-15. TOP_HOLDERS_HOLDINGS_REFRESH_CRON
// below republishes the store-backed columns over the row set this scan already
// produced, for 1.37 s of Neon and zero lakehouse bytes.
//
// 01:34 UTC puts it ~2.5 h after the
// nominator-positions producer's nightly pass (last two writes 22:27 and
// 23:10 UTC) and on a minute no other cron in this file uses -- dispatch keys
// on the LITERAL cron string, so this must be unique here as well as matching
// a wrangler.jsonc `triggers.crons` entry.
export const TOP_HOLDERS_FLOW_CRON = "34 1 * * *";

/**
 * The store-backed half of that leaderboard, republished on its own cadence
 * (#9632). See src/top-holders-holdings-refresh.ts for the lane.
 *
 * THREE-HOURLY, against a six-hourly producer, and the factor of two is the
 * point rather than over-sampling. `account_balances` was declared at 21,600 s
 * (its lane has since retired) and landed irregularly inside it -- measured across 57
 * gaps on 2026-08-15: 25 min minimum, 4.2 h mean, 23.5 h maximum. A consumer on
 * the SAME period as its producer is at the mercy of the phase between them and
 * can sit a full producer interval behind; halving the period halves that
 * worst case. The cost that would normally argue against it is not there --
 * 1.37 s of Neon and no lakehouse bytes, so eight ticks is ~11 s of compute a
 * day.
 *
 * IT ALSO FIXES A SECOND STALENESS THE ISSUE DID NOT NAME. `delegated_tao` is
 * priced against `hotkey_alpha`'s newest COMPLETE pass, and that producer runs
 * daily at ~09:40 UTC while the flow lane rebuilds at 01:34 -- so the daily
 * lane has always read YESTERDAY's pool totals, never fresher than ~15.9 h and
 * averaging over a day. A three-hourly refresh picks each 09:40 pass up within
 * three hours of it landing.
 *
 * Minute 49 is used by no other cron in this file, hourly ones included, and
 * dispatch keys on the LITERAL string -- so it must stay unique here AND match
 * a wrangler.jsonc `triggers.crons` entry. The 00:49 tick sits 45 minutes ahead
 * of the flow lane's 01:34, which is harmless: that lane rewrites both halves,
 * and this one declines rather than competing when there is nothing to merge.
 */
export const TOP_HOLDERS_HOLDINGS_REFRESH_CRON = "49 */3 * * *";

/**
 * Daily capture of the deregistration ranking's MEASURED inputs (#10296).
 *
 * The current ranking is computed per request and stored nowhere, so a caller
 * sees today's answer and nothing else -- and a single day's rank is noise. One
 * row per subnet per day makes it a trajectory.
 *
 * 05:17 UTC. Daily, because the inputs move on the scale the immunity window
 * does rather than per block, and a finer cadence would store the same
 * observation repeatedly -- `pinned_block` already records which observation a
 * row is, so nothing is gained by sampling faster than the economics sweep
 * pins. Minute 17 is used by no other cron in this file, hourly ones included,
 * and dispatch keys on the LITERAL string, so it must stay unique here AND
 * match a wrangler.jsonc `triggers.crons` entry.
 *
 * ~2h after the 03:26 leg of LIVE_ECONOMICS_REFRESH_CRON, which is fine: the
 * lane records the block it read rather than assuming freshness.
 */
export const SUBNET_DEREGISTRATION_DAILY_CRON = "17 5 * * *";
// The live-economics refresh, moved off .github/workflows/refresh-economics.yml
// -- the last GitHub Actions data lane. Same 3-hourly cadence that workflow
// ran (it was `41 */3 * * *`), on minute :26, which is the nearest free minute:
// :41 already belongs to BOTH the SafeMode watchdog and the projection lanes,
// and dispatch keys on the LITERAL cron string, so a shared string would route
// this lane into another branch entirely. :26 collides with no trigger in this
// file and stays off the */5 raw-capture and */15 probe grids.
//
// Worker-native rather than an Actions job for the reason the sampler and the
// drift check moved: the KV tier this writes, the store tables it aggregates and
// the R2 artifact it reads all live in this Worker, so the Actions hop bought
// a third-party trigger dependency and a credential (the repo
// CLOUDFLARE_API_TOKEN, which has no store read permission and silently nulled
// every alpha_price_change_* field, #9189) for work the Worker can do with
// bindings it already holds. See src/live-economics-refresh.ts's header.
//
// Every two minutes since 2026-12-03. The 3-hourly cadence left the economics
// row up to 900 blocks behind the head while every other chain surface beside
// it is minutes old: a parity check that day found it 191 blocks behind, with
// the pool and price fields differing from the head on 17 subnets. One sweep is
// ~28 pinned RPC calls against our own archive and two store reads, so a short
// cadence costs little; `*/2` collides with no other trigger string here.
export const LIVE_ECONOMICS_REFRESH_CRON = "*/2 * * * *";
// KV key holding the last-reported staleness signature, so a standing outage is
// announced when it starts and when it changes rather than every hour forever.
export const FRESHNESS_WATCHDOG_STATE_KEY = "watchdog:freshness:signature";

// #8600: TAO/USD index tick. Every minute, which is ADR 0025 decision 5's
// cadence and also Cloudflare's finest cron granularity -- the 300s staleness
// threshold in the same decision assumes it, giving a reading four ticks of
// headroom before it is served as stale. It lives on the data-api Worker
// rather than the api Worker because that is where the Hyperdrive binding is,
// and a cross-Worker hop for a write the same Worker could do is the shape
// #4832 spent a PR removing.
/**
 * The 15-minute surface-health probe on the api Worker.
 *
 * DECLARED LATE, and that is the point (#10815). This expression was the only
 * one of the api Worker's 37 with no constant and no branch: `dispatchScheduled`
 * ran `runHealthProber` as its unconditional FALL-THROUGH, so any cron string
 * that matched nothing above -- a typo, or a schedule whose handler had been
 * deleted -- silently ran a real producer that writes surface_checks,
 * surface_status, surface_uptime_daily, subnet_snapshots and lane_health, on
 * whatever cadence the stray expression happened to have.
 *
 * That is strictly worse than the no-op the same shape caused on data-api
 * (#10814): a wrong lane at a wrong cadence, rather than nothing.
 */
export const HEALTH_PROBER_CRON = "*/15 * * * *";

export const TAO_USD_INDEX_CRON = "* * * * *";

/**
 * The all-tables freshness sweep (metagraphed#9786).
 *
 * HOURLY. It reads `MAX(<timestamp>)` from every declared table, so a fast
 * cadence would spend millions of store row reads re-learning facts that change
 * at most every few minutes and, for most tables, every few hours. The
 * tightest threshold it enforces is two hours, so an hourly tick cannot miss a
 * breach -- only report it one tick later.
 *
 * Minute 46 is free of every other lane on this Worker.
 */
export const TABLE_FRESHNESS_CRON = "46 * * * *";

/**
 * The webhook fan-out tick (metagraphed-infra#354).
 *
 * TWICE HOURLY on two free minutes. The cadence is a cost decision rather than a
 * correctness one: the event id is content-addressed, so a tick over an
 * unchanged snapshot is one KV read and a comparison, and a MISSED tick is
 * self-healing because the next one still sees the change.
 *
 * It is deliberately not wired to the publish. Delivery used to be a step
 * inside the publish workflow, which made it hostage to every earlier step --
 * when the live-API smoke check broke on 2026-08-02, subscribers heard nothing
 * for four days (#9650).
 */
export const WEBHOOK_DISPATCH_CRON = "29,59 * * * *";

/**
 * The lane-health READER's tick (#9330/#9340's missing half).
 *
 * TWICE HOURLY at :28 and :58, which are two of the four minutes left free on
 * this Worker's hourly grid. Both sit near the end of a half hour, after the
 * watchdogs that write at :02/:04/:06/:08/:14/:21/:22/:23 and their
 * second-half twins -- so a tick reads verdicts written minutes ago rather
 * than a half-hour-old picture.
 *
 * The cadence is not a latency decision. An alarm needs LANE_ALARM_MIN_STALE_MS
 * (one hour) of continuous staleness before it fires at all, so reading twice
 * an hour costs nothing against the threshold and halves the requests.
 */
export const LANE_ALARM_CRON = "28,58 * * * *";
// Trend windows for /api/v1/subnets/{netuid}/health/trends and
// /api/v1/health/trends.
export const RETIRED_CURRENT_HEALTH_ARTIFACT_PATTERN =
  /^\/metagraph\/health\/(?:latest\.json|summary\.json|subnets\/\d+\.json)$/;
export const HEALTH_TREND_WINDOWS: Record<string, number> = {
  "7d": 7,
  "30d": 30,
};
export const BULK_TRENDS_PATH_PATTERN = /^\/api\/v1\/health\/trends$/;
export const TRENDS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/health\/trends$/;
export const PERCENTILES_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/health\/percentiles$/;
export const INCIDENTS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/health\/incidents$/;
export const TRAJECTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/trajectory$/;
// Subnet hyperparameters (#4303/1.4): one row per netuid, computed live from
// the subnet_hyperparams store tier, no static file.
export const SUBNET_HYPERPARAMS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/hyperparameters$/;
// Historical hyperparameter change tracking (#4309/1.6): append-only timeline
// read from the subnet_hyperparams_history D1 tier, no static file. Detail
// (more specific) before the base pattern above — both are anchored.
export const SUBNET_HYPERPARAMS_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/hyperparameters\/history$/;
// When a subnet was registered or deregistered (#10263): read from the
// subnet_lifecycle Neon table, no static file.
export const SUBNET_LIFECYCLE_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/lifecycle$/;
// Stake/emission concentration metrics (#2106): computed live from the neurons
// store tier, no static file.
export const SUBNET_CONCENTRATION_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/concentration$/;
// Per-day concentration history (decentralization trend) from the neuron_daily
// rollup, no static file.
export const SUBNET_CONCENTRATION_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/concentration\/history$/;
// Per-day performance history (reward-flow & trust trend) from the neuron_daily
// rollup, no static file.
export const SUBNET_PERFORMANCE_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/performance\/history$/;
// Validator-set & registration turnover (churn) from the neuron_daily rollup,
// no static file.
export const SUBNET_TURNOVER_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/turnover$/;
// Net stake flow (StakeAdded vs StakeRemoved) for one subnet, summed live from the
// account_events tier, no static file.
export const SUBNET_STAKE_FLOW_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/stake-flow$/;
// Rolling 24h buy/sell alpha volume (#4339/8.1) — unsigned, distinct from
// stake-flow's netted capital-flow framing — summed live from the same
// account_events tier, no static file.
export const SUBNET_ALPHA_VOLUME_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/volume$/;
// OHLC price/volume candlesticks (#5655, Phase 1 of #5304) — open/high/low/
// close/volume bucketed by ?interval=, computed live from the same
// account_events tier as /volume and /stake-flow, no static file.
export const SUBNET_OHLC_PATH_PATTERN = /^\/api\/v1\/subnets\/(\d+)\/ohlc$/;
// Read-only constant-product stake/unstake slippage quote (#5235) — pure math
// over the subnet's live economics-artifact pool reserves, no chain write.
export const SUBNET_STAKE_QUOTE_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/stake-quote$/;
// What a validator permit costs on one subnet and whether holding one earns
// (#9323, #9327) — derived from the neurons tier against the live pool reserves
// and the two sudo-settable governance parameters, never a cached floor.
export const SUBNET_VALIDATOR_ECONOMICS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/validator-economics$/;
// Cross-subnet cost-to-validate ranking (#9324): the same derivation as the
// per-subnet route, run over one scan instead of 128 round trips.
export const VALIDATOR_ECONOMICS_RANKING_PATH = "/api/v1/validators/economics";
// Observed floors and set composition over time (#9326). Declared and matched
// BEFORE the plain per-subnet pattern, which would otherwise never see it — the
// same ordering the concentration/performance history routes rely on.
export const SUBNET_VALIDATOR_ECONOMICS_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/validator-economics\/history$/;
// Live cumulative TAO recycled for registration on one subnet (#4339/8.4),
// queried from the chain's own RAORecycledForRegistration storage map at
// request time — not a the store/account_events tier, no static file.
// #10447: one subnet's external revenue against the TAO the network emits to
// it. Composed live from the economics capture, the subnet's own surface
// declarations and the tao-usd index — no static file, and never a 404 for a
// subnet with no revenue data, which is 127 of 129 of them.
export const SUBNET_REVENUE_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/revenue$/;
// #10488: the money map's two per-subnet routes.
export const SUBNET_WALLETS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/wallets$/;
export const SUBNET_OWNER_CUT_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/owner-cut$/;
// The cross-subnet companion. Exact path.
export const CHAIN_REVENUE_COVERAGE_PATH = "/api/v1/chain/revenue-coverage";
export const SUBNET_RECYCLED_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/recycled$/;
// Live current registration/burn cost for one subnet (#6321) — the dynamic
// price between min_burn_tao/max_burn_tao's static bounds, queried from the
// chain's own Burn storage map at request time — not a the store/account_events
// tier, no static file. Dispatched separately from SUBNET_RECYCLED (a
// different storage item, different route).
export const SUBNET_BURN_PATH_PATTERN = /^\/api\/v1\/subnets\/(\d+)\/burn$/;
// Live subnet-lease state (#6719) — whether a subnet is currently under a
// lease and, if so, its terms, queried from the chain's own SubnetUidTo-
// LeaseId/SubnetLeases/AccumulatedLeaseDividends storage maps at request
// time — not a the store/account_events tier, no static file. The companion
// /lease/history route (lease-lifecycle events, Postgres-tier via the
// DATA_API service binding) is dispatched separately in api.ts's
// handleRequest, matching ownership-history/conviction's own inline-regex
// convention rather than a config.ts pattern constant.
export const SUBNET_LEASE_PATH_PATTERN = /^\/api\/v1\/subnets\/(\d+)\/lease$/;
// Live Crowdloan-pallet state (#8696) — every crowdloan the chain has opened,
// and one crowdloan's detail, read from the pallet's own NextCrowdloanId/
// Crowdloans storage at request time. Not a Postgres/lakehouse tier and no
// static file; see src/crowdloans.ts's header for why this is a storage read
// rather than the extrinsics feed the issue originally scoped.
export const CROWDLOANS_PATH_PATTERN = /^\/api\/v1\/crowdloans$/;
export const CROWDLOAN_DETAIL_PATH_PATTERN = /^\/api\/v1\/crowdloans\/(\d+)$/;
// Validator weight-setting activity over the window, live from account_events, no static file.
export const SUBNET_WEIGHTS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/weights$/;
// One subnet's mechanism (sub-subnet) registry (#13162), live from the
// mechanisms store, no static file.
export const SUBNET_MECHANISMS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/mechanisms$/;
// One subnet's pending alpha dividend accrual (#13163), live from the
// dividends store, no static file.
export const SUBNET_ALPHA_DIVIDENDS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/alpha-dividends$/;
// #9391: validator weight-vector similarity, from state.weights.
export const SUBNET_WEIGHT_SIMILARITY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/weights\/similarity$/;
// A subnet's weight matrix, from state.weights.
export const SUBNET_WEIGHT_MATRIX_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/weight-matrix$/;
// One account's conviction-lock state (#13163), live from the locks store,
// no static file. The handler validates the ss58 itself, same as the
// sibling account routes above.
export const ACCOUNT_LOCKS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([^/]+)\/locks$/;
// One account's autostake destinations, incoming coldkeys and AutoStakeAdded
// events, live from the state schema and the event stream, no static file.
// The handler validates the ss58 itself, same as the sibling account routes.
export const ACCOUNT_AUTOSTAKE_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([^/]+)\/autostake$/;
// One account's balance by UTC day, from the state schema's balance days, no
// static file. Address-shaped, so it is dispatched below the account routes'
// checksum guard and data budget (an unshaped segment stays a 404).
export const ACCOUNT_BALANCE_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/balance\/history$/;
// How and why one account's value changed, no static file. Address-shaped, as
// the balance history above.
export const ACCOUNT_PERFORMANCE_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/performance$/;
// Every in-flight v2 coldkey-swap announcement (#13166), live from the
// coldkey-swaps store, no static file. Spec 500 closed new announcements, so
// the set only drains. An exact path, dispatched BEFORE any
// /accounts/([^/]+) pattern so the literal segment is never read as an ss58.
export const PENDING_COLDKEY_SWAPS_PATH =
  "/api/v1/accounts/pending-coldkey-swaps";
// One account's v2 coldkey-swap state and key successor lineage (#13166),
// live from the same store. The handler validates the ss58 itself, same as
// the sibling account routes above.
export const ACCOUNT_COLDKEY_SWAP_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([^/]+)\/coldkey-swap$/;
// One account's Proxy-pallet delegation state (#13166), live from the
// proxies store, no static file. The handler validates the ss58 itself.
export const ACCOUNT_PROXIES_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([^/]+)\/proxies$/;
// Every multisig an account belongs to (#13166), live from the multisigs
// store, no static file. The handler validates the ss58 itself.
export const ACCOUNT_MULTISIGS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([^/]+)\/multisigs$/;
// An account's relations over time (ADR 0029 phase 5), live from the state
// store's relation events, no static file. Only an SS58-SHAPED segment
// matches; its checksum is refused at dispatch as a 400, the way the
// commitment route's hotkey is.
export const ACCOUNT_RELATIONS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/relations$/;
// Every AdminUtils and Sudo call (ADR 0029 phase 5), live from the same
// store, no static file.
export const ADMIN_ACTIONS_PATH = "/api/v1/admin-actions";
// Every validator's Root basket fund at the newest completed capture
// (#13163), live from the Root basket capture store, no static file.
export const CHAIN_BASKETS_PATH = "/api/v1/chain/baskets";
// Every fund's return over one shared period (#12020), live from the market
// store, no static file.
export const CHAIN_BASKET_RETURNS_PATH = "/api/v1/chain/baskets/returns";
// The basket store's backfill report (#12020), live from the market store.
export const CHAIN_BASKET_COVERAGE_PATH = "/api/v1/chain/baskets/coverage";
// The Root basket funds holding and targeting one subnet (#12021), live from
// the market store, no static file.
export const SUBNET_BASKETS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/baskets$/;
// One validator's Root basket fund with holdings/targets (#13163), live from
// the same store. The handler validates the ss58 itself.
export const VALIDATOR_BASKET_PATH_PATTERN =
  /^\/api\/v1\/validators\/([^/]+)\/basket$/;
// One validator's Root basket history and comparable returns (#12020), live
// from the market store, no static file. The handler validates the ss58.
export const VALIDATOR_BASKET_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/validators\/([^/]+)\/basket\/history$/;
// One subnet's Gamma capture series (#13164), live from the Gamma store, no
// static file. Dispatched BEFORE SUBNET_GAMMA (same ordering convention as
// SUBNET_WEIGHT_SETTERS before SUBNET_WEIGHTS).
export const SUBNET_GAMMA_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/gamma\/history$/;
// One subnet's current Gamma state (#13164), live from the same store.
export const SUBNET_GAMMA_PATH_PATTERN = /^\/api\/v1\/subnets\/(\d+)\/gamma$/;
// The chain-wide Gamma state (#13164), live from the same store.
export const CHAIN_GAMMA_PATH = "/api/v1/chain/gamma";
// The chain's Gamma deposits (#13164), live from the deposits store.
export const GAMMA_DEPOSITS_PATH = "/api/v1/gamma/deposits";
// The chain's gamma spend totals, live from the state store.
export const GAMMA_SPENDS_PATH = "/api/v1/gamma/spends";
// One account's gamma deposits and spend totals, live from the state store.
// The handler validates the ss58 itself.
export const ACCOUNT_GAMMA_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([^/]+)\/gamma$/;
// One subnet's on-chain service-URL registry (#13164), live from the
// services store.
export const SUBNET_SERVICES_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/services$/;
// Where one subnet's emission goes, over its live epochs, no static file.
export const SUBNET_EMISSION_RECIPIENTS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/emission-recipients$/;
// One subnet's emission split and lifecycle state (MET-7365), live from the
// state store.
export const SUBNET_EMISSION_SPLIT_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/emission-split$/;
// Every subnet's emission split and lifecycle state (MET-7365), live from the
// state store.
export const CHAIN_EMISSION_SPLITS_PATH = "/api/v1/chain/emission-splits";
// One subnet's sampled pool and emission storage, live from the market store.
export const SUBNET_POOL_PATH_PATTERN = /^\/api\/v1\/subnets\/(\d+)\/pool$/;
// The chain's sampled economics, live from the market store.
export const CHAIN_ECONOMICS_PATH = "/api/v1/chain/economics";
// The runtime's own answers at the finalized head (src/runtime-api-reads.ts),
// live from the chain endpoint, no static file: a simulated swap on one
// subnet's pool, the fee of one stake move, one account's basket positions
// and one validator's basket. The handlers validate the ss58 themselves.
export const SUBNET_SWAP_QUOTE_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/swap-quote$/;
export const CHAIN_STAKE_FEE_PATH = "/api/v1/chain/stake-fee";
export const ACCOUNT_BASKETS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([^/]+)\/baskets$/;
export const VALIDATOR_BASKET_LIVE_PATH_PATTERN =
  /^\/api\/v1\/validators\/([^/]+)\/basket\/live$/;
// One subnet's borrowing rates and one account's open positions with theirs.
export const SUBNET_LENDING_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/lending$/;
export const ACCOUNT_LENDING_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([^/]+)\/lending$/;
// One subnet's mechanism weight delegates, live from the state store.
export const SUBNET_WEIGHT_DELEGATES_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/weight-delegates$/;
// A subnet's current on-chain commitments (MET-7365), live from the state
// store.
export const SUBNET_COMMITMENTS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/commitments$/;
// One hotkey's commitment on one subnet (MET-7365), live from the state store.
// Only an SS58-SHAPED segment matches; its checksum is refused at dispatch as
// a 400, the way the account routes' is.
// A subnet's hotkey alpha pools, one pool's holders and one pool's share
// history, from the state schema's stake families, no static file.
export const SUBNET_ALPHA_POOLS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/alpha-pools$/;
export const ALPHA_POOL_HOLDERS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/alpha-pools\/([1-9A-HJ-NP-Za-km-z]{47,48})$/;
export const ALPHA_POOL_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/alpha-pools\/([1-9A-HJ-NP-Za-km-z]{47,48})\/history$/;
// A subnet owner's keys and the accounts one on-chain step from the owner
// coldkey, from the state schema and the chain core, no static file.
export const SUBNET_OWNER_LINKS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/owner-links$/;
// A subnet's registrations, owners, tokens and identities over time, from
// the state schema, no static file.
export const SUBNET_TIMELINE_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/timeline$/;
// A subnet's insider score, from the insider-signals reads, no static file.
export const SUBNET_INSIDER_SCORE_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/insider-score$/;
// A subnet's insider score by day, replayed from the insider daily lane's
// rows, no static file.
export const SUBNET_INSIDER_SCORE_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/insider-score\/history$/;
// A subnet's insider signals, from the state schema and the chain core, no
// static file.
export const SUBNET_INSIDER_SIGNALS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/insider-signals$/;
export const SUBNET_HOTKEY_COMMITMENT_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/commitments\/([1-9A-HJ-NP-Za-km-z]{47,48})$/;
// One subnet's current balancer-based Swap state (#13165), live from the
// swap store, no static file.
export const SUBNET_SWAP_PATH_PATTERN = /^\/api\/v1\/subnets\/(\d+)\/swap$/;
// One subnet's current AlphaAssets accounting (#13165), live from the
// alpha-assets store, no static file.
export const SUBNET_ALPHA_ASSETS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/alpha-assets$/;
// One subnet's miner collateral, live from stored chain state, no static file.
export const SUBNET_COLLATERAL_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/collateral$/;
// One subnet's weight commits, live from stored chain state, no static file.
export const SUBNET_WEIGHT_COMMITS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/weight-commits$/;
// One subnet's LimitOrders order book (#13165), live from the limit-orders
// store, no static file.
export const SUBNET_LIMIT_ORDERS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/limit-orders$/;
// Per-subnet weight-setter leaderboard (the individual validators behind /weights) over the
// window, live from account_events, no static file. Dispatched BEFORE SUBNET_WEIGHTS.
export const SUBNET_WEIGHT_SETTERS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/weights\/setters$/;
// Axon-serving announcement activity over the window, live from account_events, no static file.
export const SUBNET_SERVING_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/serving$/;
// Prometheus-endpoint serving activity over the window, live from account_events, no static file.
export const SUBNET_PROMETHEUS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/prometheus$/;
// Stake-movement (re-delegation) activity over the window, live from account_events, no static file.
export const SUBNET_STAKE_MOVES_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/stake-moves$/;
// Stake-transfer (between-coldkeys) activity over the window, live from account_events, no static file.
export const SUBNET_STAKE_TRANSFERS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/stake-transfers$/;
// Neuron-registration activity over the window, live from account_events, no static file.
export const SUBNET_REGISTRATIONS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/registrations$/;
// Axon-removal activity over the window, live from account_events, no static file.
export const SUBNET_AXON_REMOVALS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/axon-removals$/;
// Neuron-deregistration activity over the window, live from account_events, no static file.
export const SUBNET_DEREGISTRATIONS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/deregistrations$/;
// Per-UID emission yield distribution over the current neurons snapshot, no static file.
export const SUBNET_YIELD_PATH_PATTERN = /^\/api\/v1\/subnets\/(\d+)\/yield$/;
// Per-day yield-distribution history (return-rate trend) from the neuron_daily
// rollup, no static file.
export const SUBNET_YIELD_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/yield\/history$/;

// Per-day emission split by recipient class (owner / validator / miner) from
// the neuron_daily rollup, no static file.
export const SUBNET_EMISSION_SPLIT_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/emission-split\/history$/;
// Whether a subnet's registered miners actually earn (#10931), from the
// neuron_daily rollup over a window, no static file.
export const SUBNET_MINER_FAIRNESS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/miner-fairness$/;
// What a subnet says it takes to participate and what the chain charges to
// enter (#10932), from the compute_declarations store, no static file.
export const SUBNET_COST_TO_PARTICIPATE_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/cost-to-participate$/;

// What a subnet's own published source declares it allocates to a treasury
// (#10933), from the treasury_readings store, no static file.
export const SUBNET_TREASURY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/treasury$/;
// How much of a subnet's emission reaches its owner (#10929) -- the protocol
// cut plus emission on owner-held UIDs -- from the neuron_daily rollup joined
// to subnet_ownership, no static file.
export const SUBNET_OWNER_CAPTURE_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/owner-capture$/;
// Reward-distribution + score-spread metrics over the current neurons snapshot
// (reward concentration + trust/consensus percentiles), no static file.
export const SUBNET_PERFORMANCE_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/performance$/;
// Stake sitting on a currently-zero-dividends hotkey (#6789), computed live
// from the neurons D1/Postgres tier, no static file.
export const SUBNET_IDLE_STAKE_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/idle-stake$/;
export const UPTIME_PATH_PATTERN = /^\/api\/v1\/subnets\/(\d+)\/uptime$/;
// Per-UID metagraph routes (#1304/#1305): computed live from the neurons store.
export const SUBNET_METAGRAPH_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/metagraph$/;
export const SUBNET_NEURON_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/neurons\/(\d+)$/;
export const SUBNET_VALIDATORS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/validators$/;
// Cross-subnet validator detail route (#4334/7.1): a single validator's
// validator_permit=1 rows aggregated across every subnet it operates in —
// the single-entity drill-in of the bare /api/v1/validators leaderboard.
export const VALIDATOR_DETAIL_PATH_PATTERN =
  /^\/api\/v1\/validators\/([1-9A-HJ-NP-Za-km-z]{47,48})$/;
// Nominator list for one validator (#4334/7.2): StakeAdded/StakeRemoved
// account_events grouped by coldkey, no static file. Dispatched separately
// from VALIDATOR_DETAIL_PATH_PATTERN above (disjoint — that one is $-anchored
// right after the hotkey, this one requires the /nominators suffix).
export const VALIDATOR_NOMINATORS_PATH_PATTERN =
  /^\/api\/v1\/validators\/([1-9A-HJ-NP-Za-km-z]{47,48})\/nominators$/;
// Cross-subnet staked-over-time + rewards-per-1000-TAO history for one
// validator (#4334/7.3), rolled up from the neuron_daily tier.
export const VALIDATOR_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/validators\/([1-9A-HJ-NP-Za-km-z]{47,48})\/history$/;
// Per-subnet chain-event stream (#1345 block explorer): account_events filtered
// by netuid, served live from the event tier.
export const SUBNET_EVENT_SUMMARY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/event-summary$/;
export const SUBNET_EVENTS_PATH_PATTERN = /^\/api\/v1\/subnets\/(\d+)\/events$/;
// Per-UID + per-subnet metagraph HISTORY (block-explorer Tier-1, #1345): time
// series read from the neuron_daily rollup tier.
export const SUBNET_NEURON_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/neurons\/(\d+)\/history$/;
/** GET /api/v1/subnets/{netuid}/burn/history (#9402). Declared beside its siblings
 * so the router's patterns stay in one place. */
export const SUBNET_BURN_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/burn\/history$/;
/** GET /api/v1/subnets/{netuid}/holders (#9557) -- the per-subnet alpha holder
 * leaderboard, read from the D1 positions ledger x the proven pool totals. */
export const SUBNET_HOLDERS_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/holders$/;
/** GET /api/v1/subnets/{netuid}/surface-history (#9612) -- when this subnet's
 * public surfaces were added, changed or removed, and in which commit. */
export const SUBNET_SURFACE_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/surface-history$/;
/** GET /api/v1/subnets/{netuid}/emission-pipeline/history (#9625) -- one
 * subnet's pipeline decomposition over time, each point pinned to the block it
 * was captured at. */
export const SUBNET_PIPELINE_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/emission-pipeline\/history$/;
/** GET /api/v1/subnets/{netuid}/deregistration-ranking/history (#10296) -- one
 * subnet's trajectory toward or away from the pruning bar, replayed from the
 * daily lane's stored inputs rather than from a stored rank. */
export const SUBNET_DEREGISTRATION_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/deregistration-ranking\/history$/;

export const SUBNET_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/history$/;
export const SUBNET_IDENTITY_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/subnets\/(\d+)\/identity-history$/;
// Account entity routes (#1347): computed live from the account_events + neurons
// store tiers. SS58 addresses are base58 (no 0/O/I/l), 47-48 chars.
// A bare, anchored SS58 address — the same shape the route patterns capture,
// reused by the MCP account tools so REST and MCP validate the address identically.
export const SS58_ADDRESS_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{47,48}$/;
// The {ss58} segment of ANY /api/v1/accounts/… route, for the single checksum
// guard in handleRequest (#10036). The per-route patterns below shape-check
// base58 + length, which rejects obvious junk but cannot see a bad checksum —
// so a one-character typo used to route through to a confident empty result on
// 21 of the 25 account routes.
//
// This deliberately repeats the {47,48} base58 shape rather than capturing any
// segment, because the two failure modes are different answers and both are
// correct: a segment that is not address-SHAPED (`not-an-address`) matches no
// account route at all and must stay a 404, while a segment that IS shaped and
// fails the checksum is a malformed path parameter and must be a 400. Widening
// this to `([^/]+)` collapses the first into the second.
//
// The two literal-segment routes (/accounts, /accounts/top-holders) are
// dispatched before the guard runs, so they never reach it.
export const ACCOUNT_SS58_SEGMENT_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})(?:\/|$)/;
export const ACCOUNT_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})$/;
export const ACCOUNT_EVENTS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/events$/;
// Per-account daily-history series (#1854): the durable per-day activity from the
// account_events_daily rollup. Dispatched BEFORE the bare ACCOUNT_PATH_PATTERN.
export const ACCOUNT_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/history$/;
// Reverse entity-label lookup (#6740): one address's own community-
// contributed entity labels plus its subnet-ownership ties, computed live
// from the entities.json artifact + chain_events SubnetOwnerChanged stream,
// no static file. Dispatched BEFORE the bare ACCOUNT_PATH_PATTERN.
export const ACCOUNT_ENTITIES_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/entities$/;
// Account entity routes (#1347):
export const ACCOUNT_SUBNETS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/subnets$/;
// Cross-subnet neuron portfolio for one wallet (full position economics + yield
// + aggregates), richer than the bare /subnets registration footprint.
export const ACCOUNT_PORTFOLIO_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/portfolio$/;
// Nominator-side (coldkey) position reconstruction (#5233): what this
// account holds delegated across every hotkey/subnet, distinct from
// /portfolio above (hotkey-scoped).
export const ACCOUNT_POSITIONS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/positions$/;
// Per-account, per-subnet position HISTORY (block-explorer Tier-1, #4329/6.2):
// time series read from the account_position_daily rollup tier — the "Alpha
// Holdings chart" for one wallet's position on one subnet.
export const ACCOUNT_SUBNET_POSITION_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/subnets\/(\d+)\/history$/;
// Per-account signed extrinsics (#1844): the extrinsics this account signed,
// matched by extrinsics.signer (a single column, not the hotkey or coldkey union).
export const ACCOUNT_EXTRINSICS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/extrinsics$/;
// Per-account native-TAO transfers (#1850): the Balances.Transfer feed for this
// account, from account_events (event_kind='Transfer'); ?direction=all|sent|received.
export const ACCOUNT_TRANSFERS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/transfers$/;
// Per-account counterparty / fund-flow rollup: aggregates the account's
// account_events Transfers into per-counterparty sent/received/net.
export const ACCOUNT_COUNTERPARTIES_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/counterparties$/;
// One account's first funders and recent recipients, from the chain core's
// transfer spans, no static file.
export const ACCOUNT_FUNDING_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/funding$/;
// Per-account stake flow: aggregates the account's account_events StakeAdded/StakeRemoved
// per subnet into a net/gross flow + concentration scorecard over a 7d/30d/90d window.
export const ACCOUNT_STAKE_FLOW_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/stake-flow$/;
// Per-account stake-movement footprint: aggregates the account's account_events StakeMoved
// per subnet into a count + concentration scorecard over a 7d/30d/90d window.
export const ACCOUNT_STAKE_MOVES_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/stake-moves$/;
// Per-account weight-setting footprint: aggregates the account's (hotkey/validator's)
// account_events WeightsSet per subnet into a count + concentration scorecard over a 7d/30d window.
export const ACCOUNT_WEIGHT_SETTERS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/weight-setters$/;
// Per-account registration footprint: aggregates the account's account_events NeuronRegistered
// per subnet into a count + concentration scorecard over a 7d/30d/90d window.
export const ACCOUNT_REGISTRATIONS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/registrations$/;
// Per-account serving footprint: aggregates the account's account_events AxonServed
// per subnet into a count + concentration scorecard over a 7d/30d/90d window.
export const ACCOUNT_SERVING_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/serving$/;
// Per-account axon-removal footprint: aggregates the account's account_events AxonInfoRemoved
// per subnet into a count + concentration scorecard over a 7d/30d/90d window.
export const ACCOUNT_AXON_REMOVALS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/axon-removals$/;
// Per-account Prometheus-serving footprint: aggregates the account's account_events PrometheusServed
// per subnet into a count + concentration scorecard over a 7d/30d/90d window.
export const ACCOUNT_PROMETHEUS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/prometheus$/;
// Per-account deregistration footprint: aggregates the account's account_events NeuronDeregistered
// per subnet into a count + concentration scorecard over a 7d/30d/90d window.
export const ACCOUNT_DEREGISTRATIONS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/deregistrations$/;
// Live TAO balance query (#1818): captures any non-slash segment; the handler
// applies a stricter ^5[a-zA-Z0-9]{46,47}$ guard before making the RPC call.
export const ACCOUNT_BALANCE_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([^/]+)\/balance$/;
// Live root-claim current state (#7229): claim type + claimable rates +
// cumulative claimed for one Finney ss58 account. Same loose capture as
// balance; the handler applies isFinneySs58Address before RPC.
export const ACCOUNT_ROOT_CLAIM_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([^/]+)\/root-claim$/;
// Personal chain identity (epic #4301/5.4): the latest-only
// account_identity row for one account, and its append-only diff-tracking
// timeline. Mirrors SUBNET_IDENTITY_HISTORY_PATH_PATTERN's shape, keyed by
// ss58 instead of netuid.
export const ACCOUNT_IDENTITY_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/identity$/;
export const ACCOUNT_IDENTITY_HISTORY_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/identity-history$/;
// Live child-hotkey delegation graph (#6723, part of epic #6721): who this
// hotkey delegates stake-weight to (children) / who delegates to it
// (parents), per subnet — queried from the chain's own ChildKeys/ParentKeys
// storage maps at request time, not a the store/account_events tier, no static
// file. Mirrors ACCOUNT_IDENTITY_PATH_PATTERN's ss58-keyed shape.
export const ACCOUNT_CHILDREN_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/children$/;
export const ACCOUNT_PARENTS_PATH_PATTERN =
  /^\/api\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{47,48})\/parents$/;
// Block-explorer routes (#1345): recent feed + per-block detail, computed live
// from the `blocks` store tier. {ref} is a numeric block_number OR a 0x block_hash
// (32-byte hex = 64 chars).
export const BLOCKS_FEED_PATH_PATTERN = /^\/api\/v1\/blocks$/;
export const BLOCK_DETAIL_PATH_PATTERN =
  /^\/api\/v1\/blocks\/(\d+|0x[0-9a-fA-F]{64})$/;
// Per-block extrinsics sub-resource (#1845): the extrinsics in one block, by the
// same {ref} (numeric block_number or 0x block_hash). Dispatched BEFORE the
// detail pattern (which is $-anchored, so it won't swallow the sub-path).
export const BLOCK_EXTRINSICS_PATH_PATTERN =
  /^\/api\/v1\/blocks\/(\d+|0x[0-9a-fA-F]{64})\/extrinsics$/;
// Per-block events sub-resource (#1852): the decoded chain events in one block,
// by the same {ref} (numeric block_number or 0x block_hash). Dispatched BEFORE
// the detail pattern (which is $-anchored, so it won't swallow the sub-path).
export const BLOCK_EVENTS_PATH_PATTERN =
  /^\/api\/v1\/blocks\/(\d+|0x[0-9a-fA-F]{64})\/events$/;
// Per-block RAW pallet events (#1620), the all-events tier's sibling to
// /events above. Accepts the hash form, matching every other {ref} route.
//
// This pattern's width used to be justified by "a hash-form request is a 404
// either way". It was not: it routed the request into handleChainEventsFamily,
// whose tier matcher was numeric-only, so a hash asked no store and fell out as
// a 503 `data_tier_unavailable`. The tier matcher now admits the same shape
// this does (BLOCK_CHAIN_EVENTS_REF in src/chain-events-degraded.ts), so the
// two agree and a hash is served -- or declines with the typed
// `block_detail_unavailable` 503 the contract documents.
export const BLOCK_CHAIN_EVENTS_PATH_PATTERN =
  /^\/api\/v1\/blocks\/(\d+|0x[0-9a-fA-F]{64})\/chain-events$/;
// Block-explorer extrinsic routes (#1345 second slice): recent feed + per-extrinsic
// detail, computed live from the `extrinsics` store tier. {hash} is a 0x extrinsic_hash
// (32-byte blake2b = 64 hex chars).
export const EXTRINSICS_FEED_PATH_PATTERN = /^\/api\/v1\/extrinsics$/;
// Sudo-call feed (#4310/2.2): the extrinsics feed hardcoded to call_module='Sudo'
// (subtensor has no Council/Senate — see #4310's audit). Same D1 tier as
// EXTRINSICS_FEED_PATH_PATTERN, just a dedicated, discoverable path.
export const SUDO_CALLS_PATH_PATTERN = /^\/api\/v1\/sudo$/;
// Current Sudo::Key holder (#4310/2.4, re-scoped from the original Senate/
// Council membership framing — see #4310's audit): a live finney RPC read,
// not a store tier — distinct from SUDO_CALLS_PATH_PATTERN's extrinsic feed.
export const SUDO_KEY_PATH_PATTERN = /^\/api\/v1\/sudo\/key$/;
// Live global Subtensor protocol/governance parameters (#6343) -- TaoWeight,
// StakeThreshold, PendingChildKeyCooldown -- a live finney RPC read, same
// shape as SUDO_KEY_PATH_PATTERN just above (no path params, no store tier).
export const NETWORK_PARAMETERS_PATH_PATTERN =
  /^\/api\/v1\/network\/parameters$/;
// Live drand randomness-beacon status (#6731) -- LastStoredRound/
// OldestStoredRound -- a live finney RPC read, same shape as
// NETWORK_PARAMETERS_PATH_PATTERN just above (no path params, no store tier).
export const RANDOMNESS_PATH_PATTERN = /^\/api\/v1\/network\/randomness$/;
// Live H160 -> SS58 address mapping (#6725/#6728), via the AddressMapping EVM
// precompile -- a live finney RPC read keyed by h160. Captures any non-slash
// segment (same looseness as ACCOUNT_BALANCE_PATH_PATTERN above); the handler
// applies the stricter H160_PATTERN guard before making the RPC call, so a
// malformed value gets a clear 400 rather than a generic 404.
export const EVM_ADDRESS_MAPPING_PATH_PATTERN =
  /^\/api\/v1\/evm\/address\/([^/]+)$/;
// The EVM transaction explorer (src/evm-transactions.ts), read live from the
// chain core. The one-hash form captures any non-slash segment; the handler
// validates the hash so a malformed one gets a 400, not a 404.
export const EVM_TRANSACTIONS_PATH = "/api/v1/evm/transactions";
export const EVM_TRANSACTION_PATH_PATTERN =
  /^\/api\/v1\/evm\/transactions\/([^/]+)$/;
// Native-TAO transfers per UTC day (src/chain-core-transfer-days.ts), read
// live from the chain core's transfer spans, no static file.
export const CHAIN_TRANSFERS_DAILY_PATH = "/api/v1/chain/transfers/daily";
// AdminUtils config-change feed (#4310/2.3, re-scoped from the original
// Council/Senate framing — see #4310's audit): the extrinsics feed hardcoded
// to call_module='AdminUtils', subtensor's own root-origin hyperparameter/
// network-config change pathway. Same store tier as EXTRINSICS_FEED_PATH_PATTERN.
export const GOVERNANCE_CONFIG_CHANGES_PATH_PATTERN =
  /^\/api\/v1\/governance\/config-changes$/;
// Runtime spec-version transition timeline (#4316/3.1): the earliest known
// block at each distinct spec_version seen on the blocks store tier. Same D1
// tier as BLOCKS_FEED_PATH_PATTERN, a site-wide aggregate, not per-block.
export const RUNTIME_VERSIONS_PATH_PATTERN = /^\/api\/v1\/runtime$/;
// One runtime version, by spec version: nine digits always fit its int4.
export const RUNTIME_VERSION_PATH_PATTERN = /^\/api\/v1\/runtime\/(\d{1,9})$/;
// Per-extrinsic detail (#1345/#1848): ref is a 0x extrinsic_hash OR the canonical
// composite id "<block_number>-<extrinsic_index>" (the guaranteed-present id, since
// the hash is best-effort/nullable). Single capture group; the handler branches.
export const EXTRINSIC_DETAIL_PATH_PATTERN =
  /^\/api\/v1\/extrinsics\/(0x[0-9a-fA-F]{64}|\d+-\d+)$/;
// Per-domain rollup (#6749/#6750): total stake/emission-share/concentration
// across one domain/capability tag's member subnets. `tag` is captured loosely
// (any lowercase-hyphen token) -- the handler validates it against the real
// fixed DOMAIN_TAGS enum, matching how other enum-shaped path segments in this
// file defer their real validation to the handler rather than the regex.
export const DOMAIN_SUMMARY_PATH_PATTERN =
  /^\/api\/v1\/domains\/([a-z-]+)\/summary$/;
export const MAX_UPTIME_ROWS = 10000;
export const MAX_BULK_TREND_ROWS = 10000;
export const ANALYTICS_WINDOW_PARAM = "window";
export const RPC_USAGE_BUCKETS = {
  "7d": { granularity: "1h", bucketMs: 60 * 60 * 1000, maxBuckets: 7 * 24 },
  "30d": {
    granularity: "6h",
    bucketMs: 6 * 60 * 60 * 1000,
    maxBuckets: 30 * 4,
  },
};
export const MAX_INCIDENT_ROWS = 1000;
export const MAX_GLOBAL_INCIDENT_SOURCE_ROWS = 5000;
export const DAY_MS = 24 * 60 * 60 * 1000;

export const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

// Fixed bucket used as the rate-limit key (and request-scoped client id) when no
// trustworthy client IP is available.
export const ANONYMOUS_CLIENT_KEY = "anonymous";

// Resolve the client IP for rate-limiting / per-client keys. On Cloudflare,
// `CF-Connecting-IP` is set by the edge and cannot be spoofed by the client.
// `X-Forwarded-For` is fully client-controlled and MUST NOT be trusted here: an
// attacker could rotate it to mint a fresh rate-limit bucket per request and
// evade the limiter. So we read `cf-connecting-ip` ONLY; when it is absent
// (non-CF / local / the test harness) we collapse to a single fixed bucket
// rather than honoring any client-supplied header. A shared fixed bucket is the
// safe failure mode — worst case all such callers share one limit.
export function resolveClientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") || ANONYMOUS_CLIENT_KEY;
}

// Clamp a raw limit/offset (a query-param string or a tool-arg number) into
// [min, max], falling back to `def` when absent/blank/non-finite. Shared by every
// paginated route + tool so they bound page size identically.
export function clampInt(
  raw: string | number | null | undefined,
  def: number,
  min: number,
  max: number,
): number {
  if (raw == null || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

// Read-only, bounded Substrate/Subtensor methods safe to expose through the
// public proxy. Deliberately excludes heavy/abusable reads (state_getMetadata,
// state_getStorage) and anything mutating — those stay blocked by the allowlist
// plus DENIED_RPC_PREFIXES.
export const SAFE_RPC_METHODS = new Set([
  "chain_getBlock",
  "chain_getBlockHash",
  "chain_getFinalizedHead",
  "chain_getHeader",
  "rpc_methods",
  "state_getRuntimeVersion",
  "system_chain",
  "system_health",
  "system_name",
  "system_properties",
  "system_version",
]);
// Read-only WebSocket subscriptions — WSS-ONLY. The HTTP proxy uses SAFE_RPC_METHODS
// alone (subscriptions need a persistent connection, so they make no sense over HTTP);
// the wss-lb additionally allows these. Their notifications stream upstream→client.
// Deliberately excludes persistent storage subscriptions, which can create
// unbounded upstream watcher state for arbitrary keys.
// All allowed entries are read-only; author_submitAndWatchExtrinsic stays blocked
// by the author_ prefix.
export const SAFE_RPC_SUBSCRIPTIONS = new Set([
  "chain_subscribeNewHeads",
  "chain_subscribeNewHead",
  "chain_unsubscribeNewHeads",
  "chain_subscribeFinalizedHeads",
  "chain_subscribeFinalisedHeads",
  "chain_unsubscribeFinalizedHeads",
  "chain_unsubscribeFinalisedHeads",
  "chain_subscribeAllHeads",
  "chain_unsubscribeAllHeads",
  "state_subscribeRuntimeVersion",
  "state_unsubscribeRuntimeVersion",
]);
export const DENIED_RPC_PREFIXES = [
  "author_",
  "state_call",
  "sudo_",
  "payment_",
  "contracts_",
];
// The WSS proxy's policy, deliberately WIDER than the HTTP proxy's allowlist above.
//
// The two endpoints answer different questions. `/rpc/v1/{network}` serves single
// JSON-RPC calls to callers who picked a method by name, so an 11-entry allowlist is
// a reasonable contract. `wss.metagraph.sh` is a WebSocket URL people point a whole
// Substrate CLIENT at — and every such client opens by fetching metadata and calling
// runtime APIs through `state_call`, then reads storage. Under SAFE_RPC_METHODS none
// of that is possible, so the allowlist would not narrow the WSS endpoint, it would
// end it.
//
// So the WSS side enforces a DENY list instead: nothing that mutates chain state or
// costs an upstream a signature. Everything else — storage reads, runtime calls,
// metadata — is a read, which is what this endpoint advertises itself as.
//
// `state_call` is absent here ON PURPOSE and it is the one real judgement call: it
// executes a runtime API, which is read-only but not free. It is also load-bearing
// for every real client, and the per-IP connect limits plus the pool's own upstream
// rate limits are the controls that bound it — not a method name.
//
// This is enforced in workers/wss-lb.ts. It was NOT enforced at all between the
// Railway retirement and this change: the Worker imported only MAX_RPC_BODY_BYTES,
// so `author_submitExtrinsic` and `sudo_*` were proxied to five upstream providers
// under our IP reputation. The migration note in that file lists what deliberately
// changed and does not mention the policy, which is how a silent drop reads.
export const WSS_DENIED_RPC_PREFIXES = [
  "author_",
  "sudo_",
  "payment_",
  "contracts_",
];
// A second, narrower allowlist for the public RPC proxy (#4344/9.2, design
// spike in docs/block-explorer-data-model.md): storage-key reads take a
// caller-supplied key/prefix with no natural bound, unlike every SAFE_RPC_METHODS
// entry. Membership here is NOT sufficient on its own -- the handler additionally
// requires param-shape validation and a separate, stricter rate-limit budget
// (STATE_QUERY_RATE_LIMITER) before forwarding. state_getPairs is deliberately
// excluded: it has no caller-side pagination at all and can return an entire
// pallet's storage (keys AND values) under a shallow prefix in one response --
// state_getKeysPaged already covers the legitimate "enumerate a prefix" use case
// with a bounded page size.
export const SAFE_RPC_STATE_QUERY_METHODS = new Set([
  "state_getStorage",
  "state_getKeysPaged",
]);
// A real storage key is at most two twox128 hashes (16 bytes each) plus one
// hashed map key -- even a Blake2_128Concat key on a 32-byte AccountId stays
// well under 128 bytes decoded. 256 bytes decoded (512 hex chars + "0x") is a
// generous ceiling above any real key/prefix, not a bound anyone legitimate
// would hit.
export const MAX_STATE_QUERY_KEY_HEX_CHARS = 512;
// state_getKeysPaged's caller-supplied page-size `count` is clamped (not
// rejected) to this ceiling, mirroring how paginated REST routes in this repo
// clamp rather than error on an over-large `?limit` (clampInt above).
export const MAX_STATE_QUERY_KEYS_PAGE_SIZE = 250;
// Post-fetch response-size cap for state-query methods specifically (separate
// from any general proxy behavior): even with the page-size clamped, cap the
// decoded upstream body so a pathological prefix can't relay an oversized
// payload to the client. Same order of magnitude as the general proxy's 64 KB
// *request* cap.
export const MAX_STATE_QUERY_RESPONSE_BYTES = 262144; // 256 KB
export const MAX_RPC_BODY_BYTES = 65536;
export const METAGRAPH_LATEST_KEY = "metagraph:latest";
export const MAX_WEBHOOK_BODY_BYTES = 8192;
export const MAX_ASK_BODY_BYTES = 4096;
export const WEBHOOK_SUBSCRIPTION_TOKEN_HEADER =
  "x-metagraph-webhook-subscription-token";
// account_events_daily rollup trigger (#4832 gap-closure). Shared by
// data-api.ts's handler (validates it) and api.ts's Worker-native cron
// dispatch (sets it on the synthetic internal request — the former
// rollup-account-events-daily.yml GitHub Actions workflow used to set it on
// its public curl call instead).
export const ROLLUP_TOKEN_HEADER = "x-rollup-sync-token";
// Dormant subscriptions self-clean after 180 days; the publish-time dispatcher
// refreshes the TTL on each successful delivery.
export const WEBHOOK_TTL_SECONDS = 180 * 24 * 60 * 60;
export const TRUSTED_RPC_UPSTREAM_ORIGINS = new Set([
  "https://archive.chain.opentensor.ai",
  "https://bittensor-finney.api.onfinality.io",
  "https://bittensor-public.nodies.app",
  "https://entrypoint-finney.opentensor.ai",
  "https://lite.chain.opentensor.ai",
  // Bittensor testnet base-layer RPC + WSS (the /rpc/v1/test + test-wss pools);
  // verified testnet genesis 0x8f9cf8…, distinct from finney. WSS endpoints
  // confirmed (101 Switching Protocols). See registry/native/test-base-endpoints.json.
  "https://test.finney.opentensor.ai",
  "https://test.chain.opentensor.ai",
  "wss://test.finney.opentensor.ai",
  "wss://test.chain.opentensor.ai",
  "wss://archive.chain.opentensor.ai",
  "wss://bittensor-finney.api.onfinality.io",
  "wss://entrypoint-finney.opentensor.ai",
  "wss://lite.chain.opentensor.ai",
  // The first-party pruned RPC node (#4965) used to be listed here. The box was
  // decommissioned in metagraphed-infra#225 and the hostname now answers
  // Cloudflare error 1033 / HTTP 530 on every request -- the tunnel origin is
  // gone. Removed rather than left allowlisted: a dead entry here is one the
  // pool can still rank, which is exactly what happened (see the PR).
]);
