// When a subnet was registered or deregistered (#10262).
//
// ## Where the signal comes from, and why it needs no producer change
//
// The obvious source would be `subnet_hyperparams` -- one row per live subnet.
// It cannot work: nothing prunes that table (#10259 is exactly that gap), so a
// deregistered subnet's row stays forever and its disappearance is never
// observable. Using it would be circular.
//
// Compare the newest complete metagraph pass with the independent active
// registrations. The captures can straddle a change, so wait for agreement
// before diffing the observation against the last recorded set.
//
// ## The gate that makes this safe
//
// A netuid missing because the scan DIED is not a deregistration, and this
// table is append-only, so a false `deregistered` row is permanent. The scan
// does die: `lane_health` recorded `scan Delegates: Encountered an error
// iterating over storage` twice within one hour on 2026-08-08.
//
// Keep the minimum pass size as a backstop, including on installations
// without a registration store. Where bound, the store must confirm every
// ID. Even a single substitution can hide a missing subnet at full count.
//
// This is the same distinction #10236's registry resync had to make between an
// empty listing and an unreachable one -- absence is only meaningful when you
// know you looked properly.
import { SUBNET_LIFECYCLE_EVENTS } from "../schemas-src/routes/subnet-lifecycle.ts";
import { laneHealthStore } from "./lane-health-store.ts";
import { recordLaneVerdict, type LaneHealthDb } from "./lane-health.ts";
import { readStore } from "./read-store.ts";
import { NEURONS_COVERAGE_FLOOR_NETUIDS } from "./neurons-staleness-watchdog.ts";
import type { NeonWriteEnv } from "./neon-write.ts";
import { selectedNeuronSummaryStore } from "./neuron-summary-store.ts";
import { selectedSubnetStateStore } from "./subnet-state-store.ts";
import { selectedNativeProducerStore } from "./native-producer-store.ts";
import { lifecycleValidityPredicate } from "./subnet-lifecycle-read.ts";

export const SUBNET_LIFECYCLE_LANE = "subnet-lifecycle";

/** The event vocabulary is declared once, in the schema that publishes it.
 * Restating the union here would be a second source for a closed set -- the
 * class `validate:schema-vocabularies` exists to catch. */
export type SubnetLifecycleEventName = (typeof SUBNET_LIFECYCLE_EVENTS)[number];

export interface SubnetLifecycleEvent {
  netuid: number;
  event: SubnetLifecycleEventName;
  block_number: number | null;
  predates_capture: boolean;
}

export interface SubnetLifecycleDiff {
  events: SubnetLifecycleEvent[];
  /** True when this is the first run and the table is being seeded. */
  seeded: boolean;
}

/**
 * The rule alone: two netuid sets in, the events between them out.
 *
 * `known` is the set the table currently believes is live -- netuids whose
 * newest event is `registered`. `observed` is what the latest complete pass
 * actually saw.
 *
 * FIRST RUN SEEDS RATHER THAN REGISTERS. With an empty table every live subnet
 * would otherwise be reported as newly registered at the moment the lane was
 * deployed, which is false and, in an append-only table, permanently so. The
 * seed rows carry `predates_capture: true` and no block, which is the honest
 * statement: these existed before anything was watching.
 */
export function diffSubnetSets(
  known: ReadonlySet<number>,
  observed: ReadonlySet<number>,
  blockNumber: number | null = null,
): SubnetLifecycleDiff {
  const seeded = known.size === 0;
  const events: SubnetLifecycleEvent[] = [];
  for (const netuid of [...observed].sort((a, b) => a - b)) {
    if (known.has(netuid)) continue;
    events.push({
      netuid,
      event: "registered",
      // A seeded row cannot claim a block: the registration happened before
      // this lane existed, and the current head is not when it happened.
      block_number: seeded ? null : blockNumber,
      predates_capture: seeded,
    });
  }
  if (!seeded) {
    // Deregistrations are never emitted on the seeding run: an empty `known`
    // set means nothing is known to have left, not that everything did.
    for (const netuid of [...known].sort((a, b) => a - b)) {
      if (observed.has(netuid)) continue;
      events.push({
        netuid,
        event: "deregistered",
        block_number: blockNumber,
        predates_capture: false,
      });
    }
  }
  return { events, seeded };
}

/** One line naming the netuids, because a count sends nobody anywhere. */
export function lifecycleDetail(
  diff: SubnetLifecycleDiff,
  observedCount: number,
): string {
  if (diff.seeded) {
    return `seeded ${diff.events.length} subnet(s) as predating capture`;
  }
  if (diff.events.length === 0) return `no change, ${observedCount} subnet(s)`;
  const by = (name: SubnetLifecycleEventName) =>
    diff.events.filter((e) => e.event === name).map((e) => e.netuid);
  const parts: string[] = [];
  const reg = by("registered");
  const dereg = by("deregistered");
  if (reg.length > 0) parts.push(`registered ${reg.join(",")}`);
  if (dereg.length > 0) parts.push(`deregistered ${dereg.join(",")}`);
  return `${parts.join("; ")} (${observedCount} subnet(s) observed)`;
}

export interface SubnetLifecycleDeps {
  laneHealthDb?: LaneHealthDb | null;
  now?: () => number;
  coverageFloor?: number;
  /** The write runner. `readStore`'s handle exposes all()/first() and no run()
   * -- it is a READ store, deliberately -- so the append needs its own. */
  sql?: { unsafe(text: string, values?: unknown[]): Promise<unknown> } | null;
}

