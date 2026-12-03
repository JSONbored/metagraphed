// The flat account-balances ledger's Neon mirror (metagraphed-infra#336).
//
// `account_balances` is a natural key, a handful of value columns and a
// `captured_at`: no prune, no derived siblings, no second table computed from
// the same body. `hotkey_alpha` and `validator_nominator_counts` shared this
// module until their lanes retired (ADR 0029 phase 3): the state schema's
// stake passes hold what they wrote.
//
// ## It has TWO writers, and both mirror
//
// #9728 was ONE unmirrored writer -- the neuron-daily backfill route -- leaving
// `account_position_daily` 92 rows short in Neon while the row count looked
// nearly right. The table writes from an inline sync branch AND from the
// sync-batches queue consumer, so both call this. A mirror covering one of two
// is a lie the moment traffic takes the other.
//
// ## No prune, and that is a property of the data rather than an omission
//
// It is not a latest-only ledger whose absent rows must be deleted. An account
// that stops holding TAO keeps a row with a zero balance; its readers already
// treat staleness as the signal, so a delete would remove information rather
// than correct it.
//
// The out-of-order guard still applies: the lane retries, and a retried chunk
// arriving after a newer pass must be a no-op rather than a silent regression
// -- both writes would otherwise succeed.

import { selectedNativeWriteRunner } from "./native-producer-store.ts";
import { laneHealthStore } from "./lane-health-store.ts";
import {
  PASS_TABLES,
  writePassTallyToNeon,
  type PassTallyInput,
} from "./pass-completeness.ts";
import {
  recordNeonWriteVerdict,
  writeRowsToNeon,
  type NeonWriteResult,
} from "./neon-write.ts";
import { type HyperdriveLike, type WaitUntilLike } from "./pg-sql.ts";
import {
  neonWriteBufferEnabled,
  neonWriteRunner,
} from "./neon-write-buffer.ts";
import type { LaneHealthDb } from "./lane-health.ts";
import type { NeonWriteEnv } from "./neon-write-buffer.ts";

// ---------------------------------------------------------------------------
// Moved here when D1 was deleted (#10179). These describe the TABLE -- its
// column list, its conflict key, its derivations -- not the store that used to
// hold it, and this module is now the only writer.
// ---------------------------------------------------------------------------

/**
 * The writer's exact column list and order, and the single source the route's
 * validator, the migration's drift test and the producer's payload all agree
 * against.
 *
 * It lives HERE rather than in a reader module because this table has no
 * reader of its own yet: the leaderboard that will consume it composes three
 * separate sources and is a different change. The writer owns the write
 * contract until something reads it.
 */
export const ACCOUNT_BALANCE_INSERT_COLUMNS = [
  "ss58",
  "free_tao",
  "reserved_tao",
  "captured_at",
];

interface LedgerPlan {
  table: string;
  columns: readonly string[];
  conflict: readonly string[];
}

/**
 * One plan per lane, keyed by the lane's `lane_health` name.
 *
 * The conflict keys match each table's PRIMARY KEY in Neon, created 2026-08-07
 * from the store's own DDL. An ON CONFLICT naming columns with no unique index behind
 * them is a runtime error, not a slower query.
 */
export const LEDGER_MIRROR_PLANS: Readonly<Record<string, LedgerPlan>> = {
  "account-balances": {
    table: "account_balances",
    columns: ACCOUNT_BALANCE_INSERT_COLUMNS,
    conflict: ["ss58"],
  },
};

export interface LedgerMirrorDeps {
  sql?: { unsafe(text: string, values?: unknown[]): Promise<unknown> } | null;
  laneHealthDb?: LaneHealthDb | null;
  now?: () => number;
}

/**
 * Mirror one ledger batch into Neon. Never throws.
 *
 * Never throwing is about the BOUNDARY, not about the write being optional:
 * Neon is the store every route reads, so a batch that did not land here did
 * not land at all. The result is returned rather than raised so each caller
 * decides -- and they all treat `ok: false` as a failed pass (502), which is
 * what the name "mirror" no longer implies.
 */
