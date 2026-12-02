import type { NativeSource } from "./native-api-process.ts";
import {
  NEON_PRUNE_PLANS,
  MIN_RETENTION_MS,
  type PruneTableOutcome,
} from "./neon-prune.ts";
import type { NativeRetentionStore } from "./native-retention-store.ts";
import { assertIdentifier } from "./neon-write.ts";

/** At most this many lane verdicts leave per run. The lane runs hourly, and a
 * steady state ages out far fewer: the bound only spreads a backlog, and caps
 * the app-side work each deletion's mirror does while the previous image's
 * table is kept (migration 0086). */
export const LANE_VERDICT_PRUNE_BATCH = 2_000;

/** Every verdict older than the cutoff, oldest first, except each lane's
 * newest tick: a lane that stopped reporting keeps the last thing it said. */
const LANE_VERDICT_PRUNE = `DELETE FROM ops.lane_verdicts v WHERE v.id IN (
    SELECT x.id FROM ops.lane_verdicts x
    WHERE x.checked_at < ops.ms_instant($1::bigint)
      AND x.checked_at < (
        SELECT max(n.checked_at) FROM ops.lane_verdicts n WHERE n.lane = x.lane
      )
    ORDER BY x.checked_at LIMIT $2
  )`;

const RECORD_STATE = `INSERT INTO ops.retention_state
    (relation, ran_at, cutoff, deleted, outcome, detail)
  VALUES ($1, ops.ms_instant($2::bigint), ops.ms_instant($3::bigint), $4, $5, $6)
  ON CONFLICT (relation) DO UPDATE SET ran_at = EXCLUDED.ran_at,
    cutoff = EXCLUDED.cutoff, deleted = EXCLUDED.deleted,
    outcome = EXCLUDED.outcome, detail = EXCLUDED.detail`;

type Source = Pick<
  NativeSource,
  "schema" | "relations" | "access" | "transaction" | "read" | "producer"
>;

interface Window {
  /** The ops.retention_windows key. */
  relation: string;
  prune(cutoff: number): Promise<PruneTableOutcome>;
}

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * The rolling-window owner: how long each window keeps its rows is declared in
 * ops.retention_windows (ADR 0029 phase 7, migration 0086) and read at every
 * run, how each is pruned is here, and where each run got to is written to
 * ops.retention_state. A window with no declared row is not pruned at all.
 * No timer, migration or pool lifecycle.
 *
 * The ops source may be read-only: the serving composition binds every store
 * but writes no ops relation and never runs the prune, and a read-only source
 * refuses the prune's writes itself.
 */
