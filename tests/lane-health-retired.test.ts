// A deleted lane's last verdict was served forever (#10222).
//
// THE BUG. `loadLatestLaneHealth` takes the newest row per lane with no liveness
// bound. That is correct while a producer exists -- the newest thing it said IS the
// current truth. It inverts the moment the producer is deleted, because no future
// tick can revise the row. #10167 removed the reconciler, the parity sweep and the
// mirror-lag watchdog; `neon-parity` went on reporting `stale` with deficits measured
// against a D1 that was itself deleted the next day, so `stale_lane_count` could
// never return to zero on `/api/v1/self-health` or `get_self_health`.
//
// WHY THE LIST IS TIED TO FILES. A hand-maintained "ignore these" list is exactly the
// shape that rots into suppression: someone adds a noisy lane, the producer keeps
// running, and the alarm is gone. Pinning each entry to a file that must NOT exist
// makes the claim checkable -- a lane can only be retired if the thing that wrote it
// is genuinely gone, and resurrecting a producer fails here until its name is removed.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, test } from "vitest";
import { PRODUCER_CADENCE_SECS } from "../src/producer-cadence.ts";
import { NATIVE_ROLE_DEFAULTS } from "../src/native-runtime-settings.ts";
import {
  RETIRED_LANES,
  RETIRED_LANE_PREFIXES,
  isRetiredLane,
  loadLatestLaneHealth,
  type LaneHealthRecord,
} from "../src/lane-health.ts";
import { neonLaneKey } from "../src/neon-write.ts";
import {
  DEAD_LETTER_LANE_NAMES,
  isDeadLetterQueue,
} from "../src/dead-letter.ts";
import { RAW_CAPTURE_STATE_NEON_LANE } from "../src/capture-state-neon-write.ts";
import { NEURONS_NEON_LANE } from "../src/neurons-neon-write.ts";
import { TAO_USD_INDEX_NEON_LANE } from "../src/tao-usd-index.ts";
import { EXPECTED_POLLER_LANES } from "../src/poller-lane-health.ts";
import { LANE_PRODUCER } from "../src/producer-cadence.ts";
import {
  LANE_ALARM_MIN_STALE_MS,
  laneAlarmQualified,
} from "../src/lane-alarm.ts";

/** Each retired lane, and the producer whose deletion justifies retiring it.
 * `null` marks the one entry whose producer was a KEY SPELLING rather than a
 * file -- the pre-#10851 buffer flush wrote per-lane verdicts under the bare
 * statement tag -- justified below by a code assertion instead: the live
 * writer provably files under the `neon:` prefix. */