export async function mirrorLedgerToNeon(
  env: NeonWriteEnv | null | undefined,
  ctx: WaitUntilLike | null | undefined,
  lane: string,
  rows: Record<string, unknown>[],
  deps: LedgerMirrorDeps = {},
  /** This chunk's completeness tally, when the producer declared a pass and
   * the lane has a table in PASS_TABLES (#10056).
   *
   * A SIXTH PARAMETER rather than a field on `deps`, because deps is for
   * injectables a test swaps out and this is data the producer sent. Optional,
   * so the lanes with no pass table call this exactly as before. */
  pass?: PassTallyInput | null,
): Promise<{ attempted: boolean; result?: NeonWriteResult }> {
  const native = deps.sql ? undefined : selectedNativeWriteRunner(env, lane);
  const plan = LEDGER_MIRROR_PLANS[lane];
  // An unknown lane stays a NO-OP rather than a throw: callers name lanes in
  // code now (#10051 deleted the free-text flag), but a caller passing a name
  // this table lacks is still a config defect to surface via lane_health, not
  // a reason to crash the pass around it.
  if (!plan) return { attempted: false };
  // The dual-write gate stood here until #10051: with D1 deleted this is the
  // SOLE write to the ONLY store, so it runs unconditionally -- a flag whose
  // no-arm means "do not persist" is not a cutover control any more, it is an
  // off switch nothing should be holding.

  const hyperdrive = env?.HYPERDRIVE as HyperdriveLike | undefined;
  // #10659: buffered when the lane is flagged, direct otherwise. Defaults OFF
  // (empty lane list), so this changes nothing until a lane is named.
  const sql = deps.sql ?? native ?? neonWriteRunner(env, ctx, lane, hyperdrive);
  const laneDb = laneHealthStore(env, deps.laneHealthDb);
  // #10690: a buffered SUCCESS records no verdict here -- the flush owns the
  // honest per-lane one. A buffered FAILURE still does: that is the enqueue
  // being refused, which nothing else reports. Only a runner we BUILT counts,
  // since an injected deps.sql went wherever the caller pointed it.
  const buffered = !deps.sql && neonWriteBufferEnabled(env, lane);
  const now = deps.now ?? Date.now;

  if (!sql) {
    // Enabled but unbound is a misconfiguration, not silence.
    await recordNeonWriteVerdict(
      laneDb,
      lane,
      { ok: false, rows: 0, statements: 0, reason: "hyperdrive unbound" },
      now(),
      buffered,
    );
    return { attempted: true };
  }

  const result = await writeRowsToNeon(
    sql,
    plan.table,
    plan.columns,
    rows,
    plan.conflict,
    `${plan.table}.captured_at < EXCLUDED.captured_at`,
  );
  await recordNeonWriteVerdict(laneDb, lane, result, now(), buffered);

  // THE TALLY GOES LAST, AND ONLY IF THE ROWS LANDED (#10056).
  //
  // D1 gets this ordering free by appending the tally to the same batch. Here
  // it is explicit: a pass marked complete whose rows did not land is the one
  // failure this ledger exists to make impossible, and it is never revisited,
  // whereas withholding it costs nothing because the next chunk re-sends.
  if (pass && PASS_TABLES[lane]) {
    const tally = result.ok
      ? await writePassTallyToNeon(sql, lane, pass)
      : { ok: false, reason: "rows did not land; tally withheld" };
    await recordNeonWriteVerdict(
      laneDb,
      `${lane}-pass`,
      {
        ok: tally.ok,
        rows: tally.ok ? 1 : 0,
        statements: 1,
        ...(tally.reason ? { reason: tally.reason } : {}),
      },
      now(),
      buffered,
      // ONCE PER PASS (#10826): this sub-lane shares the base lane's buffered
      // runner, so the flush's per-lane tally never names it -- a suppressed
      // success here can never be recorded by anything else, and a `stale`
      // verdict then outlives its own recovery. Measured on
      // neon:validator-nominator-counts-pass, stale from 10:15 UTC while its
      // table wrote 112,250 rows at 11:30.
      true,
    );
  }
  return { attempted: true, result };
}
