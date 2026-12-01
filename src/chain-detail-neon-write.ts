// The chain-detail lane's Neon mirror (#9787).
//
// Four tables written by one producer pass, so they mirror as one unit and in
// the SAME ORDER the store writer uses. That order is load-bearing rather than
// incidental: `chain_detail_blocks` is the COVERAGE REGISTER -- it is what says
// "this block's detail is stored" -- so it goes LAST, after the rows it
// vouches for. Written first, a failure below it would leave the register
// claiming coverage for detail that is not there, and nothing downstream
// re-derives that; it would simply read as a block with no extrinsics.
//
// Same shape as the neurons mirror, and deliberately so -- it runs AFTER the D1
// write returns, never instead of it, and never throws past its own boundary.
// While D1 is still the store the routes read, a Neon failure costs a mirror
// and a lane verdict and nothing else.
import type { ChainCoreStore, ChainCoreWriteOutcome } from "./chain-core-pg.ts";
import { ACCOUNT_EVENTS_MIN_RETAINED_BLOCKS } from "./chain-detail-retention.ts";
import { laneHealthStore } from "./lane-health-store.ts";
import { selectedNativeWriteRunner } from "./native-producer-store.ts";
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
import { selectedD1Store } from "./d1-store.ts";
import { writeChainDetailD1 } from "./chain-detail-d1-write.ts";

// ---------------------------------------------------------------------------
// Moved here when D1 was deleted (#10179). These describe the TABLE -- its
// column list, its conflict key, its derivations -- not the store that used to
// hold it, and this module is now the only writer.
// ---------------------------------------------------------------------------

export const CHAIN_DETAIL_BLOCK_COLUMNS = [
  "block_number",
  "block_hash",
  "spec_version",
  "extrinsic_count",
  "chain_event_count",
  "account_event_count",
  "observed_at",
  "synced_at",
  "native_transfer_tao",
  "stake_flow_tao",
  "economic_activity_tao",
  "fee_tao",
  "tip_tao",
  "issuance_tao",
  "subnet_ids",
  "economics_complete",
];

export const CHAIN_DETAIL_EXTRINSIC_COLUMNS = [
  "block_number",
  "extrinsic_index",
  "extrinsic_hash",
  "signer",
  "call_module",
  "call_function",
  "success",
  "fee_tao",
  "tip_tao",
  "call_args",
  "observed_at",
];

export const CHAIN_DETAIL_CHAIN_EVENT_COLUMNS = [
  "block_number",
  "event_index",
  "pallet",
  "method",
  "args",
  "phase",
  "extrinsic_index",
  "observed_at",
];

export const CHAIN_DETAIL_ACCOUNT_EVENT_COLUMNS = [
  "block_number",
  "event_index",
  "extrinsic_index",
  "event_kind",
  "hotkey",
  "coldkey",
  "netuid",
  "uid",
  "amount_tao",
  "alpha_amount",
  "observed_at",
];

export const CHAIN_DETAIL_CONFLICT_KEYS = {
  chain_detail_blocks: ["block_number"],
  chain_detail_extrinsics: ["block_number", "extrinsic_index"],
  chain_detail_chain_events: ["block_number", "event_index"],
  chain_detail_account_events: ["block_number", "event_index"],
} as const;

/** The lane name this writer files its `lane_health` verdict under (`neon:<lane>`). */
export const CHAIN_DETAIL_NEON_LANE = "chain-detail";

type Row = Record<string, unknown>;

interface DetailPlan {
  table: string;
  columns: readonly string[];
  conflict: readonly string[];
  /** Columns that are 0/1 INTEGER in the store and BOOLEAN in Neon.
   *
   * `success` is the only one, and it is NULLABLE unlike every other boolean in
   * the schema -- an extrinsic whose outcome was not decoded is genuinely
   * unknown, which is a third state that must not collapse to false. */
  booleans?: readonly string[];
}

/**
 * In WRITE ORDER, and the object literal's order is what the loop below
 * follows. blocks last -- see this module's header.
 */