export function createPgRetentionStore(
  app: Source,
  ops: Source,
): NativeRetentionStore {
  const plans = Object.values(NEON_PRUNE_PLANS).map((plan) =>
    Object.freeze({ table: plan.table, column: plan.column }),
  );
  if (
    app.schema !== "app" ||
    app.access !== "read-write" ||
    plans.some((plan) => !app.relations.includes(plan.table)) ||
    ops.schema !== "ops" ||
    !["lane_verdicts", "retention_state", "retention_windows"].every(
      (relation) => ops.relations.includes(relation),
    )
  )
    throw new Error(
      "Native retention requires complete writable app and ops ownership",
    );
  for (const plan of plans) {
    assertIdentifier(plan.table, "retention table");
    assertIdentifier(plan.column, "retention column");
  }
  const windows: Window[] = [
    ...plans.map((plan) => ({
      relation: `app.${plan.table}`,
      prune: (cutoff: number) => pruneAppWindow(app, plan, cutoff),
    })),
    {
      relation: "ops.lane_verdicts",
      async prune(cutoff: number) {
        const result = await ops.transaction(
          (scope) =>
            scope.run(LANE_VERDICT_PRUNE, [cutoff, LANE_VERDICT_PRUNE_BATCH]),
          { isolation: "read committed" },
        );
        if (!Number.isSafeInteger(result.changes) || result.changes < 0)
          throw new Error("Invalid native retention deletion receipt");
        return { table: "lane_verdicts", deleted: result.changes };
      },
    },
  ];
  return {
    async prune(nowMs) {
      if (!Number.isSafeInteger(nowMs) || nowMs < 0)
        throw new RangeError("Native retention timestamp is invalid");
      let declared: Map<string, number> | null;
      try {
        const rows = await ops.read.query<{
          relation: string;
          keep_ms: string | number;
        }>(
          "SELECT relation, ops.span_ms(keep) AS keep_ms FROM ops.retention_windows",
        );
        declared = new Map(
          rows.map((row) => [row.relation, Number(row.keep_ms)]),
        );
      } catch {
        declared = null;
      }
      const outcomes: PruneTableOutcome[] = [];
      for (const window of windows) {
        const table = window.relation.slice(window.relation.indexOf(".") + 1);
        const keepMs = declared?.get(window.relation);
        if (keepMs === undefined) {
          outcomes.push({
            table,
            deleted: 0,
            skipped: declared ? "no declared window" : "windows unreadable",
          });
          continue;
        }
        if (!Number.isSafeInteger(keepMs) || keepMs < MIN_RETENTION_MS) {
          outcomes.push({
            table,
            deleted: 0,
            skipped: "declared window is below its safe floor",
          });
          continue;
        }
        const cutoff = nowMs - keepMs;
        let outcome: PruneTableOutcome;
        try {
          outcome = await window.prune(cutoff);
        } catch (error) {
          outcome = {
            table,
            deleted: 0,
            skipped: `delete not acknowledged: ${message(error)}`,
          };
        }
        try {
          await ops.producer.run(RECORD_STATE, [
            window.relation,
            nowMs,
            cutoff,
            outcome.deleted,
            outcome.skipped === undefined
              ? "pruned"
              : outcome.skipped.startsWith("refused")
                ? "refused"
                : "failed",
            outcome.skipped ?? null,
          ]);
        } catch (error) {
          outcome = {
            ...outcome,
            skipped: `${outcome.skipped ? `${outcome.skipped}; ` : ""}state not recorded: ${message(error)}`,
          };
        }
        outcomes.push(outcome);
      }
      return outcomes;
    },
  };
}

/** One app window, whole: the impact read and the delete agree on one table
 * state, and a cutoff above every row refuses rather than empties it. */
async function pruneAppWindow(
  app: Source,
  plan: { table: string; column: string },
  cutoff: number,
): Promise<PruneTableOutcome> {
  let deleting = false;
  const base = { table: plan.table, deleted: 0 };
  try {
    return await app.transaction(
      async (scope) => {
        // Hold writers until the impact check and delete agree on one
        // table state. A concurrent deletion cannot remove the last
        // survivor between the guard and the destructive statement.
        await scope.run(
          `LOCK TABLE app.${plan.table} IN SHARE ROW EXCLUSIVE MODE`,
        );
        const impact = await scope.first<{
          doomed: string | number;
          survivors: string | number;
        }>(
          `SELECT COUNT(*) FILTER (WHERE ${plan.column}<$1) AS doomed,
              COUNT(*) FILTER (WHERE ${plan.column}>=$1) AS survivors FROM app.${plan.table}`,
          [cutoff],
        );
        const doomed = Number(impact?.doomed),
          survivors = Number(impact?.survivors);
        if (
          !impact ||
          !Number.isSafeInteger(doomed) ||
          doomed < 0 ||
          !Number.isSafeInteger(survivors) ||
          survivors < 0
        )
          return { ...base, skipped: "impact unreadable" };
        if (doomed === 0) return base;
        if (survivors === 0)
          return {
            ...base,
            skipped: `refused: every one of ${doomed} row(s) is older than the cutoff`,
          };
        deleting = true;
        const result = await scope.run(
          `DELETE FROM app.${plan.table} WHERE ${plan.column}<$1`,
          [cutoff],
        );
        if (!Number.isSafeInteger(result.changes) || result.changes < 0)
          throw new Error("Invalid native retention deletion receipt");
        return { table: plan.table, deleted: result.changes };
      },
      { isolation: "read committed" },
    );
  } catch (error) {
    return {
      ...base,
      skipped: deleting
        ? `delete not acknowledged: ${message(error)}`
        : "impact unreadable",
    };
  }
}