const PRODUCERS: Record<string, string | null> = {
  "neon-parity": "src/neon-parity.ts",
  "neon-mirror-lag": "src/neon-mirror-lag.ts",
  "neon:backfill:": "src/neon-backfill.ts",
  "raw-capture-state": null,
  // Same #10851 key change, two more spellings -- justified by the code
  // assertion below rather than by a deleted file.
  neurons: null,
  "tao-usd-index": null,
  // Its producer was a QUEUE, not a file -- justified by the code assertion
  // below: nothing can write a `*-dlq` lane that DEAD_LETTER_LANES no longer
  // names.
  "revenue-probes-dlq": null,
  // The same #10851 key change again, and the two the 2026-08-12 sweep missed
  // -- justified by the DERIVED assertion below rather than by a deleted file.
  "nominator-positions": null,
  "validator-nominator-counts": null,
  "neon:buffer-flush": null,
  "neon:tao-usd-index": null,
  // The stake sync lanes (MET-7467). The poller's own scan verdicts had an
  // external producer, so they are justified by the code assertion below: no
  // cadence is declared for them and the poller is no longer expected to
  // report them.
  "hotkey-alpha": null,
  "validator-nominators": null,
  "self-stake": null,
  // The ledger mirror that planned these writes retired with account-balances.
  "neon:hotkey-alpha": "src/ledger-neon-write.ts",
  "neon:hotkey-alpha-pass": "src/ledger-neon-write.ts",
  "neon:validator-nominator-counts": "src/ledger-neon-write.ts",
  "neon:validator-nominator-counts-pass": "src/ledger-neon-write.ts",
  "neon:nominator-positions": "src/nominator-positions-neon-write.ts",
  "neon:nominator-positions-pass": "src/nominator-positions-neon-write.ts",
  "neon:nominator-positions-prune": "src/nominator-positions-neon-write.ts",
  "neon:self-stake": "src/nominator-positions-neon-write.ts",
  "neon:nominator-positions-coverage": "src/nominator-positions-neon-write.ts",
  "neon:nominator-positions-normalize": "src/nominator-positions-neon-write.ts",
  "neon:self-stake-prune": "src/nominator-positions-neon-write.ts",
  "hotkey-alpha-staleness": "src/hotkey-alpha-staleness-watchdog.ts",
  "nominator-positions-staleness":
    "src/nominator-positions-staleness-watchdog.ts",
  "validator-nominator-counts-staleness":
    "src/validator-nominator-counts-staleness-watchdog.ts",
  // The decode container's five passes, read by one watchdog (#13592-#13596).
  "container:": "src/container-lane-watchdog.ts",
  // The lakehouse seam (ADR 0033, #13591).
  "lakehouse-seam": "src/lakehouse-seam-watchdog.ts",
  // The private poller's archive lane (#13597): its producer is not in this
  // repository, so it is justified by the code assertion below.
  "chain-archive": null,
  // The account-balances ledger (state.balances replaces it). The poller's
  // scan verdict had an external producer, justified by the code assertion
  // below; the route's Neon write and its pass tally went with the ledger
  // mirror, and the watchdog with its file.
  "account-balances": null,
  "neon:account-balances": "src/ledger-neon-write.ts",
  "neon:account-balances-pass": "src/ledger-neon-write.ts",
  "account-balances-staleness": "src/account-balances-staleness-watchdog.ts",
};

/**
 * The lanes whose Neon writes go through the write-behind buffer, read from the
 * DEPLOYED settings rather than hand-copied into this file: the native role
 * defaults, which replaced the retired Worker configs' vars.
 *
 * The UNION across the three owners, not one of them and not an equality
 * assertion between them. Each owner sets its own `NEON_WRITE_BUFFER_LANES`
 * and they are free to differ -- but `RETIRED_LANES` is global, so a lane
 * buffered by any one of them is a lane whose bare spelling this rule must
 * classify. Reading a single owner would sample the set that the rule below
 * exists to stop anyone sampling.
 */
function bufferedLanes(): string[] {
  const lanes = new Set<string>();
  for (const settings of Object.values(NATIVE_ROLE_DEFAULTS)) {
    const configured = (settings as Record<string, string | undefined>)
      .NEON_WRITE_BUFFER_LANES;
    for (const lane of (configured ?? "").split(",")) {
      if (lane.trim()) lanes.add(lane.trim());
    }
  }
  return [...lanes].sort();
}

function fakeDb(rows: Record<string, unknown>[]) {
  return { latest: async () => rows };
}

const row = (lane: string, verdict = "stale", checked_at = 1) => ({
  lane,
  verdict,
  age_ms: 1,
  detail: "d",
  checked_at,
});