/**
 * Every table this lane writes, for the ownership check (#10107).
 *
 * Derived from the plans below rather than restated: this lane has TWO writers
 * (the HTTP sync and the sync-batches queue consumer), and a hand-kept list
 * would be a third place for them to disagree about which tables move.
 */
export function chainDetailTables(): readonly string[] {
  return CHAIN_DETAIL_MIRROR_PLANS.map((plan) => plan.table);
}

export const CHAIN_DETAIL_MIRROR_PLANS: readonly DetailPlan[] = [
  {
    table: "chain_detail_extrinsics",
    columns: CHAIN_DETAIL_EXTRINSIC_COLUMNS,
    conflict: CHAIN_DETAIL_CONFLICT_KEYS.chain_detail_extrinsics,
    booleans: ["success"],
  },
  {
    table: "chain_detail_chain_events",
    columns: CHAIN_DETAIL_CHAIN_EVENT_COLUMNS,
    conflict: CHAIN_DETAIL_CONFLICT_KEYS.chain_detail_chain_events,
  },
  {
    table: "chain_detail_account_events",
    columns: CHAIN_DETAIL_ACCOUNT_EVENT_COLUMNS,
    conflict: CHAIN_DETAIL_CONFLICT_KEYS.chain_detail_account_events,
  },
  {
    table: "chain_detail_blocks",
    columns: CHAIN_DETAIL_BLOCK_COLUMNS,
    conflict: CHAIN_DETAIL_CONFLICT_KEYS.chain_detail_blocks,
    booleans: ["economics_complete"],
  },
];

export interface ChainDetailMirrorInput {
  blockRows: Row[];
  extrinsicRows: Row[];
  chainEventRows: Row[];
  accountEventRows: Row[];
}

export interface ChainDetailMirrorOutcome {
  attempted: boolean;
  results: Record<string, NeonWriteResult>;
}

export interface ChainDetailMirrorDeps {
  sql?: { unsafe(text: string, values?: unknown[]): Promise<unknown> } | null;
  laneHealthDb?: LaneHealthDb | null;
  now?: () => number;
}

/**
 * D1 stored these flags as 0/1 with a CHECK; Neon's columns are BOOLEAN, and
 * binding a number to one is a type error rather than a coercion.
 *
 * null is PRESERVED. `success` is nullable because an undecoded outcome is
 * unknown, and `Boolean(null)` would publish "it failed" -- a claim the chain
 * never made.
 */
function coerceBooleans(rows: Row[], booleans?: readonly string[]): Row[] {
  if (!booleans?.length || !rows.length) return rows;
  return rows.map((row) => {
    const out: Row = { ...row };
    for (const key of booleans) {
      if (out[key] != null) out[key] = Boolean(out[key]);
    }
    return out;
  });
}

/**
 * Mirror one chain-detail batch into Neon. Never throws.
 *
 * Sequential rather than parallel: the four share one Hyperdrive connection,
 * and the write order is the point.
 */
