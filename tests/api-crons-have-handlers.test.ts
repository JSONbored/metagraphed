// Both directions between the api owner's native schedule and the dispatcher
// that runs it (#10815) -- the twin of tests/data-api-crons-have-handlers, and
// the worse of the two failures it guards. The schedule was wrangler.jsonc's
// `triggers.crons` until that Worker retired; the native inventory
// (src/native-cron-definitions.ts) is the declaration now.
//
// On data-api an unrecognised cron fell through to `{ skipped: true }`: a
// no-op, wasteful but harmless. Here it fell through to `runHealthProber`,
// unconditionally, because `*/15 * * * *` was the only one of the 37 with no
// constant and no branch -- it WAS the fall-through. So a typo'd or retired
// expression on this Worker did not go quiet, it ran a real producer that
// writes surface_checks, surface_status, surface_uptime_daily, subnet_snapshots
// and lane_health, on whatever cadence the stray expression happened to have.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "vitest";
import { API_HANDLED_CRONS, cronLabel } from "../workers/api.ts";
import { HEALTH_PROBER_CRON, HEALTH_PRUNE_CRON } from "../workers/config.ts";
import { scheduledCrons } from "./helpers/native-schedule.ts";

describe("the native api schedule and its handlers", () => {
  test("the parse finds the full grid, so the assertions below are real", () => {
    const declared = scheduledCrons();
    assert.ok(
      declared.length >= 30,
      `only ${declared.length} cron(s) in the native schedule -- the read broke`,
    );
    assert.ok(
      API_HANDLED_CRONS.length >= 30,
      `only ${API_HANDLED_CRONS.length} handled crons declared`,
    );
  });

  test("every DECLARED cron resolves to a handled lane", () => {
    const unhandled = scheduledCrons().filter(
      (cron) => !API_HANDLED_CRONS.includes(cron),
    );
    assert.deepEqual(
      unhandled,
      [],
      `these crons are scheduled but API_HANDLED_CRONS does not name ` +
        `them, so dispatchScheduled declines them:\n${unhandled.join("\n")}`,
    );
  });

  test("every HANDLED cron is declared", () => {
    const declared = new Set(scheduledCrons());
    const undeclared = API_HANDLED_CRONS.filter((cron) => !declared.has(cron));
    assert.deepEqual(
      undeclared,
      [],
      `these lanes are handled but never scheduled:\n${undeclared.join("\n")}`,
    );
  });

  test("the health prober's cron is one of the declared set, not the fall-through", () => {
    // THE ACTUAL FIX. Before #10815 this expression had no constant at all --
    // `runHealthProber` sat at the bottom of dispatchScheduled and ran for
    // anything unmatched. Asserting it is a NAMED member of the handled set is
    // what stops it becoming the default again.
    assert.ok(
      API_HANDLED_CRONS.includes(HEALTH_PROBER_CRON),
      "HEALTH_PROBER_CRON must be a declared member of API_HANDLED_CRONS",
    );
    assert.ok(
      scheduledCrons().includes(HEALTH_PROBER_CRON),
      `${HEALTH_PROBER_CRON} must be in the native schedule`,
    );
  });

  test("the handled set has no duplicates", () => {
    // Two entries for one expression would mean two branches believe they own
    // it, and only the first would ever run.
    const seen = new Set(API_HANDLED_CRONS);
    assert.equal(
      seen.size,
      API_HANDLED_CRONS.length,
      "API_HANDLED_CRONS contains a duplicate expression",
    );
  });
  test("an undeclared cron is declined, and does NOT reach the health prober", () => {
    // THE BEHAVIOUR, not just the bookkeeping. Before #10815 this expression
    // would have run runHealthProber -- five tables written on a cadence
    // nobody chose. Exercised through the real `scheduled` export so the guard
    // is what is being tested, not a reimplementation of it.
    return import("../workers/api.ts").then(async ({ default: worker }) => {
      const result = (await worker.scheduled(
        { cron: "7 7 7 7 7", scheduledTime: Date.now() } as never,
        {} as never,
        { waitUntil: () => {} } as never,
      )) as Record<string, unknown>;
      assert.equal(result.ok, false);
      assert.equal(result.skipped, true);
      assert.equal(result.reason, "unknown cron");
    });
  });

  test("an empty cron is declined rather than treated as the prober's", () => {
    return import("../workers/api.ts").then(async ({ default: worker }) => {
      const result = (await worker.scheduled(
        { scheduledTime: Date.now() } as never,
        {} as never,
        { waitUntil: () => {} } as never,
      )) as Record<string, unknown>;
      assert.equal(result.skipped, true);
      assert.equal(result.reason, "unknown cron");
    });
  });
  test("every handled cron has an `if (cron === ...)` branch in the dispatcher", () => {
    // WHAT MAKES API_HANDLED_CRONS LOAD-BEARING. The dispatcher does not read
    // it -- an earlier cut had it decline against the set first, which made the
    // guard at the bottom unreachable, i.e. a branch no test could cover. So
    // the tie between the set and the branches is asserted here instead.
    //
    // An entry with no branch would fall through to the bottom `return
    // { skipped: true }` and simply never run, which is the #10814 failure
    // wearing this file's clothes.
    const source = readFileSync("workers/api.ts", "utf8");
    const branched = new Set(
      [...source.matchAll(/^ {2}if \(cron === (\w+)\) \{/gm)].map((m) => m[1]),
    );
    // 28 since the chain-detail prune retired with its tables and the
    // lakehouse-seam watchdog with the seam.
    assert.ok(
      branched.size >= 28,
      `only ${branched.size} dispatch branches parsed -- the scan broke, so this ` +
        `test is passing on nothing`,
    );
    // HEALTH_PROBER_CRON is branched too, just further down (it guards the
    // firehose bootstrap as well as the prober), so it is expected here.
    assert.ok(
      source.includes("if (cron === HEALTH_PROBER_CRON) {"),
      "the health prober must be a named branch, not the fall-through",
    );
    branched.add("HEALTH_PROBER_CRON");

    const names = new Set(
      [...source.matchAll(/^ {2}([A-Z0-9_]+_CRON),$/gm)].map((m) => m[1]),
    );
    const unbranched = [...names].filter((n) => !branched.has(n));
    assert.deepEqual(
      unbranched,
      [],
      `these are in API_HANDLED_CRONS but no branch dispatches on them, so they ` +
        `would fire and do nothing:\n${unbranched.join("\n")}`,
    );
  });
});

describe("the usage label agrees with dispatch about what ran", () => {
  // #10815 made `dispatchScheduled` explicit -- a branch for HEALTH_PROBER_CRON
  // and an `unknown cron` decline after it -- and left `cronLabel` on the old
  // fall-through. The two then disagreed about the same tick: dispatch reported
  // `{ok: false, reason: "unknown cron"}` while the usage record called it a
  // health-prober run. The label is the only one of the two a reader browsing
  // usage data ever sees.
  test("every declared cron has a label of its own", () => {
    // DERIVED from the schedule, so a cron added tomorrow with no label branch
    // fails here rather than being filed under someone else's lane. This is the
    // same both-directions argument as the handler tests above, for the half
    // that reporting depends on.
    const unlabelled = scheduledCrons().filter(
      (cron) => cronLabel(cron) === "unknown-cron",
    );
    assert.deepEqual(
      unlabelled,
      [],
      `these declared crons fall through to "unknown-cron", so their ticks are ` +
        `recorded under no lane: ${unlabelled.join(", ")}`,
    );
  });

  test("the health prober is labelled by its own branch, not by falling through", () => {
    assert.equal(cronLabel(HEALTH_PROBER_CRON), "health-prober");
  });

  test("an ORPHANED expression is named unknown, not health-prober", () => {
    // The regression. `*/15 * * * *` used to BE the fall-through, so a typo'd or
    // retired expression was both dispatched to and reported as the prober.
    // Dispatch stopped doing that; this is the reporting half.
    for (const orphan of ["44 4 * * *", "*/9 * * * *", "not-a-cron"]) {
      assert.equal(
        cronLabel(orphan),
        "unknown-cron",
        `${orphan} matches no branch and must not borrow a working lane's name`,
      );
    }
  });

  test("a real lane is still labelled, so the above is not vacuous", () => {
    // Guards the guard: if `cronLabel` returned "unknown-cron" for everything,
    // the orphan test would pass while the sweep above failed -- but a reader
    // seeing only this file should be able to tell the two apart.
    assert.equal(cronLabel(HEALTH_PRUNE_CRON), "health-prune");
  });
});