describe("retired lanes (#10222)", () => {
  test("every retired name is justified by a producer that no longer exists", () => {
    const names = [...RETIRED_LANES, ...RETIRED_LANE_PREFIXES];
    assert.ok(names.length > 0, "the list is not empty -- otherwise vacuous");
    for (const name of names) {
      assert.ok(
        name in PRODUCERS,
        `${name} names the producer it retires (or null with a code assertion)`,
      );
      const producer = PRODUCERS[name];
      if (producer === null) continue; // justified by its own test below
      assert.equal(
        existsSync(new URL(`../${producer}`, import.meta.url)),
        false,
        `${producer} is gone -- ${name} may only be retired because nothing writes it`,
      );
    }
  });

  test("the bare #10851 spellings cannot be written by the live writer", () => {
    // Every one of these lanes still runs -- what changed in #10851 is the KEY
    // its verdicts land under. Retiring the bare spelling silences a row
    // frozen at that deploy; the prefixed lane stays watched, and was `ok` on
    // the same production read that showed these three stuck.
    for (const lane of [
      RAW_CAPTURE_STATE_NEON_LANE,
      NEURONS_NEON_LANE,
      TAO_USD_INDEX_NEON_LANE,
    ]) {
      assert.equal(isRetiredLane(lane), true, `${lane} (bare) is retired`);
      assert.equal(
        isRetiredLane(neonLaneKey(lane)),
        lane === TAO_USD_INDEX_NEON_LANE,
        `${neonLaneKey(lane)} follows the current writer`,
      );
    }
  });

  test("the retired stake lanes have no producer left to write them", () => {
    // The poller lanes: no declared cadence and no expectation that the poller
    // reports them, so a verdict under their names has no writer.
    for (const lane of [
      "hotkey-alpha",
      "validator-nominators",
      "self-stake",
      "account-balances",
    ]) {
      assert.equal(lane.replaceAll("-", "_") in PRODUCER_CADENCE_SECS, false);
      assert.equal(
        (EXPECTED_POLLER_LANES as readonly string[]).includes(lane),
        false,
        lane,
      );
      assert.equal(isRetiredLane(lane), true, lane);
    }
    // The ledger mirror is gone, so nothing files a verdict under its keys.
    for (const lane of [
      "hotkey-alpha",
      "validator-nominator-counts",
      "account-balances",
    ]) {
      assert.equal(isRetiredLane(neonLaneKey(lane)), true, lane);
      assert.equal(isRetiredLane(`${neonLaneKey(lane)}-pass`), true, lane);
    }
  });

  test("a dead-letter lane whose QUEUE was deleted cannot be written", () => {
    // #11254 collapsed four probe dead letters into one `probe-jobs-dlq` and
    // deleted `revenue-probes` from the account. `handleDeadLetterBatch` is the
    // ONLY writer for a `*-dlq` lane and it keys off DEAD_LETTER_LANES, so a
    // queue no longer in that map can produce no verdict at all -- which is
    // this list's criterion, reached through code rather than a deleted file.
    assert.equal(isDeadLetterQueue("revenue-probes-dlq"), false);
    assert.equal(DEAD_LETTER_LANE_NAMES.has("revenue-probes-dlq"), false);
    assert.equal(isRetiredLane("revenue-probes-dlq"), true);
    // ...and the lane that REPLACED it stays watched. Retiring the survivor
    // would be suppression rather than cleanup, and it has a live writer.
    assert.equal(isDeadLetterQueue("probe-jobs-dlq"), true);
    assert.equal(isRetiredLane("probe-jobs-dlq"), false);
  });

  test("retiring the buffer preserves historical alias classification and live producer alerts", () => {
    // THE RULE THE LIST ABOVE WAS MISSING, and the reason #11268/#11269 were
    // filed three days after the fossils they name were created.
    //
    // #10851 moved the buffer flush onto `neonLaneKey`, so every buffered
    // lane's verdict now lands under `neon:<lane>`. For a bare spelling that
    // leaves exactly one possible writer: the POLLER, which reports its own
    // scan outcome ("120221 scanned, 130194 written, 0 error(s)") under its
    // lane name. Poller lane names ARE the producer names -- that is what
    // PRODUCER_CADENCE_SECS is keyed by, stated in its own doc comment -- so a
    // buffered lane whose bare name is not a producer has no writer at all.
    //
    // NOT CIRCULAR, and this is the part that matters. PRODUCER_CADENCE_SECS is
    // maintained for a different purpose (silence floors) and cross-checked
    // against each `*-staleness-watchdog.ts` threshold in
    // tests/lane-silence-cadence.test.ts, so it is an independent artifact
    // rather than a restatement of this list. The classification was then
    // MEASURED: on 2026-08-15 production `lane_health` held exactly five bare
    // lanes frozen at the #10851 deploy -- raw-capture-state, neurons,
    // tao-usd-index, nominator-positions, validator-nominator-counts -- and
    // exactly the other five buffered lanes were live that hour. Ten of ten.
    //
    // Derived rather than listed, because the list is what failed: the three
    // retired on 2026-08-12 were the ones ALARMING that day, and the two daily
    // lanes had not yet crossed a 24h bound. Any future key change is caught
    // here on the commit that makes it, not on whatever schedule the slowest
    // affected producer happens to run at.
    const fossils: string[] = [];
    const live: string[] = [];
    const STAKE_LEDGERS = [
      "hotkey-alpha",
      "nominator-positions",
      "validator-nominator-counts",
    ];
    assert.deepEqual(bufferedLanes(), []);
    // Keep the measured legacy aliases covered after production stops
    // buffering; removing a connection must not silently mute producer alerts.
    for (const lane of [
      "account-balances",
      "account-identity",
      "hotkey-alpha",
      "neurons",
      "nominator-positions",
      "subnet-hyperparams",
      "subnet-identity",
      "tao-usd-index",
      "validator-nominator-counts",
    ]) {
      const hasProducer = lane.replaceAll("-", "_") in PRODUCER_CADENCE_SECS;
      (hasProducer ? live : fossils).push(lane);
      assert.equal(
        isRetiredLane(lane),
        !hasProducer,
        hasProducer
          ? `${lane} is written by the poller under its bare name -- retiring it would be suppression`
          : `${lane} is buffered and has no producer of its own name, so since #10851 nothing writes the bare spelling: retire it in RETIRED_LANES`,
      );
      // TAO/USD writes directly to D1 and no longer emits a flush verdict,
      // and the stake ledgers' writers retired with their lanes (MET-7467),
      // as the account-balances one did with its own. Other prefixed writers
      // still record their own durable write result.
      assert.equal(
        isRetiredLane(neonLaneKey(lane)),
        lane === TAO_USD_INDEX_NEON_LANE ||
          STAKE_LEDGERS.includes(lane) ||
          lane === "account-balances",
        `${neonLaneKey(lane)} follows the current writer`,
      );
    }
    // Non-vacuity, on both sides. An empty `fossils` would pass the loop while
    // proving nothing, and an empty `live` would mean the producer table had
    // been emptied rather than that the rule holds.
    // `raw-capture-state` was here until it stopped being a buffered lane at
    // all: its watermark is read back by its own producer one tick later, so
    // NEVER_BUFFER_LANES now refuses it and it leaves `bufferedLanes()`
    // entirely. It is NOT un-retired by that -- both write paths key through
    // `neonLaneKey`, so the bare spelling still has no writer -- it is simply
    // out of scope for a rule about buffered lanes. The test just below still
    // pins the bare key as retired.
    // `hotkey-alpha` was live until its poller lane retired (MET-7467).
    // `account-balances` was live until its lane retired (state.balances).
    assert.deepEqual(fossils, [
      "account-balances",
      "hotkey-alpha",
      "neurons",
      "nominator-positions",
      "tao-usd-index",
      "validator-nominator-counts",
    ]);
    assert.deepEqual(live, [
      "account-identity",
      "subnet-hyperparams",
      "subnet-identity",
    ]);
  });

  test("retired flush verdicts have no configured buffer", () => {
    for (const settings of Object.values(NATIVE_ROLE_DEFAULTS))
      assert.equal(
        (settings as Record<string, string | undefined>)
          .NEON_WRITE_BUFFER_LANES ?? "",
        "",
      );
    assert(isRetiredLane("neon:buffer-flush"));
    assert(isRetiredLane("neon:tao-usd-index"));
    assert.equal(isRetiredLane("watchdog:tao-usd-index"), false);
    assert.equal(isRetiredLane("table-freshness"), false);
  });

  test("obsolete flush records cannot hide a current price watchdog failure", async () => {
    const lanes = await loadLatestLaneHealth(
      fakeDb([
        row("neon:buffer-flush", "ok"),
        row("neon:tao-usd-index", "ok"),
        row("watchdog:tao-usd-index", "stale"),
        row("neon:neurons", "stale"),
      ]),
    );
    assert.deepEqual(Object.keys(lanes).sort(), [
      "neon:neurons",
      "watchdog:tao-usd-index",
    ]);
    assert.equal(lanes["watchdog:tao-usd-index"].verdict, "stale");
    assert.equal(lanes["neon:neurons"].verdict, "stale");
  });

  test("the POLLER's own bare lanes are NOT retired", () => {
    // The distinction this list turns on. The poller carries its own scan
    // outcome under each lane's bare name ("558009 scanned, 366107 written"),
    // so every lane it is still expected to report has a live writer and
    // retiring it would be suppression, not cleanup.
    for (const lane of EXPECTED_POLLER_LANES)
      assert.equal(isRetiredLane(lane), false, lane);
  });

  test("raw-capture-state (bare) cannot be written by the live writer", () => {
    // The bare spelling's producer was the pre-#10851 flush; since #10851
    // both writers key through neonLaneKey, so every verdict for this lane
    // lands under the prefix. Retiring the bare key silences a row frozen at
    // that deploy — not a live signal. The prefixed lane stays watched.
    assert.equal(
      neonLaneKey(RAW_CAPTURE_STATE_NEON_LANE),
      "neon:raw-capture-state",
    );
    assert.equal(isRetiredLane(RAW_CAPTURE_STATE_NEON_LANE), true);
    assert.equal(isRetiredLane("neon:raw-capture-state"), false);
  });

  test("isRetiredLane matches the families and nothing else", () => {
    assert.equal(isRetiredLane("neon-parity"), true);
    assert.equal(isRetiredLane("neon-mirror-lag"), true);
    assert.equal(isRetiredLane("neon:backfill:tao_usd_index"), true);
    assert.equal(isRetiredLane("neon:backfill:surface_checks"), true);
    // The live `neon:<lane>` mirrors share a prefix with the retired backfills and
    // must NOT be caught: src/neon-write.ts builds them as `neon:${lane}`, and they
    // are the only writers left for those tables.
    assert.equal(isRetiredLane("neon:account-identity"), false);
    assert.equal(isRetiredLane("neon:neurons-prune"), false);
    assert.equal(isRetiredLane("neon:backfill"), false);
    assert.equal(isRetiredLane("neon-parity-2"), false);
    assert.equal(isRetiredLane("table-freshness"), false);
  });

  test("the serving read drops retired lanes and keeps live ones", async () => {
    const lanes = await loadLatestLaneHealth(
      fakeDb([
        row("neon-parity"),
        row("neon-mirror-lag", "ok"),
        row("neon:backfill:tao_usd_index"),
        row("neon:account-identity"),
        row("table-freshness", "ok"),
      ]) as unknown as Parameters<typeof loadLatestLaneHealth>[0],
    );
    assert.deepEqual(Object.keys(lanes).sort(), [
      "neon:account-identity",
      "table-freshness",
    ]);
    // Not a blanket mute: a live lane's `stale` still arrives, which is what makes
    // dropping the retired ones something other than suppression.
    assert.equal(lanes["neon:account-identity"]?.verdict, "stale");
  });

  test("a retired lane cannot make stale_lane_count non-zero on its own", async () => {
    const lanes = await loadLatestLaneHealth(
      fakeDb([
        row("neon-parity"),
        row("neon:backfill:surface_checks"),
      ]) as unknown as Parameters<typeof loadLatestLaneHealth>[0],
    );
    assert.deepEqual(lanes, {});
  });

  test("chain-archive has no producer this repository expects", () => {
    // Its writer is the private poller's archive lane, reporting through the
    // permissive poller lane-health route, so no file here can be shown gone.
    // What can be shown is that nothing here waits for it: no declared
    // cadence, no silence floor, and no expectation that the poller reports
    // it. The deployment that stopped starting it is subnet-ops #35350.
    assert.equal("chain_archive" in PRODUCER_CADENCE_SECS, false);
    assert.equal("chain-archive" in LANE_PRODUCER, false);
    assert.equal(
      (EXPECTED_POLLER_LANES as readonly string[]).includes("chain-archive"),
      false,
    );
    assert.equal(isRetiredLane("chain-archive"), true);
  });

  test("the container family is retired by prefix and catches nothing else", () => {
    for (const lane of [
      "container:decode",
      "container:daily-rollup",
      "container:state-mirror",
      "container:account-events-rollup",
      "container:account-summary",
    ])
      assert.equal(isRetiredLane(lane), true, lane);
    assert.equal(isRetiredLane("container"), false);
    assert.equal(isRetiredLane("container-lanes-2"), false);
    assert.equal(isRetiredLane("chain-detail"), false);
    assert.equal(isRetiredLane("chain-detail-staleness"), false);
  });
});