export async function mirrorChainDetailToNeon(
  env: NeonWriteEnv | null | undefined,
  ctx: WaitUntilLike | null | undefined,
  input: ChainDetailMirrorInput,
  deps: ChainDetailMirrorDeps = {},
): Promise<ChainDetailMirrorOutcome> {
  // A block in parts is the chain core's alone: the hot tier's register would
  // vouch for a block from its first part.
  const inParts = input.blockRows.some((row) => row.part != null);
  if (
    inParts &&
    !(env as { CHAIN_CORE_STORE?: unknown } | null)?.CHAIN_CORE_STORE
  )
    return {
      attempted: true,
      results: {
        [CHAIN_CORE_RESULT]: {
          ok: false,
          rows: 0,
          statements: 0,
          reason: "a block in parts needs the chain core",
        },
      },
    };
  const native = deps.sql
    ? undefined
    : selectedNativeWriteRunner(env, CHAIN_DETAIL_NEON_LANE);
  const d1 =
    deps.sql || native ? null : selectedD1Store(env, chainDetailTables());
  if (d1) {
    const results = await writeChainDetailD1(d1, env, input);
    const all = Object.values(results);
    const failed = all.find((result) => !result.ok);
    await recordNeonWriteVerdict(
      laneHealthStore(env, deps.laneHealthDb),
      CHAIN_DETAIL_NEON_LANE,
      {
        ok: !failed,
        rows: all.reduce((sum, result) => sum + result.rows, 0),
        statements: all.reduce((sum, result) => sum + result.statements, 0),
        ...(failed ? { reason: failed.reason } : {}),
      },
      (deps.now ?? Date.now)(),
    );
    return { attempted: true, results };
  }
  // The dual-write gate stood here until #10051: with D1 deleted this is the
  // SOLE write to the ONLY store, so it runs unconditionally -- a flag whose
  // no-arm means "do not persist" is not a cutover control any more, it is an
  // off switch nothing should be holding.
  const hyperdrive = env?.HYPERDRIVE as HyperdriveLike | undefined;
  // #10659: buffered when the lane is flagged, direct otherwise. Defaults OFF
  // (empty lane list), so this changes nothing until a lane is named.
  const sql =
    deps.sql ??
    native ??
    neonWriteRunner(env, ctx, CHAIN_DETAIL_NEON_LANE, hyperdrive);
  const laneDb = laneHealthStore(env, deps.laneHealthDb);
  // #10690: a buffered SUCCESS records no verdict here -- the flush owns the
  // honest per-lane one. A buffered FAILURE still does: that is the enqueue
  // being refused, which nothing else reports. Only a runner we BUILT counts,
  // since an injected deps.sql went wherever the caller pointed it.
  const buffered =
    !deps.sql && neonWriteBufferEnabled(env, CHAIN_DETAIL_NEON_LANE);
  const now = deps.now ?? Date.now;

  if (!sql) {
    // Enabled but unbound is a MISCONFIGURATION, not a quiet no-op.
    await recordNeonWriteVerdict(
      laneDb,
      CHAIN_DETAIL_NEON_LANE,
      { ok: false, rows: 0, statements: 0, reason: "hyperdrive unbound" },
      now(),
      buffered,
    );
    // ... and the miss is IN-BAND now (#10051): with the dual-write gate gone
    // this arm is the only "not durable" left, and empty results let a sync
    // route ack a write nothing held. Every table this write serves reports
    // the failure instead.
    const results: Record<string, NeonWriteResult> = {};
    for (const table of chainDetailTables()) {
      results[table] = {
        ok: false,
        rows: 0,
        statements: 0,
        reason: "hyperdrive unbound",
      };
    }
    return { attempted: true, results };
  }

  // The chain core first: it serves every block it holds, so its write is
  // this batch's verdict, and a batch it refuses is one the producer must
  // send again.
  const core = await writeChainCore(env, input);
  if (core && !core.ok)
    return {
      attempted: true,
      results: {
        [CHAIN_CORE_RESULT]: {
          ok: false,
          rows: 0,
          statements: 0,
          reason: core.reason,
        },
      },
    };
  if (core && (inParts || historyOnly(core.outcome, input)))
    return {
      attempted: true,
      results: {
        [CHAIN_CORE_RESULT]: {
          ok: true,
          rows: core.outcome.blocks,
          statements: 1,
        },
      },
    };

  const byTable: Record<string, Row[]> = {
    chain_detail_extrinsics: input.extrinsicRows,
    chain_detail_chain_events: input.chainEventRows,
    chain_detail_account_events: input.accountEventRows,
    chain_detail_blocks: input.blockRows,
  };

  const results: Record<string, NeonWriteResult> = {};
  for (const plan of CHAIN_DETAIL_MIRROR_PLANS) {
    // THE REGISTER DOES NOT VOUCH FOR ROWS THAT DID NOT LAND. blocks is last,
    // and skipped outright when any detail table failed -- a coverage row over
    // missing detail reads downstream as "this block genuinely had no
    // extrinsics", which is indistinguishable from the truth and never
    // revisited. Withholding it costs nothing: the producer resumes from the
    // head the register reports, so the block is simply re-sent.
    if (
      plan.table === "chain_detail_blocks" &&
      Object.values(results).some((r) => !r.ok)
    ) {
      results[plan.table] = {
        ok: false,
        rows: 0,
        statements: 0,
        reason: "detail did not land; coverage register withheld",
      };
      continue;
    }
    const result = await writeRowsToNeon(
      sql,
      plan.table,
      plan.columns,
      coerceBooleans(byTable[plan.table] ?? [], plan.booleans),
      plan.conflict,
    );
    results[plan.table] = result;
  }

  // One verdict for the batch: these are written by one pass, and a reader
  // wants "did this batch land", not four half-answers.
  const all = Object.values(results);
  const failed = all.filter((r) => !r.ok);
  await recordNeonWriteVerdict(
    laneDb,
    CHAIN_DETAIL_NEON_LANE,
    {
      ok: failed.length === 0,
      rows: all.reduce((n, r) => n + (r.rows ?? 0), 0),
      statements: all.reduce((n, r) => n + (r.statements ?? 0), 0),
      ...(failed.length > 0
        ? { reason: failed.map((r) => r.reason ?? "failed").join("; ") }
        : {}),
    },
    now(),
    buffered,
  );
  return { attempted: true, results };
}