/**
 * One tick. Returns a summary rather than throwing, like the rest of the family.
 */
export async function runSubnetLifecycleLane(
  env: NeonWriteEnv | null | undefined,
  deps: SubnetLifecycleDeps = {},
): Promise<Record<string, unknown>> {
  const now = deps.now ?? Date.now;
  const floor = deps.coverageFloor ?? NEURONS_COVERAGE_FLOOR_NETUIDS;
  const native = selectedNeuronSummaryStore(env);
  const db = readStore(env, ["subnet_lifecycle"]);
  if (!native || !db?.query) return { ok: false, reason: "no store bound" };

  const record = async (
    verdict: "ok" | "stale" | "unknown",
    detail: string,
  ): Promise<void> => {
    await recordLaneVerdict(laneHealthStore(env, deps.laneHealthDb), {
      lane: SUBNET_LIFECYCLE_LANE,
      verdict,
      age_ms: null,
      detail,
      checked_at: now(),
    });
  };

  try {
    // Receipt-backed distinct-row completeness: a recent partial pass above
    // the coverage floor is not evidence that missing subnets left.
    const pass = await native.observedPass?.();
    if (pass?.rows === null) {
      await record("unknown", "Metagraph walk in progress. No events written.");
      return { ok: true, alerted: false, reason: "in_progress" };
    }
    const observedRows = pass?.rows ?? (await native.completeRows());
    const observed = new Set<number>();
    let blockNumber: number | null = null;
    let invalid = false;
    for (const row of observedRows) {
      const cell = row.netuid;
      const netuid =
        typeof cell === "string" && /^\d+$/.test(cell) ? Number(cell) : cell;
      if (
        typeof netuid !== "number" ||
        !Number.isInteger(netuid) ||
        netuid < 0 ||
        netuid > 65535
      ) {
        invalid = true;
        continue;
      }
      observed.add(netuid);
      const block = Number(row.block_number);
      if (
        Number.isFinite(block) &&
        (blockNumber === null || block > blockNumber)
      ) {
        blockNumber = block;
      }
    }

    const partial = async (detail: string) => {
      await record("stale", `partial: ${detail} -- no events written`);
      return {
        ok: true,
        alerted: true,
        reason: "partial",
        observed: observed.size,
      };
    };
    if (invalid) return partial("invalid metagraph ID");
    if (observed.size < floor)
      return partial(`${observed.size} netuid(s) under the ${floor} floor`);

    const state = selectedSubnetStateStore(env);
    if (state) {
      const membership = await state.owners().catch(() => null);
      if (!membership) return partial("registrations unavailable");
      const active = new Set(membership.rows.map((row) => row.netuid));
      if (
        !active.has(0) ||
        active.size !== membership.rows.length ||
        active.size !== observed.size ||
        [...active].some((id) => !observed.has(id))
      ) {
        return partial(
          `metagraph and registration IDs disagree (${observed.size} observed, ${active.size} active)`,
        );
      }
    }

    // What the table currently believes: netuids whose NEWEST event is a
    // registration. DISTINCT ON is the same shape loadLatestLaneHealth uses.
    const knownRows = await db.query(
      "SELECT netuid,event FROM (SELECT netuid,event,ROW_NUMBER() OVER " +
        "(PARTITION BY netuid ORDER BY observed_at DESC,id DESC) AS rank FROM subnet_lifecycle " +
        `WHERE ${lifecycleValidityPredicate(env)}) ` +
        "WHERE rank=1 ORDER BY netuid",
    );
    const known = new Set<number>();
    for (const row of knownRows) {
      if (String(row.event) !== "registered") continue;
      const netuid = Number(row.netuid);
      if (Number.isInteger(netuid)) known.add(netuid);
    }

    const diff = diffSubnetSets(known, observed, blockNumber);
    if (diff.events.length > 0) {
      const nativeWriter = selectedNativeProducerStore(env, [
        "subnet_lifecycle",
      ]);
      // The native producer store is the only writer: the Hyperdrive runner
      // retired with phase 8.
      const sql =
        deps.sql ?? (nativeWriter ? { unsafe: nativeWriter.run } : null);
      if (!sql) throw new Error("Native lifecycle writer is unavailable");
      for (const event of diff.events) {
        await sql.unsafe(
          "INSERT INTO subnet_lifecycle (netuid, event, block_number, observed_at, predates_capture)" +
            " VALUES ($1, $2, $3, $4, $5)",
          [
            event.netuid,
            event.event,
            event.block_number,
            now(),
            event.predates_capture,
          ],
        );
      }
    }

    const detail = lifecycleDetail(diff, observed.size);
    // The registrations against the chain's own add and remove events. The
    // events above are already written: this reports a disagreement between
    // two sources and changes neither.
    const mismatches =
      (await state?.receiptMismatches?.().catch(() => null)) ?? [];
    if (mismatches.length > 0)
      await record(
        "stale",
        `${detail}; registrations and events disagree: ${mismatches.slice(0, 10).join("; ")}`,
      );
    else await record("ok", detail);
    return {
      ok: true,
      alerted: mismatches.length > 0,
      ...(mismatches.length > 0 ? { mismatches: mismatches.length } : {}),
      seeded: diff.seeded,
      events: diff.events.length,
      observed: observed.size,
    };
  } catch (err) {
    return {
      ok: false,
      reason: "query_failed",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