// What the retirement is FOR: the lane alarm (src/lane-alarm.ts) reads the
// newest verdict per lane through loadLatestLaneHealth, and a lane whose
// producer is gone can never write the `ok` that closes its issue. These are
// the rows that opened #13591-#13597, each with the verdict it really carried.
describe("a retired lane's frozen finding raises no lane alarm (#13591-#13597)", () => {
  const NOW = 1_800_000_000_000;
  const RUN_SINCE = NOW - 2 * LANE_ALARM_MIN_STALE_MS;
  const RETIRED_FINDINGS: Record<string, "stale" | "unknown"> = {
    "chain-archive": "stale",
    "lakehouse-seam": "unknown",
    "container:decode": "unknown",
    "container:daily-rollup": "unknown",
    "container:state-mirror": "unknown",
    "container:account-events-rollup": "unknown",
    "container:account-summary": "unknown",
  };
  const LIVE_LANE = "chain-detail-staleness";
  const rows = [
    ...Object.entries(RETIRED_FINDINGS).map(([lane, verdict]) =>
      row(lane, verdict, NOW - 60_000),
    ),
    row(LIVE_LANE, "stale", NOW - 60_000),
  ];

  /** The lanes the alarm would raise for `latest`: every finding has run
   * longer than the minimum, and none has a calibrated silence cadence. */
  function alarming(latest: Record<string, LaneHealthRecord>): string[] {
    const run = { since: RUN_SINCE, ticks: 8 };
    const runsFor = (verdict: string) =>
      Object.fromEntries(
        rows.filter((r) => r.verdict === verdict).map((r) => [r.lane, run]),
      );
    return laneAlarmQualified({
      latest,
      runs: runsFor("stale"),
      unknownRuns: runsFor("unknown"),
      observedMaxGap: {},
      nowMs: NOW,
      minStaleMs: LANE_ALARM_MIN_STALE_MS,
    })
      .map((alarm) => alarm.lane)
      .sort();
  }

  test("the same rows alarm every lane when nothing filters them", () => {
    // The fixture is discriminating: read without the retirement rule, each
    // retired row qualifies exactly as it did in production. So the test below
    // can only pass because the rule dropped them, and removing any of the
    // new RETIRED_LANES entries (or the `container:` prefix) puts that lane
    // back into its result.
    const unfiltered = Object.fromEntries(
      rows.map((r) => [r.lane, r as LaneHealthRecord]),
    );
    assert.deepEqual(
      alarming(unfiltered),
      [...Object.keys(RETIRED_FINDINGS), LIVE_LANE].sort(),
    );
  });

  test("through the serving read, only the live lane's stale row alarms", async () => {
    for (const lane of Object.keys(RETIRED_FINDINGS))
      assert.equal(isRetiredLane(lane), true, `${lane} is retired`);
    const latest = await loadLatestLaneHealth(
      fakeDb(rows) as unknown as Parameters<typeof loadLatestLaneHealth>[0],
    );
    assert.deepEqual(alarming(latest), [LIVE_LANE]);
  });
});