/** The network the chain-detail lane reads (its producer's archive), as the
 * chain core names it. The projection lanes run for exactly this chain
 * (INGESTED_CHAIN_NETWORKS in src/chain-network.ts). */
export const CHAIN_DETAIL_NETWORK = "finney";

/** The result key a chain-core write reports under, beside the hot tier's
 * tables: a sync route names it when the core refuses a batch. */
const CHAIN_CORE_RESULT = "chain.core";

/**
 * ADR 0029: a batch is written to the chain core (migration 0057) from here,
 * because both of the lane's writers -- the HTTP sync and the queue consumer
 * -- come through this mirror. The core serves every block it holds, so a
 * refusal is the batch's failure: answered ok, the producer would move past a
 * block the core never took (on 2026-12-01 a 20-minute refusal left a hole
 * near the head that the follower never re-sent). Null when no core is bound.
 */
async function writeChainCore(
  env: unknown,
  input: ChainDetailMirrorInput,
): Promise<
  | { ok: true; outcome: ChainCoreWriteOutcome }
  | { ok: false; reason: string }
  | null
> {
  const store = (env as { CHAIN_CORE_STORE?: ChainCoreStore } | null)
    ?.CHAIN_CORE_STORE;
  if (!store) return null;
  try {
    const outcome = await store.write(CHAIN_DETAIL_NETWORK, input);
    console.log(
      JSON.stringify({ event: "chain-core-write", ok: true, ...outcome }),
    );
    return { ok: true, outcome };
  } catch (err) {
    const reason = String(err instanceof Error ? err.message : err).slice(
      0,
      300,
    );
    console.error(
      JSON.stringify({ event: "chain-core-write", ok: false, reason }),
    );
    return { ok: false, reason: `chain core write failed: ${reason}` };
  }
}

/**
 * A batch the core took below its window, deeper below its head than the hot
 * tier's deepest floor (ACCOUNT_EVENTS_MIN_RETAINED_BLOCKS,
 * src/chain-detail-prune.ts), is history only the core answers: a read at or
 * above the core's floor reads the core (resolveReadBlocksSeam), so the hot
 * tier's rows for it are never read, and its prune, which deletes from the
 * tier's lowest block up at 120 blocks a run, cannot keep up with a backfill.
 * Writing them was most of a backfill POST's database time and WAL --
 * re-posting blocks the core already held, a no-op for the core, still wrote
 * about 0.6 MB of WAL a block on 2026-12-01 -- and most of the database's
 * growth.
 */
function historyOnly(
  outcome: ChainCoreWriteOutcome,
  input: ChainDetailMirrorInput,
): boolean {
  if (!outcome.below || !outcome.coverage) return false;
  const newest = Math.max(
    ...input.blockRows.map((row) => Number(row.block_number)),
  );
  return newest < outcome.coverage.through - ACCOUNT_EVENTS_MIN_RETAINED_BLOCKS;
}
