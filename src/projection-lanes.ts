// Scheduled projections over the chain lakehouse (#9146).
//
// WHY A CRON, NOT A ONE-SHOT ARTIFACT AND NOT A REQUEST-TIME READER. The
// windowed aggregate routes (chain/transfers, chain/stake-flow) anchor their
// windows to the current date, so a one-shot materialization — the
// top-holders answer, whose inputs are frozen — would rot within a day. And
// R2 SQL is a second-scale engine with no indexes (src/history-readers.ts's measured
// characteristics), so recomputing a network-wide aggregate under a request
// is the hot-path misuse that module's header warns against. A cron is the
// remaining shape: each lane recomputes its artifact from the lakehouse on an
// interval, and the artifact readers (src/*-artifact.ts) serve R2 gets.
//
// FAILURE POSTURE. A failed compute must NEVER overwrite a good artifact:
// the runner writes only on a non-null body, so the reader keeps serving the
// previous tick's answer — stale by one interval at worst, which is strictly
// better than garbage or a schema-stable empty. Lane failures are isolated
// (one lane's throw never skips the next) and each failure records exactly
// one exception under `projection:<name>` so a silently dead lane is visible.

import {
  projectionFloor,
  projectionNow,
  projectionQuery,
  projectionWindowed,
  projectionWindows,
  projectionModulePredicate,
} from "./projection-compute-context.ts";

import {
  loadNativeProjectionManifest,
  nativeProjectionsEnabled,
  NATIVE_PROJECTION_STALE_MS,
} from "./native-projection-store.ts";
import { chainCoreProjectionEnv } from "./chain-core-projection.ts";
import { chainViewsStore } from "./chain-core-read.ts";
import {
  loadChainCoreWeightIdentityRollup,
  loadChainCoreWeightRollup,
} from "./chain-core-weight-sets.ts";
import {
  loadChainCoreTransferPairs,
  loadChainCoreTransfers,
  type ChainCoreTransferPairsWindow,
  type ChainCoreTransfersWindow,
} from "./chain-core-transfers.ts";
import { loadChainCoreStakeFlow } from "./chain-core-stake-flow.ts";
import { loadChainCoreExtrinsicDays } from "./chain-core-extrinsic-days.ts";

import { CHAIN_OWNERSHIP_PROJECTION_KEY } from "./subnet-ownership-artifact.ts";
import {
  fetchOwnershipChangeRows,
  restoreOwnershipArgs,
} from "./subnet-ownership-cold-tier.ts";
import { loadChainCoreOwnershipRows } from "./chain-core-ownership.ts";

import {
  artifactWriteBucket,
  refreshExistingArtifact,
} from "./projection-write-store.ts";

import {
  type ChainNetworkId,
  chainTable,
  DEFAULT_CHAIN_NETWORK,
  INGESTED_CHAIN_NETWORKS,
  projectionKey,
} from "./chain-network.ts";
import { HISTORY_READ_TIMEOUT_MS } from "./history-readers.ts";
import { recordExceptionEvent } from "./usage-telemetry.ts";
import {
  CHAIN_TRANSFER_LIMIT_MAX,
  CHAIN_TRANSFER_WINDOWS,
} from "./chain-transfers.ts";
import {
  CHAIN_STAKE_FLOW_WINDOWS,
  STAKE_ADDED_KIND,
  STAKE_REMOVED_KIND,
} from "./chain-stake-flow.ts";
import { CHAIN_TRANSFERS_PROJECTION_KEY } from "./chain-transfers-artifact.ts";
import { CHAIN_STAKE_FLOW_PROJECTION_KEY } from "./chain-stake-flow-artifact.ts";
import { STAKE_FLOW_WINDOWS } from "./stake-flow.ts";
import { ANALYTICS_WINDOW_DAYS } from "../workers/config.ts";
import {
  CHAIN_STAKE_MOVES_WINDOWS,
  STAKE_MOVED_EVENT_KIND,
} from "./chain-stake-moves.ts";
import {
  CHAIN_STAKE_TRANSFERS_WINDOWS,
  STAKE_TRANSFERRED_EVENT_KIND,
} from "./chain-stake-transfers.ts";
import {
  CHAIN_TRANSFER_PAIR_LIMIT_MAX,
  CHAIN_TRANSFER_PAIR_WINDOWS,
} from "./chain-transfer-pairs.ts";
import {
  CHAIN_ACTIVITY_PROJECTION_KEY,
  chainActivityCoverageIsCurrent,
  epochDayIso,
} from "./chain-activity-artifact.ts";
import {
  CHAIN_CALLS_LIMIT_MAX,
  CHAIN_CALLS_PROJECTION_KEY,
} from "./chain-calls-artifact.ts";
import {
  CHAIN_FEES_LIMIT_MAX,
  CHAIN_FEES_PROJECTION_KEY,
} from "./chain-fees-artifact.ts";
import {
  CHAIN_SIGNERS_LIMIT_MAX,
  CHAIN_SIGNERS_PROJECTION_KEY,
} from "./chain-signers-artifact.ts";
import { CHAIN_ALPHA_VOLUME_PROJECTION_KEY } from "./chain-alpha-volume-artifact.ts";
import { CHAIN_STAKE_TRANSFERS_PROJECTION_KEY } from "./chain-stake-transfers-artifact.ts";
import { CHAIN_TRANSFER_PAIRS_PROJECTION_KEY } from "./chain-transfer-pairs-artifact.ts";
import { CHAIN_STAKE_MOVES_PROJECTION_KEY } from "./chain-stake-moves-artifact.ts";
import { CHAIN_SERVING_PROJECTION_KEY } from "./chain-serving-artifact.ts";
import { CHAIN_PROMETHEUS_PROJECTION_KEY } from "./chain-prometheus-artifact.ts";
import { CHAIN_WEIGHTS_PROJECTION_KEY } from "./chain-weights-artifact.ts";
import {
  CHAIN_PROMETHEUS_ROLLUP,
  CHAIN_SERVING_ROLLUP,
  CHAIN_WEIGHTS_ROLLUP,
  loadChainEventRollup,
  loadChainEventIdentityRollup,
  IDENTITY_POPULATION_BOUND,
  type ChainEventRollupSpec,
} from "./chain-event-rollup-cold-tier.ts";
import { CHAIN_WEIGHT_SETTERS_PROJECTION_KEY } from "./chain-weight-setters-artifact.ts";
import {
  selectedUidHotkeysStore,
  withSetterHotkeys,
} from "./uid-hotkeys-store.ts";
import {
  BLOCKS_SUMMARY_READ_COLUMNS,
  BLOCKS_SUMMARY_SCAN_CAP,
  buildBlocksSummary,
} from "./blocks-summary.ts";
import { BLOCKS_SUMMARY_PROJECTION_KEY } from "./blocks-summary-artifact.ts";
import {
  CHAIN_REGISTRATIONS_WINDOWS,
  REGISTRATION_EVENT_KIND,
} from "./chain-registrations.ts";
import { CHAIN_REGISTRATIONS_PROJECTION_KEY } from "./chain-registrations-artifact.ts";
import { CHAIN_DEREGISTRATIONS_WINDOWS } from "./chain-deregistrations.ts";
import { selectedSlotHolderStore } from "./slot-holder-store.ts";
import {
  CHAIN_DEREGISTRATIONS_HOTKEY_PROJECTION_KEY,
  CHAIN_DEREGISTRATIONS_UID_PROJECTION_KEY,
  CHAIN_DEREGISTRATIONS_PROJECTION_KEY,
} from "./chain-deregistrations-artifact.ts";
import {
  deregistrationsByHotkey,
  deregistrationsByNetuid,
  deregistrationsByNetuidUid,
  deregistrationsNetworkRollup,
  deriveDeregistrations,
  firstRegistrationSlots,
  slotKey,
  type SlotPredecessor,
  DEREGISTRATION_DERIVATION_METHOD,
} from "./deregistration-derivation.ts";

/** Matches the analytics routes' day arithmetic (workers/data-api.ts's
 * ANALYTICS_DAY_MS) so a lane's cutoff is the same instant the live Postgres
 * tier would have computed for the same window label. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** The lakehouse tables each lane family reads, which bound the windows it
 * computes where the producer's source keeps a window (projectionWindows). */
const ACCOUNT_TABLES = ["account_events"] as const;
const EXTRINSIC_TABLES = ["extrinsics"] as const;
const ACTIVITY_TABLES = ["extrinsics", "blocks"] as const;

/** src/chain-transfers.ts keeps TRANSFER_KIND private; inlined here the same
 * way workers/data-api.ts inlines it for the identical query. */
const TRANSFER_KIND = "Transfer";

/**
 * How long ONE lane statement may run.
 *
 * The request-path ceiling times four, and the multiplier is the whole point:
 * 15 s is sized for a caller sitting on a response, and a cron has no caller.
 * Measured 2026-08-04, `chain-transfer-pairs` was declining every tick with
 * "The operation was aborted" -- its pair-grouping CTE had simply grown past a
 * bound borrowed from a context it does not share, and the lane published a
 * card nothing refreshed rather than a slow one (#9423).
 *
 * Four rather than "as long as it likes": the whole 26-lane run has to finish
 * well inside its own 30-minute interval, and a statement that cannot answer
 * in a minute is a query to fix, not to wait longer for.
 */
export const PROJECTION_QUERY_TIMEOUT_MS = 4 * HISTORY_READ_TIMEOUT_MS;

/**
 * Every lane statement runs on the lane bound, never the request bound.
 *
 * That sentence has been here since #9423 and was not true of the whole
 * module: eight statements across six lanes (stake-flow, chain-fees' two
 * median passes, alpha-volume, blocks-summary, registrations' stamp + pair
 * reads, deregistrations) called r2SqlQuery directly and silently took the
 * 15s REQUEST default — the very bound #9423 had just established a cron does
 * not share. Several are among the heaviest reads here: account_events
 * aggregated or scanned over multi-day windows, the same shape whose growth
 * is what made #9423's own lane start aborting.
 *
 * So this is the only entry point, and `r2SqlQuery` is imported for nothing
 * else — a direct call is now visible as one, and tests/projection-lanes.test.ts
 * asserts against the source that none creeps back in.
 */
async function laneQuery(env: Env, sql: string) {
  const native = projectionQuery(env);
  if (native)
    return native(env, sql, { timeoutMs: PROJECTION_QUERY_TIMEOUT_MS });
  return null;
}

export interface ProjectionLane {
  name: string;
  /** R2 key under metagraph/projections/ the runner writes and the matching
   * artifact reader gets — imported FROM the reader module so the writer and
   * reader cannot drift apart. */
  artifactKey: string;
  /** One existing artifact is read and conditionally replaced; conflicts recompute. */
  refreshExisting?: boolean;
  /** Reserved: a lane that needs its own cadence declares it and gets its own
   * dispatch branch. Every current lane runs on the shared
   * PROJECTION_LANES_CRON tick, so none sets this yet. */
  intervalCron?: string;
  /**
   * A lane whose empty answer can be a valid measurement.
   *
   * `projection-staleness` treats zero rows as broken because on mainnet a
   * block every 12s means an empty window cannot be real. That claim is right
   * for continuously active streams. Prometheus announcements can be absent
   * throughout a 7d/30d window even when the complete event source is current.
   *
   * Set only with the reason written down. The watchdog's own comment asks for
   * exactly this -- exemption by NAME rather than weakening the rule into one
   * that cannot fire -- and every OTHER rule still applies: absent, unreadable
   * and stale-by-age all still fault for an exempted lane.
   */
  emptyIsExpected?: boolean;
  /**
   * Names the reader that serves this artifact, for a lane that backs NO
   * chain-scope projection route.
   *
   * Every lane above this one fills an artifact a `PROJECTION_ROUTE_HANDLERS`
   * entry serves, and the invariant in tests/projection-networks.ts is what
   * stops a lane filling an artifact nobody reads. `chain-ownership` is served
   * instead by `loadOwnershipChangeRows`, behind
   * `/accounts/{ss58}/entities` and `/subnets/{netuid}/ownership-history` --
   * two routes that are not chain-scope and whose cold tier reads the stream
   * directly.
   *
   * A POSITIVE DECLARATION, not an exemption: it says which consumer exists,
   * so the invariant still fails for a lane that names none. An exemption list
   * would only say the rule does not apply here, which is the shape that lets
   * a genuinely unread artifact hide.
   */
  servedBy?: string;
  /** The artifact body ({schema_version, generated_at, row_count, windows}),
   * or null when the lakehouse could not answer EVERY query — a partial
   * artifact would serve one window's fresh numbers next to another's
   * garbage, so all-or-nothing is the only honest contract. */
  compute(
    env: Env,
    network: ChainNetworkId,
  ): Promise<Record<string, unknown> | null>;
  /**
   * Optional: fan ONE computed body out across several R2 keys, as
   * `key -> body`. Defaults to `{ [artifactKey]: body }`.
   *
   * Exists because a lane can derive answers of wildly different sizes from
   * a single expensive read, and a reader should not have to fetch and parse
   * the ones it will not look at. chain-deregistrations is the case: its
   * rollup body is ~8 KB and its per-hotkey index ~1.5 MB, both from the same
   * 693 MB pull. Splitting is the only way to keep the chain and subnet
   * scopes cheap without paying for the pull twice.
   *
   * The split runs INSIDE the same all-or-nothing write below: either every
   * key lands or the previous tick's objects all survive together.
   */
  split?(body: Record<string, unknown>): Record<string, unknown>;
}

/** Every value a lane inlines below is a module constant or a computed
 * integer — never caller input — per src/history-readers.ts's no-bound-params
 * contract. */
function transferWindowSql(cutoff: number, network: ChainNetworkId): string[] {
  const scope =
    `FROM ${chainTable("account_events", network)} ` +
    `WHERE event_kind = '${TRANSFER_KIND}' AND observed_at >= ${cutoff}`;
  // The same five statements workers/data-api.ts issues for this route, in
  // the same split: the two DISTINCT counts were separated there because each
  // one alone is the heaviest scan in the family, and the same
  // one-heavy-aggregation-per-statement shape keeps each query under R2 SQL's
  // own per-query ceiling here.
  return [
    `SELECT COUNT(*) AS transfer_count, ` +
      `COALESCE(SUM(amount_tao), 0) AS total_volume_tao, ` +
      `MAX(observed_at) AS newest_observed ${scope}`,
    `SELECT COUNT(DISTINCT hotkey) AS unique_senders ${scope}`,
    `SELECT COUNT(DISTINCT coldkey) AS unique_receivers ${scope}`,
    // Leaderboards are precomputed at the route's MAXIMUM limit so every
    // smaller ?limit= is a prefix slice of the same total order
    // (volume DESC, address ASC) — one artifact serves every limit, the way
    // one top-holders artifact serves every sort.
    `SELECT hotkey AS address, SUM(amount_tao) AS volume_tao, ` +
      `COUNT(*) AS transfer_count ${scope} AND hotkey IS NOT NULL ` +
      `GROUP BY hotkey ORDER BY volume_tao DESC, hotkey ASC ` +
      `LIMIT ${CHAIN_TRANSFER_LIMIT_MAX}`,
    `SELECT coldkey AS address, SUM(amount_tao) AS volume_tao, ` +
      `COUNT(*) AS transfer_count ${scope} AND coldkey IS NOT NULL ` +
      `GROUP BY coldkey ORDER BY volume_tao DESC, coldkey ASC ` +
      `LIMIT ${CHAIN_TRANSFER_LIMIT_MAX}`,
  ];
}

/** One window's five answers from the rows, or null when one fails. */
async function transferWindowRows(
  env: Env,
  cutoff: number,
  network: ChainNetworkId,
): Promise<ChainCoreTransfersWindow | null> {
  const [
    totalsSql,
    sendersCountSql,
    receiversCountSql,
    sendersSql,
    receiversSql,
  ] = transferWindowSql(cutoff, network);
  // Sequential on purpose: one second-scale scan in flight at a time, the
  // posture every cold-tier caller of r2SqlQuery takes.
  const totals = await laneQuery(env, totalsSql!);
  if (totals === null) return null;
  const senderCount = await laneQuery(env, sendersCountSql!);
  if (senderCount === null) return null;
  const receiverCount = await laneQuery(env, receiversCountSql!);
  if (receiverCount === null) return null;
  const senders = await laneQuery(env, sendersSql!);
  if (senders === null) return null;
  const receivers = await laneQuery(env, receiversSql!);
  if (receivers === null) return null;
  return { totals, senderCount, receiverCount, senders, receivers };
}

/** GET /api/v1/chain/transfers, every supported window, from the lakehouse
 * account_events Transfer feed — the R2 SQL replication of data-api's route
 * queries, windows computed from this run's generated_at. */
async function computeChainTransfers(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const windows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of projectionWindows(
    env,
    network,
    ACCOUNT_TABLES,
    CHAIN_TRANSFER_WINDOWS,
  )) {
    const cutoff = generatedAt - days * DAY_MS;
    // The chain core's transfer spans where they hold the window
    // (src/chain-core-transfers.ts, migration 0105), otherwise the rows as
    // before.
    const window =
      (await loadChainCoreTransfers(
        env,
        network,
        cutoff,
        CHAIN_TRANSFER_LIMIT_MAX,
      )) ?? (await transferWindowRows(env, cutoff, network));
    if (window === null) return null;
    const { totals, senderCount, receiverCount, senders, receivers } = window;
    windows[label] = {
      days,
      // The exact `totals` object data-api hands buildChainTransfers: the
      // single-row aggregate spread together with the two DISTINCT counts.
      totals: {
        ...(totals[0] ?? null),
        unique_senders: senderCount[0]?.unique_senders ?? 0,
        unique_receivers: receiverCount[0]?.unique_receivers ?? 0,
      },
      senders,
      receivers,
    };
    rowCount += senders.length + receivers.length;
  }
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    windows,
  };
}

/** GET /api/v1/chain/stake-flow, every supported window — data-api's single
 * GROUP BY netuid, event_kind aggregate in R2 SQL, rows stored verbatim so
 * the reader's buildChainStakeFlow pass serves every limit. */
/**
 * The windows this lane precomputes: the UNION of the chain-wide route's set
 * and the per-subnet route's, because both are served from this one artifact
 * (src/subnet-stake-flow-artifact.ts). The rows are grouped by
 * (netuid, event_kind) either way, so the per-subnet route costs no extra
 * query -- only the 90d window it accepts and the chain route does not.
 *
 * Each reader still gates on its OWN route's window set, so widening this does
 * not widen either route's accepted parameters.
 */
export const STAKE_FLOW_PROJECTION_WINDOWS: Record<string, number> = {
  ...CHAIN_STAKE_FLOW_WINDOWS,
  ...STAKE_FLOW_WINDOWS,
};

async function computeChainStakeFlow(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  // The chain core holds mainnet alone; another network keeps its reader.
  const coreOwns =
    network === DEFAULT_CHAIN_NETWORK && chainViewsStore(env) !== null;
  const windows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of projectionWindows(
    env,
    network,
    ACCOUNT_TABLES,
    STAKE_FLOW_PROJECTION_WINDOWS,
  )) {
    const cutoff = generatedAt - days * DAY_MS;
    // The generic native reader shares the same account-events table and
    // cannot supply missing coverage. Only a separate owner may serve here.
    const rows = coreOwns
      ? await loadChainCoreStakeFlow(env, network, cutoff)
      : await laneQuery(
          env,
          `SELECT netuid, event_kind, COALESCE(SUM(amount_tao), 0) AS total_tao, ` +
            `COUNT(*) AS event_count, MAX(observed_at) AS last_observed ` +
            `FROM ${chainTable("account_events", network)} ` +
            `WHERE event_kind IN ('${STAKE_ADDED_KIND}', '${STAKE_REMOVED_KIND}') ` +
            `AND observed_at >= ${cutoff} GROUP BY netuid, event_kind`,
        );
    if (rows === null) return null;
    windows[label] = { days, rows };
    rowCount += rows.length;
  }
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    windows,
  };
}

/** data-api renders its per-UTC-day buckets with
 * to_char(to_timestamp(observed_at / 1000), 'YYYY-MM-DD'); R2 SQL has no
 * proven date-render function, so the day lanes group by this integer UTC
 * epoch-day instead — exact for the non-negative epoch-ms observed_at values
 * the lakehouse holds (integer division truncates toward zero, which is floor
 * for non-negatives) — and epochDayIso renders the identical 'YYYY-MM-DD'
 * label writer-side. */
const EPOCH_DAY_EXPR = `observed_at / ${DAY_MS}`;

/** The unsigned-inherent filter data-api writes as
 * `COUNT(*) FILTER (WHERE signer IS NOT NULL)`: the FILTER clause is
 * unprobed in R2 SQL, and this CASE form is its textbook-equivalent
 * expansion, not an approximation. */
const SIGNED_COUNT_EXPR = "SUM(CASE WHEN signer IS NOT NULL THEN 1 ELSE 0 END)";

/** GET /api/v1/chain/activity's four statements for one window cutoff — the
 * same split data-api runs (base extrinsic aggregate, the per-day DISTINCT
 * signer count in its own statement, the blocks aggregate, and the blocks
 * freshness read), grouped by UTC epoch-day instead of a rendered string. */
function chainActivityWindowSql(
  cutoff: number,
  network: ChainNetworkId,
): string[] {
  const extrinsics = `FROM ${chainTable("extrinsics", network)} WHERE observed_at >= ${cutoff}`;
  const blocks = `FROM ${chainTable("blocks", network)} WHERE observed_at >= ${cutoff}`;
  return [
    // `success = TRUE` (not the bare `success` data-api writes) is the
    // predicate form the extrinsics cold tier already issues against this
    // exact column — proven, and boolean-identical.
    `SELECT ${EPOCH_DAY_EXPR} AS day_index, COUNT(*) AS extrinsic_count, ` +
      `SUM(CASE WHEN success = TRUE THEN 1 ELSE 0 END) AS successful_extrinsics ` +
      `${extrinsics} GROUP BY day_index`,
    `SELECT ${EPOCH_DAY_EXPR} AS day_index, ` +
      `COUNT(DISTINCT signer) AS unique_signers ` +
      `${extrinsics} GROUP BY day_index`,
    `SELECT ${EPOCH_DAY_EXPR} AS day_index, COUNT(*) AS block_count, ` +
      `SUM(event_count) AS event_count ${blocks} GROUP BY day_index`,
    `SELECT MAX(observed_at) AS newest_observed ${blocks}`,
  ];
}

/** Re-key one day-grouped result set from the integer epoch-day to data-api's
 * 'YYYY-MM-DD' `day` string, or null when a day index is unrenderable — a
 * malformed bucket must decline the whole compute, never mislabel a day. */
function withDayLabels(
  rows: Record<string, unknown>[],
): Record<string, unknown>[] | null {
  const out: Record<string, unknown>[] = [];
  for (const { day_index: dayIndex, ...rest } of rows) {
    const day = epochDayIso(dayIndex);
    if (day === null) return null;
    out.push({ day, ...rest });
  }
  return out;
}

/** GET /api/v1/chain/activity, every supported window — data-api's per-UTC-day
 * extrinsics/blocks aggregates in R2 SQL, with the DISTINCT-signer counts
 * merged into the extrinsic rows exactly as that route merges them before
 * buildChainActivity. */
async function computeChainActivity(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const windows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of projectionWindows(
    env,
    network,
    ACTIVITY_TABLES,
    ANALYTICS_WINDOW_DAYS,
  )) {
    const cutoff = generatedAt - days * DAY_MS;
    const [baseSql, signersSql, blocksSql, freshSql] = chainActivityWindowSql(
      cutoff,
      network,
    );
    // The chain core's day rollups where they hold the window
    // (src/chain-core-extrinsic-days.ts), otherwise the rows as before.
    const rolled = await loadChainCoreExtrinsicDays(env, network, cutoff);
    const base =
      rolled?.map((row) => ({
        day_index: row.day_index,
        extrinsic_count: row.extrinsic_count,
        successful_extrinsics: row.successful_extrinsics,
      })) ?? (await laneQuery(env, baseSql!));
    if (base === null) return null;
    const signers =
      rolled?.map((row) => ({
        day_index: row.day_index,
        unique_signers: row.unique_signers,
      })) ?? (await laneQuery(env, signersSql!));
    if (signers === null) return null;
    const blocks = await laneQuery(env, blocksSql!);
    if (blocks === null) return null;
    const fresh = await laneQuery(env, freshSql!);
    if (fresh === null) return null;
    const signersByDay = new Map(
      signers.map((row) => [String(row.day_index), row.unique_signers]),
    );
    const merged = base.map((row) => ({
      ...row,
      unique_signers: signersByDay.get(String(row.day_index)) ?? 0,
    }));
    const extrinsicRows = withDayLabels(merged);
    if (extrinsicRows === null) return null;
    const blockRows = withDayLabels(blocks);
    if (blockRows === null) return null;
    const window = {
      days,
      extrinsic_rows: extrinsicRows,
      block_rows: blockRows,
      newest_observed: fresh[0]?.newest_observed ?? null,
    };
    // A successful query is not necessarily current: when the decoder stops,
    // R2 SQL keeps returning the last rows and the cron would otherwise stamp
    // them with a new generated_at forever. Decline the whole write so the
    // previous artifact ages into the projection watchdog, and only recover
    // once both source tables cover the last complete UTC day again.
    if (
      !chainActivityCoverageIsCurrent(
        window,
        new Date(generatedAt).toISOString(),
        { requireCompleteDay: true },
      )
    ) {
      return null;
    }
    windows[label] = window;
    rowCount += extrinsicRows.length + blockRows.length;
  }
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    windows,
  };
}

/** GET /api/v1/chain/calls' statements for one window cutoff: freshness, the
 * grouped rows for BOTH group_by variants (each at the route's maximum limit
 * so every smaller ?limit= is a prefix slice of the same total order), and
 * the unfiltered full-window share denominator. The optional call_module
 * scope is supplied only for native module-specific windows. */
function chainCallsWindowSql(
  cutoff: number,
  network: ChainNetworkId,
  modulePredicate: string,
): string[] {
  const scope = `FROM ${chainTable("extrinsics", network)} WHERE observed_at >= ${cutoff}${modulePredicate}`;
  return [
    `SELECT MAX(observed_at) AS newest_observed ${scope}`,
    `SELECT call_module, COUNT(*) AS count ${scope} ` +
      `AND call_module IS NOT NULL GROUP BY call_module ` +
      `ORDER BY count DESC, call_module ASC LIMIT ${CHAIN_CALLS_LIMIT_MAX}`,
    `SELECT call_module, call_function, COUNT(*) AS count ${scope} ` +
      `AND call_module IS NOT NULL GROUP BY call_module, call_function ` +
      `ORDER BY count DESC, call_module ASC, call_function ASC ` +
      `LIMIT ${CHAIN_CALLS_LIMIT_MAX}`,
    `SELECT COUNT(*) AS total ${scope}`,
  ];
}

/** GET /api/v1/chain/calls, every supported window and both group_by
 * variants — data-api's call-mix breakdown with the share denominator read
 * separately, pre-LIMIT, exactly like the live tier. */
async function computeChainCalls(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const windows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of projectionWindows(
    env,
    network,
    EXTRINSIC_TABLES,
    ANALYTICS_WINDOW_DAYS,
  )) {
    const [freshSql, moduleSql, moduleFunctionSql, totalSql] =
      chainCallsWindowSql(
        generatedAt - days * DAY_MS,
        network,
        projectionModulePredicate(env),
      );
    const fresh = await laneQuery(env, freshSql!);
    if (fresh === null) return null;
    const moduleRows = await laneQuery(env, moduleSql!);
    if (moduleRows === null) return null;
    const moduleFunctionRows = await laneQuery(env, moduleFunctionSql!);
    if (moduleFunctionRows === null) return null;
    const total = await laneQuery(env, totalSql!);
    if (total === null) return null;
    windows[label] = {
      days,
      newest_observed: fresh[0]?.newest_observed ?? null,
      total: total[0]?.total ?? 0,
      groups: {
        module: moduleRows,
        module_function: moduleFunctionRows,
      },
    };
    rowCount += moduleRows.length + moduleFunctionRows.length;
  }
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    windows,
  };
}

/** Postgres computes chain/fees' exact per-day medians with
 * PERCENTILE_CONT(0.5) WITHIN GROUP; R2 SQL has no proven ordered-set
 * aggregates, so this is the same statistic from probed primitives: rank the
 * non-NULL values per day (PERCENTILE_CONT ignores NULLs), keep the middle
 * one (odd count) or middle two (even count), and AVG them — which IS the
 * 0.5-quantile linear interpolation, not an approximation of it. */
function chainFeesMedianSql(
  cutoff: number,
  column: string,
  network: ChainNetworkId,
  modulePredicate: string,
): string {
  return (
    `WITH ranked AS (SELECT ${EPOCH_DAY_EXPR} AS day_index, ${column}, ` +
    `ROW_NUMBER() OVER (PARTITION BY ${EPOCH_DAY_EXPR} ORDER BY ${column}) AS rn, ` +
    `COUNT(*) OVER (PARTITION BY ${EPOCH_DAY_EXPR}) AS cnt ` +
    `FROM ${chainTable("extrinsics", network)} WHERE observed_at >= ${cutoff}${modulePredicate} ` +
    `AND signer IS NOT NULL AND ${column} IS NOT NULL) ` +
    `SELECT day_index, AVG(${column}) AS median_value FROM ranked ` +
    `WHERE rn * 2 = cnt OR rn * 2 = cnt + 1 OR rn * 2 = cnt + 2 ` +
    `GROUP BY day_index`
  );
}

/** GET /api/v1/chain/fees' non-median statements for one window cutoff. */
function chainFeesWindowSql(
  cutoff: number,
  network: ChainNetworkId,
  modulePredicate: string,
): string[] {
  const scope = `FROM ${chainTable("extrinsics", network)} WHERE observed_at >= ${cutoff}${modulePredicate}`;
  return [
    `SELECT ${EPOCH_DAY_EXPR} AS day_index, COUNT(*) AS extrinsic_count, ` +
      `${SIGNED_COUNT_EXPR} AS signed_extrinsic_count, ` +
      `SUM(COALESCE(fee_tao, 0)) AS total_fee_tao, ` +
      `SUM(COALESCE(tip_tao, 0)) AS total_tip_tao ` +
      `${scope} GROUP BY day_index`,
    `SELECT signer, SUM(COALESCE(fee_tao, 0)) AS total_fee_tao, ` +
      `SUM(COALESCE(tip_tao, 0)) AS total_tip_tao, ` +
      `COUNT(*) AS extrinsic_count ${scope} AND signer IS NOT NULL ` +
      `GROUP BY signer ORDER BY total_fee_tao DESC, signer ASC ` +
      `LIMIT ${CHAIN_FEES_LIMIT_MAX}`,
    `SELECT MAX(observed_at) AS newest_observed ${scope}`,
  ];
}

/** GET /api/v1/chain/fees, every supported window — the per-UTC-day fee/tip
 * series, the top-fee-payer leaderboard at the route's maximum limit, and the
 * exact per-day medians, merged into data-api's medianRows shape (a day
 * absent from a median column means every value was NULL, which is exactly
 * the NULL median PERCENTILE_CONT reports). Native module scopes use these same queries and builders. */
async function computeChainFees(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const windows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of projectionWindows(
    env,
    network,
    EXTRINSIC_TABLES,
    ANALYTICS_WINDOW_DAYS,
  )) {
    const cutoff = generatedAt - days * DAY_MS;
    const modulePredicate = projectionModulePredicate(env);
    const [dailySql, payersSql, freshSql] = chainFeesWindowSql(
      cutoff,
      network,
      modulePredicate,
    );
    // The chain core's day rollups where they hold the window and it is the
    // whole chain's (src/chain-core-extrinsic-days.ts), otherwise the rows.
    const rolled =
      modulePredicate === ""
        ? await loadChainCoreExtrinsicDays(env, network, cutoff)
        : null;
    const daily =
      rolled?.map((row) => ({
        day_index: row.day_index,
        extrinsic_count: row.extrinsic_count,
        signed_extrinsic_count: row.signed_extrinsic_count,
        total_fee_tao: row.total_fee_tao,
        total_tip_tao: row.total_tip_tao,
      })) ?? (await laneQuery(env, dailySql!));
    if (daily === null) return null;
    const payers = await laneQuery(env, payersSql!);
    if (payers === null) return null;
    const feeMedians = await laneQuery(
      env,
      chainFeesMedianSql(
        cutoff,
        "fee_tao",
        network,
        projectionModulePredicate(env),
      ),
    );
    if (feeMedians === null) return null;
    const tipMedians = await laneQuery(
      env,
      chainFeesMedianSql(
        cutoff,
        "tip_tao",
        network,
        projectionModulePredicate(env),
      ),
    );
    if (tipMedians === null) return null;
    const fresh = await laneQuery(env, freshSql!);
    if (fresh === null) return null;
    const dailyRows = withDayLabels(daily);
    if (dailyRows === null) return null;
    // Merge the two per-column median passes into the one medianRows list
    // data-api hands buildChainFees ({day, median_fee_tao, median_tip_tao}).
    const medianByDay = new Map<
      string,
      { median_fee_tao?: unknown; median_tip_tao?: unknown }
    >();
    for (const row of feeMedians) {
      const day = epochDayIso(row.day_index);
      if (day === null) return null;
      medianByDay.set(day, { median_fee_tao: row.median_value });
    }
    for (const row of tipMedians) {
      const day = epochDayIso(row.day_index);
      if (day === null) return null;
      const entry = medianByDay.get(day) ?? {};
      entry.median_tip_tao = row.median_value;
      medianByDay.set(day, entry);
    }
    const medianRows = [...medianByDay.entries()].map(([day, medians]) => ({
      day,
      ...medians,
    }));
    windows[label] = {
      days,
      newest_observed: fresh[0]?.newest_observed ?? null,
      daily_rows: dailyRows,
      median_rows: medianRows,
      payer_rows: payers,
    };
    rowCount += dailyRows.length + payers.length;
  }
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    windows,
  };
}

/** GET /api/v1/chain/signers' statements for one window cutoff: the separate
 * freshness read data-api needs (grouped rows carry last_tx_block, not a
 * network observed_at), then the leaderboard in BOTH supported sort orders at
 * the route's maximum limit. Native module windows apply the same predicates to every statement. */
function chainSignersWindowSql(
  cutoff: number,
  network: ChainNetworkId,
  modulePredicate: string,
): string[] {
  const scope = `FROM ${chainTable("extrinsics", network)} WHERE observed_at >= ${cutoff}${modulePredicate}`;
  const leaderboard = (orderBy: string) =>
    `SELECT signer, COUNT(*) AS tx_count, ` +
    `SUM(COALESCE(fee_tao, 0)) AS total_fee_tao, ` +
    `SUM(COALESCE(tip_tao, 0)) AS total_tip_tao, ` +
    `MAX(block_number) AS last_tx_block ${scope} AND signer IS NOT NULL ` +
    `GROUP BY signer ORDER BY ${orderBy} DESC, signer ASC ` +
    `LIMIT ${CHAIN_SIGNERS_LIMIT_MAX}`;
  return [
    `SELECT MAX(observed_at) AS newest_observed ${scope}`,
    leaderboard("tx_count"),
    leaderboard("total_fee_tao"),
  ];
}

/** GET /api/v1/chain/signers, every supported window and both sorts. */
async function computeChainSigners(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const windows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of projectionWindows(
    env,
    network,
    EXTRINSIC_TABLES,
    ANALYTICS_WINDOW_DAYS,
  )) {
    const [freshSql, txCountSql, feeSql] = chainSignersWindowSql(
      generatedAt - days * DAY_MS,
      network,
      projectionModulePredicate(env),
    );
    const fresh = await laneQuery(env, freshSql!);
    if (fresh === null) return null;
    const txCountRows = await laneQuery(env, txCountSql!);
    if (txCountRows === null) return null;
    const feeRows = await laneQuery(env, feeSql!);
    if (feeRows === null) return null;
    windows[label] = {
      days,
      newest_observed: fresh[0]?.newest_observed ?? null,
      sorts: {
        tx_count: txCountRows,
        total_fee_tao: feeRows,
      },
    };
    rowCount += txCountRows.length + feeRows.length;
  }
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    windows,
  };
}

/** GET /api/v1/chain/alpha-volume — data-api's single GROUP BY netuid,
 * event_kind aggregate over the route's fixed rolling 24h window, rows
 * stored verbatim for buildChainAlphaVolume (which owns ranking, the network
 * rollup, the distribution, and the limit slice). */
async function computeChainAlphaVolume(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const cutoff = generatedAt - DAY_MS;
  const rows = await laneQuery(
    env,
    `SELECT netuid, event_kind, ` +
      `COALESCE(SUM(alpha_amount), 0) AS alpha_volume, ` +
      `COALESCE(SUM(amount_tao), 0) AS tao_volume, ` +
      `COUNT(*) AS event_count, MAX(observed_at) AS last_observed ` +
      `FROM ${chainTable("account_events", network)} ` +
      `WHERE event_kind IN ('${STAKE_ADDED_KIND}', '${STAKE_REMOVED_KIND}') ` +
      `AND observed_at >= ${cutoff} GROUP BY netuid, event_kind`,
  );
  if (rows === null) return null;
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rows.length,
    // The route has no ?window= param; the one fixed window keeps the same
    // envelope shape as every sibling artifact.
    windows: { "24h": { days: 1, rows } },
  };
}

/** The network-distinct + per-subnet statement pair shared by the
 * stake-transfers and stake-moves lanes (data-api's exact two statements for
 * each route — only the event kind and the count column names differ). */
function subnetDistinctWindowSql(
  cutoff: number,
  eventKind: string,
  countAlias: string,
  distinctAlias: string,
  network: ChainNetworkId,
): {
  newestSql: string;
  networkSql: string;
  subnetCountSql: string;
  subnetDistinctSql: string;
  countAlias: string;
  distinctAlias: string;
} {
  const scope =
    `FROM ${chainTable("account_events", network)} ` +
    `WHERE event_kind = '${eventKind}' AND observed_at >= ${cutoff}`;
  return {
    // ONE HEAVY AGGREGATION PER STATEMENT. The chain-wide DISTINCT used to
    // share a statement with `MAX(observed_at)`, and that pairing is what
    // stopped these two lanes writing on 2026-08-03 -- they declined every
    // tick for 31 hours while the routes over them served a card whose newest
    // event was 44 hours old (#9423). Its sibling `transferWindowSql` was
    // already split for exactly this reason, and says so: each DISTINCT alone
    // is the heaviest scan in the family, and bundling one with anything else
    // pushes the statement past R2 SQL's own per-query ceiling as the table
    // grows. This is that same remedy, applied to the lane that still had the
    // bundled shape.
    //
    // Only the FIRST statement's row carries `newest_observed`, so the split
    // is invisible downstream -- see how computeSubnetDistinctWindow merges
    // them back into one chain-wide row.
    newestSql: `SELECT MAX(observed_at) AS newest_observed ${scope}`,
    networkSql: `SELECT COUNT(DISTINCT coldkey) AS ${distinctAlias} ${scope}`,
    countAlias,
    distinctAlias,
    // The per-subnet counts, SPLIT for the same reason. Measured 2026-08-04,
    // this is the statement that actually 422s:
    //
    //   40015 scan budget exceeded: scanning too much data for
    //   count(DISTINCT) with GROUP BY
    //
    // so the plain tally and the DISTINCT are issued separately and merged by
    // netuid below. APPROX_DISTINCT is the engine's own first suggestion and
    // is refused on purpose: `distinct_movers` is a PUBLISHED field, and an
    // approximate answer under a name callers read as exact is worse than an
    // honest decline.
    subnetCountSql:
      `SELECT netuid, COUNT(*) AS ${countAlias} ${scope} ` +
      `GROUP BY netuid ORDER BY ${countAlias} DESC, netuid ASC`,
    subnetDistinctSql:
      `SELECT netuid, COUNT(DISTINCT coldkey) AS ${distinctAlias} ${scope} ` +
      `GROUP BY netuid`,
  };
}

/** One stake-transfers/stake-moves window: the network DISTINCT row, then —
 * only when the window observed anything, data-api's exact guard — the
 * per-subnet aggregate. Returns null on any query failure. */
async function computeSubnetDistinctWindow(
  env: Env,
  sql: {
    newestSql: string;
    networkSql: string;
    subnetCountSql: string;
    subnetDistinctSql: string;
    countAlias: string;
    distinctAlias: string;
  },
): Promise<{
  network: Record<string, unknown> | null;
  rows: Record<string, unknown>[];
} | null> {
  // The window's newest event first: cheap, and it is what decides whether the
  // per-subnet scan is worth issuing at all (data-api's own guard).
  const newestRows = await laneQuery(env, sql.newestSql);
  if (newestRows === null) return null;
  // NO ROW AT ALL is not the same as a row saying NULL. An aggregate that ran
  // always returns exactly one row, so an empty result set means the engine
  // gave us nothing usable -- unread, not measured -- and the chain-wide row
  // stays null rather than claiming a zero nobody counted.
  if (newestRows.length === 0) return { network: null, rows: [] };
  const newest = newestRows[0]?.newest_observed ?? null;
  // A window that observed nothing needs neither heavy scan -- and its zero is
  // DERIVED, not guessed: `MAX(observed_at) IS NULL` means the window matched
  // no rows at all, so the distinct count is necessarily 0. Emitting the same
  // shape a non-empty window emits keeps a measured zero looking like one
  // rather than degrading to "unknown", which is the whole reason the chain-
  // wide row is stored separately from the per-subnet rows.
  if (newest == null) {
    return {
      network: { [sql.distinctAlias]: 0, newest_observed: null },
      rows: [],
    };
  }
  const networkRows = await laneQuery(env, sql.networkSql);
  if (networkRows === null) return null;
  // The CHAIN-WIDE scope row, not a chain network -- the artifact key it lands
  // under is `network` and cannot be renamed, but the local is named for what
  // it holds so the two senses of the word cannot be confused here.
  // Merged back into the ONE chain-wide row the artifact has always carried,
  // so splitting the statement changes nothing a reader can see.
  const chainWide = networkRows[0]
    ? { ...networkRows[0], newest_observed: newest }
    : null;
  let rows: Record<string, unknown>[] = [];
  // The guard is data-api's: only scan per-subnet once the window is known to
  // have observed something. That question now has its own cheap statement
  // above, so it is asked of `newest` rather than of the DISTINCT row -- a
  // DISTINCT that came back unusable must not also suppress the per-subnet
  // scan, which is a separate read that may well have succeeded.
  if (newest != null) {
    const subnetRows = await laneQuery(env, sql.subnetCountSql);
    if (subnetRows === null) return null;
    const distinctRows = await laneQuery(env, sql.subnetDistinctSql);
    if (distinctRows === null) return null;
    // Merged back by netuid, so the row shape the artifact has always carried
    // is unchanged and splitting the statement is invisible to every reader.
    const distinctByNetuid = new Map(
      distinctRows.map((row) => [
        String(row.netuid),
        row[sql.distinctAlias] ?? 0,
      ]),
    );
    for (const row of subnetRows) {
      row[sql.distinctAlias] = distinctByNetuid.get(String(row.netuid)) ?? 0;
    }
    rows = subnetRows;
  }
  return { network: chainWide, rows };
}

/** GET /api/v1/chain/stake-transfers, every supported window — the
 * network-wide distinct-sender row plus the per-subnet StakeTransferred
 * aggregate, stored verbatim for buildChainStakeTransfers. */
async function computeChainStakeTransfers(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const windows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of projectionWindows(
    env,
    network,
    ACCOUNT_TABLES,
    CHAIN_STAKE_TRANSFERS_WINDOWS,
  )) {
    const window = await computeSubnetDistinctWindow(
      env,
      subnetDistinctWindowSql(
        generatedAt - days * DAY_MS,
        STAKE_TRANSFERRED_EVENT_KIND,
        "transfers",
        "distinct_senders",
        network,
      ),
    );
    if (window === null) return null;
    windows[label] = { days, network: window.network, rows: window.rows };
    rowCount += window.rows.length;
  }
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    windows,
  };
}

/**
 * GET /api/v1/chain/weights, every supported window (#11418).
 *
 * The serving/prometheus lanes' shape over the WeightsSet stream.
 * `CHAIN_WEIGHTS_ROLLUP` counts distinct `uid` rather than `hotkey`, because
 * `account_events.hotkey` is NULL on all 50,890,747 WeightsSet rows -- the
 * chain event emits [netuid, uid] and nothing else. Precomputing does not
 * change that; the lane stores whatever the rollup produced.
 */
async function computeChainWeights(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  return computeAnalyticsDistinctLanes(env, network, CHAIN_WEIGHTS_ROLLUP);
}

/**
 * The SubnetOwnerChanged stream, from the first block its source holds whole
 * (#11421).
 *
 * NOT WINDOWED, unlike every lane above it. Those serve routes that ask about a
 * window; this serves two routes that ask about a HISTORY -- who has ever
 * traded a subnet -- so a window would be the wrong shape and the artifact
 * holds the entire stream it can read. It can afford to: the 895M-row event
 * table holds one such event, and a chain-wide ownership transfer does not
 * arrive in volume.
 *
 * FROM THE EVENTS FLOOR, NOT FROM GENESIS. Where the producer keeps a window
 * (the chain core), the stream is read from the first block whose events it
 * holds whole and the artifact says so in `events_from`. Reading it unbounded
 * was refused until the core held every block from genesis, so the lane wrote
 * nothing and both routes declined. Neither route needs genesis to answer:
 * current ownership is a storage read (the poller's subnet-ownership lane),
 * and a transfer before the floor is either in the owner-observation ledger
 * or stated as outside what the stream covers. A producer with all history
 * reads the whole stream, and `events_from` is null.
 *
 * Where the chain core is bound, reads the stream from the table its insert
 * trigger keeps (src/chain-core-ownership.ts, migration 0100) in the derived
 * table's columns; elsewhere
 * through `fetchOwnershipChangeRows`. Both restore `args` from its JSON string
 * (`restoreOwnershipArgs`), which `decodeChainEventArgs` requires and would
 * silently drop a row without.
 *
 * An EMPTY stream is a measured answer and stores as one. A chain on which
 * nothing has been traded is the honest state for 127 of 128 subnets, so
 * declining on it would leave both routes paying the 13-second read forever on
 * exactly the networks where the answer is cheapest to state.
 */
async function computeChainOwnership(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  // The chain core reads the stream's own rows (src/chain-core-ownership.ts):
  // through the derived events table, and then from chain.events by the
  // kind's id, the read scanned every event it holds and ran into the
  // statement timeout on every tick.
  const core = await loadChainCoreOwnershipRows(env, network);
  if (core !== undefined) {
    const rows = restoreOwnershipArgs(core?.rows ?? null);
    if (core === null || rows === null) return null;
    return {
      schema_version: 1,
      generated_at: new Date(projectionNow(env)).toISOString(),
      row_count: rows.length,
      rows,
      ...(core.fromMs === null
        ? {}
        : { events_from: new Date(core.fromMs).toISOString() }),
    };
  }
  // A windowed producer with no whole span of the events family has nothing
  // honest to publish: declining keeps the previous artifact.
  const from = projectionFloor(env, network, "chain_events");
  if (from === null) return null;
  const rows = await fetchOwnershipChangeRows(
    env,
    network,
    (_env, sql) => laneQuery(env, sql),
    from,
  );
  if (rows === null) return null;
  return {
    schema_version: 1,
    generated_at: new Date(projectionNow(env)).toISOString(),
    row_count: rows.length,
    rows,
    // Only a stream that starts at a floor says so; one read from genesis
    // keeps the artifact's shape exactly as it was.
    ...(from === undefined
      ? {}
      : { events_from: new Date(from).toISOString() }),
  };
}

/**
 * GET /api/v1/chain/weights/setters, every supported window (#11418).
 *
 * The per-IDENTITY leaderboard, so it stores `{ rows, totals }` rather than the
 * per-netuid `{ network, rows }` its siblings store -- the totals ride
 * separately because the row page is capped by `limit`, and a share computed
 * against a summed page would grow as the page shrank.
 *
 * Reads through `loadChainEventIdentityRollup`, the SAME function the
 * request-time path uses, rather than a second copy of its SQL here. That is
 * the whole claim this lane makes: identical rows, computed on a cron instead
 * of under a request, so only the variance moves.
 */
async function computeChainWeightSetters(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const windows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of projectionWindows(
    env,
    network,
    ACCOUNT_TABLES,
    ANALYTICS_WINDOW_DAYS,
  )) {
    // The chain core's spans where they are whole (src/chain-core-weight-sets.ts),
    // otherwise the rows as before.
    const outcome =
      (await loadChainCoreWeightIdentityRollup(
        env,
        network,
        CHAIN_WEIGHTS_ROLLUP,
        generatedAt - days * DAY_MS,
        IDENTITY_POPULATION_BOUND,
      )) ??
      (await loadChainEventIdentityRollup(env, CHAIN_WEIGHTS_ROLLUP, {
        windowDays: days,
        now: generatedAt,
        // The POPULATION, not a page: the route's ceiling is 100, and a lane
        // that stored only the default 20 would make `?limit=100` short for a
        // reason no caller could see. Whole, too, since the per-subnet
        // leaderboard is served from these rows (see the check below).
        limit: IDENTITY_POPULATION_BOUND,
        network,
        query: (_env, sql) => laneQuery(env, sql),
      }));
    // `empty` is a MEASURED quiet window and stores as one. Only a `gap` or a
    // `miss` fails the lane, because the runner writes only on a non-null body
    // -- which is what keeps the previous tick rather than overwriting it.
    if (outcome.kind === "empty") {
      windows[label] = { days, totals: {}, rows: [] };
      continue;
    }
    if (outcome.kind !== "answer") return null;
    // A WHOLE population or nothing (2026-12-03). The per-subnet leaderboard
    // filters these rows to one subnet, which is exact only when every setter
    // is here; the lane stored the top 1,000 of 1,052 pairs, so the least
    // active setters existed in `totals` and in no row. A window whose rows
    // fall short of its own distinct count fails the lane, which keeps the
    // previous tick and reports why, rather than publishing a page as whole.
    if (
      outcome.rollup.rows.length !==
      Number(outcome.rollup.totals.distinct_setters)
    )
      return null;
    // Each pair's hotkey, the UID's holder at its last set: the event names
    // the setter by (subnet, uid) alone.
    windows[label] = {
      days,
      totals: outcome.rollup.totals,
      rows: await withSetterHotkeys(
        selectedUidHotkeysStore(env),
        outcome.rollup.rows,
      ),
    };
    rowCount += outcome.rollup.rows.length;
  }
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    windows,
  };
}

/**
 * GET /api/v1/chain/serving, every supported window (#11419).
 *
 * The same per-subnet-distinct shape the stake-moves and stake-transfers lanes
 * use, over the AxonServed stream. Moved behind the cron because it is a
 * network-wide aggregate: measured with the engine's own metrics (#11436) it
 * reads 17.4 MiB and 682 R2 requests for 7d, which is not a large scan -- but
 * request-time reads against this engine spanned 2.00s to 31.61s on ONE query
 * against ONE subject, and `HISTORY_READ_TIMEOUT_MS` turns that tail into a decline.
 * A cron pays the variance once per interval instead of per caller.
 */
async function computeChainServing(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  return computeAnalyticsDistinctLanes(env, network, CHAIN_SERVING_ROLLUP);
}

/**
 * GET /api/v1/chain/prometheus, every supported window (#11419).
 *
 * AxonServed's twin -- the pallet emits both as (netuid, hotkey) from the same
 * serving.rs -- so it projects identically. A quiet window is a valid empty
 * measurement, and the scheduled projection keeps that answer off request-time SQL.
 */
async function computeChainPrometheus(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  return computeAnalyticsDistinctLanes(env, network, CHAIN_PROMETHEUS_ROLLUP);
}

/**
 * Every ANALYTICS_WINDOW_DAYS window of one event kind, in the artifact shape
 * the readers expect.
 *
 * Use the same identity contract as the live rollup reader: hotkeys for
 * serving events, and (netuid, uid) pairs for weights. These events have no
 * coldkey, so the stake-transfer helper would count every participant as zero.
 */
async function computeAnalyticsDistinctLanes(
  env: Env,
  network: ChainNetworkId,
  spec: ChainEventRollupSpec,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const windows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of projectionWindows(
    env,
    network,
    ACCOUNT_TABLES,
    ANALYTICS_WINDOW_DAYS,
  )) {
    // WeightsSet windows from the chain core's spans where they are whole
    // (src/chain-core-weight-sets.ts); every other spec, and a window the
    // spans cannot answer, from the rows as before.
    const outcome =
      (await loadChainCoreWeightRollup(
        env,
        network,
        spec,
        generatedAt - days * DAY_MS,
      )) ??
      (await loadChainEventRollup(env, spec, {
        windowDays: days,
        now: generatedAt,
        network,
        query: (_env, sql) => laneQuery(env, sql),
      }));
    if (outcome.kind === "empty") {
      windows[label] = {
        days,
        network: { [spec.distinctField]: 0, newest_observed: null },
        rows: [],
      };
      continue;
    }
    // One failed window fails the LANE: a partial artifact would serve a real
    // 7d beside a stale 30d under one `generated_at`, and the runner's
    // write-only-on-non-null rule keeps the previous tick instead.
    if (outcome.kind !== "answer") return null;
    const { rows, networkDistinct, subnetCount } = outcome.rollup;
    // A stored directory must contain the full subnet population. The live
    // reader's bounded page or inferred population is not a complete artifact.
    if (subnetCount !== rows.length) return null;
    windows[label] = { days, network: networkDistinct, rows };
    rowCount += rows.length;
  }
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    windows,
  };
}

/** GET /api/v1/chain/stake-moves, every supported window — same shape as the
 * stake-transfers lane over the StakeMoved stream. */
async function computeChainStakeMoves(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const windows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of projectionWindows(
    env,
    network,
    ACCOUNT_TABLES,
    CHAIN_STAKE_MOVES_WINDOWS,
  )) {
    const window = await computeSubnetDistinctWindow(
      env,
      subnetDistinctWindowSql(
        generatedAt - days * DAY_MS,
        STAKE_MOVED_EVENT_KIND,
        "movements",
        "distinct_movers",
        network,
      ),
    );
    if (window === null) return null;
    windows[label] = { days, network: window.network, rows: window.rows };
    rowCount += window.rows.length;
  }
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    windows,
  };
}

/** GET /api/v1/chain/transfer-pairs' statements for one window cutoff:
 * data-api's CTE totals rollup, then the corridor leaderboard in BOTH
 * supported sort orders at the route's maximum limit. The PAIR_FILTER
 * predicate is inlined the same way data-api inlines it (it is private to
 * src/chain-transfer-pairs.ts). */
function chainTransferPairsWindowSql(
  cutoff: number,
  network: ChainNetworkId,
): string[] {
  const scope =
    `FROM ${chainTable("account_events", network)} ` +
    `WHERE event_kind = '${TRANSFER_KIND}' AND observed_at >= ${cutoff} ` +
    `AND hotkey IS NOT NULL AND coldkey IS NOT NULL ` +
    `AND hotkey <> '' AND coldkey <> '' AND hotkey <> coldkey ` +
    `AND amount_tao IS NOT NULL AND amount_tao >= 0`;
  const leaderboard = (orderBy: string) =>
    `SELECT hotkey AS from_address, coldkey AS to_address, ` +
    `SUM(amount_tao) AS volume_tao, COUNT(*) AS transfer_count, ` +
    `MAX(block_number) AS last_block, ` +
    `MAX(observed_at) AS last_observed_at ${scope} ` +
    `GROUP BY hotkey, coldkey ORDER BY ${orderBy} ` +
    `LIMIT ${CHAIN_TRANSFER_PAIR_LIMIT_MAX}`;
  return [
    `WITH pair_totals AS (SELECT hotkey, coldkey, ` +
      `SUM(amount_tao) AS volume_tao, COUNT(*) AS transfer_count, ` +
      `MAX(observed_at) AS last_observed ${scope} ` +
      `GROUP BY hotkey, coldkey) ` +
      `SELECT COALESCE(SUM(transfer_count), 0) AS transfer_count, ` +
      `COALESCE(SUM(volume_tao), 0) AS total_volume_tao, ` +
      `COUNT(*) AS unique_pairs, ` +
      `COALESCE(MAX(volume_tao), 0) AS top_pair_volume_tao, ` +
      `MAX(last_observed) AS newest_observed FROM pair_totals`,
    leaderboard(
      "volume_tao DESC, transfer_count DESC, hotkey ASC, coldkey ASC",
    ),
    leaderboard(
      "transfer_count DESC, volume_tao DESC, hotkey ASC, coldkey ASC",
    ),
  ];
}

/** One window's three answers from the rows, or null when one fails. */
async function transferPairsWindowRows(
  env: Env,
  cutoff: number,
  network: ChainNetworkId,
): Promise<ChainCoreTransferPairsWindow | null> {
  const [totalsSql, volumeSql, countSql] = chainTransferPairsWindowSql(
    cutoff,
    network,
  );
  const totals = await laneQuery(env, totalsSql!);
  if (totals === null) return null;
  const volume = await laneQuery(env, volumeSql!);
  if (volume === null) return null;
  const count = await laneQuery(env, countSql!);
  if (count === null) return null;
  return { totals, volume, count };
}

/** GET /api/v1/chain/transfer-pairs, every supported window and both sorts. */
async function computeChainTransferPairs(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const windows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of projectionWindows(
    env,
    network,
    ACCOUNT_TABLES,
    CHAIN_TRANSFER_PAIR_WINDOWS,
  )) {
    const cutoff = generatedAt - days * DAY_MS;
    // The chain core's transfer spans where they hold the window
    // (src/chain-core-transfers.ts, migration 0105), otherwise the rows as
    // before.
    const window =
      (await loadChainCoreTransferPairs(
        env,
        network,
        cutoff,
        CHAIN_TRANSFER_PAIR_LIMIT_MAX,
      )) ?? (await transferPairsWindowRows(env, cutoff, network));
    if (window === null) return null;
    const { totals, volume: volumePairs, count: countPairs } = window;
    windows[label] = {
      days,
      totals: totals[0] ?? null,
      sorts: { volume: volumePairs, count: countPairs },
    };
    rowCount += volumePairs.length + countPairs.length;
  }
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    windows,
  };
}

/**
 * GET /api/v1/blocks/summary's card, precomputed.
 *
 * Reads the newest BLOCKS_SUMMARY_SCAN_CAP blocks -- the same fixed recent
 * window loadBlocksSummary scanned in D1, and the same ORDER BY -- then shapes
 * them with the SAME buildBlocksSummary the Postgres tier fed. Storing the
 * shaped card rather than the rows is deliberate: the route takes no
 * parameters, so there is exactly one output shape and nothing for a reader to
 * re-slice.
 *
 * An empty lakehouse answer is NOT stored. buildBlocksSummary([]) is a zeroed
 * card, and writing that over a good artifact would replace real numbers with
 * a plausible-looking blank -- exactly the silent failure the all-or-nothing
 * contract exists to prevent. The caller already holds a zeroed card as its
 * floor; it does not need one persisted.
 */
async function computeBlocksSummary(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const rows = await laneQuery(
    env,
    `SELECT ${BLOCKS_SUMMARY_READ_COLUMNS} FROM ${chainTable("blocks", network)} ` +
      `ORDER BY block_number DESC LIMIT ${BLOCKS_SUMMARY_SCAN_CAP}`,
  );
  if (rows === null || rows.length === 0) return null;
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rows.length,
    summary: buildBlocksSummary(rows),
  };
}

/**
 * GET /api/v1/chain/registrations, precomputed per window.
 *
 * THE OBVIOUS QUERY DOES NOT WORK, and that shapes this whole lane. The
 * retired loader read
 *   SELECT netuid, COUNT(*), COUNT(DISTINCT hotkey) ... GROUP BY netuid
 * which R2 SQL rejects outright on the 30d window:
 *   40015: scan budget exceeded: scanning too much data for count(DISTINCT)
 *   with GROUP BY
 * Verified live 2026-08-03. It succeeds on 7d and fails on 30d, which is
 * exactly the asymmetry the route showed in production. Narrowing by
 * block_number does not help -- the budget is spent on the DISTINCT, not the
 * row range.
 *
 * So the aggregation is DISTRIBUTED, per the engine's own remedy: group by
 * (netuid, hotkey), which carries no COUNT(DISTINCT) at all, and reduce the
 * pairs here. That is EXACT, not approximate -- deliberately not
 * APPROX_DISTINCT, because `distinct_registrants` is a published figure and
 * silently approximating it would be a data defect rather than a perf choice.
 * Measured: 30d returns 22,597 (netuid, hotkey) pairs over 32,883 events,
 * 494 MB scanned -- fine once per tick, impossible per request.
 *
 * The network rollup is computed over the SAME pairs rather than summed from
 * the per-subnet rows: one hotkey registering on three subnets is three
 * subnet-level registrants but ONE network-wide distinct registrant.
 *
 * Only the reduced rows are stored (one per netuid), never the raw pairs.
 */
async function computeChainRegistrations(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  const windows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of projectionWindows(
    env,
    network,
    ACCOUNT_TABLES,
    CHAIN_REGISTRATIONS_WINDOWS,
  )) {
    const cutoff = generatedAt - days * DAY_MS;
    const scope =
      `FROM ${chainTable("account_events", network)} ` +
      `WHERE event_kind = '${REGISTRATION_EVENT_KIND}' ` +
      `AND observed_at >= ${cutoff}`;

    // Cheap gate, no DISTINCT: the window's freshness stamp, and a null means
    // the window holds no registrations so the heavy read is worth skipping.
    const stampRows = await laneQuery(
      env,
      `SELECT MAX(observed_at) AS newest_observed ${scope}`,
    );
    if (stampRows === null) return null;
    const newestObserved = stampRows[0]?.newest_observed ?? null;

    let rows: Record<string, unknown>[] = [];
    let networkRegistrants = 0;
    if (newestObserved != null) {
      const pairs = await laneQuery(
        env,
        `SELECT netuid, hotkey, COUNT(*) AS n ${scope} GROUP BY netuid, hotkey`,
      );
      if (pairs === null) return null;

      const perNetuid = new Map<
        number,
        { registrations: number; distinct_registrants: number }
      >();
      const networkHotkeys = new Set<string>();
      for (const pair of pairs) {
        // NULL is checked before coercion, not after. `netuid` is nullable in
        // the catalog and `Number(null)` is 0, which `Number.isInteger` accepts
        // -- so a null netuid was silently attributed to SUBNET 0 and inflated
        // root's registration count. The guard was written for a malformed
        // STRING, which coerces to NaN and is caught; null is the one bad value
        // that coerces to a valid answer.
        if (pair.netuid == null) continue;
        const netuid = Number(pair.netuid);
        if (!Number.isInteger(netuid)) continue;
        const hotkey = pair.hotkey == null ? null : String(pair.hotkey);
        const events = Number(pair.n) || 0;
        const bucket = perNetuid.get(netuid) ?? {
          registrations: 0,
          distinct_registrants: 0,
        };
        bucket.registrations += events;
        // Each pair IS one distinct hotkey for this netuid -- that is what
        // grouping by (netuid, hotkey) guarantees.
        if (hotkey !== null) bucket.distinct_registrants += 1;
        perNetuid.set(netuid, bucket);
        if (hotkey !== null) networkHotkeys.add(hotkey);
      }
      networkRegistrants = networkHotkeys.size;
      rows = [...perNetuid.entries()]
        .map(([netuid, bucket]) => ({ netuid, ...bucket }))
        // The order the retired loader emitted, so the stored rows arrive at
        // the builder already ranked.
        .sort(
          (a, b) => b.registrations - a.registrations || a.netuid - b.netuid,
        );
    }

    windows[label] = {
      days,
      network: {
        distinct_registrants: networkRegistrants,
        newest_observed: newestObserved,
      },
      rows,
    };
    rowCount += rows.length;
  }
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    windows,
  };
}

/** The registration columns the deregivation derivation needs: the slot, its
 * holder, and enough ordering to say which registration came first. Named so
 * the cost note below stays attached to the exact column set it measured. */
const DEREGISTRATION_READ_COLUMNS =
  "netuid, uid, hotkey, block_number, event_index, observed_at";

/**
 * GET /api/v1/{chain,subnets/{netuid},accounts/{ss58}}/deregistrations, all
 * three scopes, precomputed per window (#9307).
 *
 * ONE PULL, NOT ONE PER WINDOW. Unlike every sibling lane this reads RAW rows
 * rather than an aggregate, because "who held this slot before" is a sequence
 * question no GROUP BY answers. So it pulls the WIDEST window once and slices
 * the narrower ones out of it, which is both cheaper (one query, not two) and
 * strictly more accurate: the 7d window then derives against 23 days of prior
 * occupancy instead of starting cold.
 *
 * PRICED BEFORE SHIPPING, per this repo's own rule. Measured live 2026-08-03
 * on the six columns above:
 *   30d  33,386 rows   693 MB scanned   ~5s
 *   7d    7,977 rows   246 MB scanned   ~4s   (not issued -- sliced instead)
 * For calibration the already-shipped chain-registrations lane's 30d
 * (netuid, hotkey) aggregate scans 508 MB, so this is 1.4x a lane that
 * already runs on the same tick, and it replaces TWO windowed reads with one.
 *
 * WHAT IT PRODUCES, on the same live pull:
 *   window   registrations   deregistrations   unattributed   subnets
 *   7d               8,064             6,338          1,726        35
 *   30d             33,386            21,579         11,807        40
 * against the 0 every one of these routes published before.
 *
 * An empty pull returns null rather than an artifact of zeros: 30 days with
 * no registration anywhere on the network is not a state this chain reaches,
 * so an empty result is a failed read wearing the shape of a quiet month, and
 * the previous tick's artifact is strictly better than persisting it
 * (computeBlocksSummary's posture).
 */
async function computeChainDeregistrations(
  env: Env,
  network: ChainNetworkId,
): Promise<Record<string, unknown> | null> {
  const generatedAt = projectionNow(env);
  // Only the windows the source holds whole, the widest of them the pull: a
  // windowed producer (the chain core) refuses a read reaching past its floor,
  // so pulling the widest DECLARED window declined every tick while the core
  // held less than thirty days. A window left out is absent, and its reader
  // declines it.
  const held = projectionWindows(
    env,
    network,
    ACCOUNT_TABLES,
    CHAIN_DEREGISTRATIONS_WINDOWS,
  );
  if (held.length === 0) return null;
  const lookbackDays = Math.max(...held.map(([, days]) => days));
  const rows = await laneQuery(
    env,
    `SELECT ${DEREGISTRATION_READ_COLUMNS} FROM ${chainTable("account_events", network)} ` +
      `WHERE event_kind = '${REGISTRATION_EVENT_KIND}' ` +
      `AND observed_at >= ${generatedAt - lookbackDays * DAY_MS}`,
  );
  if (rows === null || rows.length === 0) return null;
  const predecessors = await slotPredecessors(env, rows);

  const windows: Record<string, unknown> = {};
  const hotkeyWindows: Record<string, unknown> = {};
  let rowCount = 0;
  for (const [label, days] of held) {
    const derived = deriveDeregistrations(rows, {
      since: generatedAt - days * DAY_MS,
      predecessors,
    });
    const derivation = {
      method: DEREGISTRATION_DERIVATION_METHOD,
      lookback_days: lookbackDays,
      window_registrations: derived.registrations,
      unattributed_registrations: derived.unattributed,
      // #9708: say in the PAYLOAD what the docs already said in prose. Any
      // unattributed registration displaced a holder the lookback cannot name,
      // so every published count is a floor by at least that many events --
      // and a bare number reads as a measurement however carefully the
      // documentation hedges it.
      is_lower_bound: derived.unattributed > 0,
    };
    const subnetRows = deregistrationsByNetuid(derived.events);
    windows[label] = {
      days,
      network: deregistrationsNetworkRollup(derived.events),
      rows: subnetRows,
      derivation,
    };
    // The per-hotkey index is the SAME events keyed by the displaced holder,
    // split into its own object because it is ~200x the rollup's size.
    hotkeyWindows[label] = {
      days,
      hotkeys: deregistrationsByHotkey(derived.events),
      derivation,
    };
    rowCount += subnetRows.length;
  }
  // THE WIDEST WINDOW ONLY, and sliced per request rather than published per
  // window (#9873). Every event carries observed_at, so a 7d view is a filter
  // over the 30d list -- publishing both would duplicate ~6,300 events to save
  // a comparison. The derivation makes the same argument for pulling once and
  // slicing, one level up.
  const widest = deriveDeregistrations(rows, {
    since: generatedAt - lookbackDays * DAY_MS,
    predecessors,
  });
  return {
    schema_version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    row_count: rowCount,
    lookback_days: lookbackDays,
    windows,
    // Carried on the computed body and split off by the lane below, so the
    // expensive pull is paid for exactly once.
    hotkey_windows: hotkeyWindows,
    // Same deal: the individual evictions the rollup counts, keyed by netuid,
    // so "is MY uid at risk" is answerable at all (#9873).
    uid_events: {
      lookback_days: lookbackDays,
      unattributed_registrations: widest.unattributed,
      window_registrations: widest.registrations,
      by_netuid: deregistrationsByNetuidUid(widest.events),
    },
  };
}

/**
 * Each pulled slot's holder before its first registration in the pull, from
 * the state's holder record (src/slot-holder-store.ts), or undefined without
 * that store.
 *
 * WHY. The pull reaches back only as far as the chain core does, and a slot
 * that turned over once in that span has no earlier registration to name the
 * holder it displaced (src/deregistration-derivation.ts's header). The state
 * schema recorded that holder when it walked the subnet.
 *
 * A failed read derives from the stream alone, as before this seam existed:
 * the published bound then counts those registrations as unattributed, which
 * is a floor the payload already says it is, never a wrong number.
 */
async function slotPredecessors(
  env: Env,
  rows: Parameters<typeof firstRegistrationSlots>[0],
): Promise<Map<string, SlotPredecessor> | undefined> {
  const store = selectedSlotHolderStore(env);
  if (store === null) return undefined;
  try {
    const holders = await store.predecessors(firstRegistrationSlots(rows));
    return new Map(
      holders.map((holder) => [slotKey(holder.netuid, holder.uid), holder]),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "chain-deregistrations-slot-holders-failed",
        error: String(error),
      }),
    );
    return undefined;
  }
}

/** Fan computeChainDeregistrations' one body across its two objects: the
 * rollups the chain/subnet scopes read, and the per-hotkey index only the
 * account scope reads. */
function splitChainDeregistrations(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const {
    hotkey_windows: hotkeyWindows,
    uid_events: uidEvents,
    ...rollup
  } = body;
  return {
    [CHAIN_DEREGISTRATIONS_PROJECTION_KEY]: rollup,
    [CHAIN_DEREGISTRATIONS_HOTKEY_PROJECTION_KEY]: {
      schema_version: rollup.schema_version,
      generated_at: rollup.generated_at,
      lookback_days: rollup.lookback_days,
      windows: hotkeyWindows,
    },
    // A third object for the same reason the hotkey index is a second one:
    // only the per-subnet scope reads it, and the rollup is ~8 KB against
    // this one's per-event detail.
    [CHAIN_DEREGISTRATIONS_UID_PROJECTION_KEY]: {
      schema_version: rollup.schema_version,
      generated_at: rollup.generated_at,
      ...(uidEvents as Record<string, unknown>),
    },
  };
}

export const PROJECTION_LANES: ProjectionLane[] = [
  {
    name: "blocks-summary",
    artifactKey: BLOCKS_SUMMARY_PROJECTION_KEY,
    compute: computeBlocksSummary,
  },
  {
    name: "chain-registrations",
    artifactKey: CHAIN_REGISTRATIONS_PROJECTION_KEY,
    compute: computeChainRegistrations,
  },
  {
    name: "chain-deregistrations",
    artifactKey: CHAIN_DEREGISTRATIONS_PROJECTION_KEY,
    compute: computeChainDeregistrations,
    split: splitChainDeregistrations,
  },
  {
    name: "chain-transfers",
    artifactKey: CHAIN_TRANSFERS_PROJECTION_KEY,
    compute: computeChainTransfers,
  },
  {
    name: "chain-stake-flow",
    artifactKey: CHAIN_STAKE_FLOW_PROJECTION_KEY,
    compute: computeChainStakeFlow,
  },
  {
    name: "chain-activity",
    artifactKey: CHAIN_ACTIVITY_PROJECTION_KEY,
    compute: computeChainActivity,
  },
  {
    name: "chain-calls",
    artifactKey: CHAIN_CALLS_PROJECTION_KEY,
    compute: computeChainCalls,
  },
  {
    name: "chain-fees",
    artifactKey: CHAIN_FEES_PROJECTION_KEY,
    compute: computeChainFees,
  },
  {
    name: "chain-signers",
    artifactKey: CHAIN_SIGNERS_PROJECTION_KEY,
    compute: computeChainSigners,
  },
  {
    name: "chain-alpha-volume",
    artifactKey: CHAIN_ALPHA_VOLUME_PROJECTION_KEY,
    compute: computeChainAlphaVolume,
  },
  {
    name: "chain-stake-transfers",
    artifactKey: CHAIN_STAKE_TRANSFERS_PROJECTION_KEY,
    compute: computeChainStakeTransfers,
  },
  {
    name: "chain-transfer-pairs",
    artifactKey: CHAIN_TRANSFER_PAIRS_PROJECTION_KEY,
    compute: computeChainTransferPairs,
  },
  {
    name: "chain-stake-moves",
    artifactKey: CHAIN_STAKE_MOVES_PROJECTION_KEY,
    compute: computeChainStakeMoves,
  },
  {
    name: "chain-serving",
    artifactKey: CHAIN_SERVING_PROJECTION_KEY,
    compute: computeChainServing,
  },
  {
    name: "chain-prometheus",
    artifactKey: CHAIN_PROMETHEUS_PROJECTION_KEY,
    compute: computeChainPrometheus,
    // Prometheus announcements are sporadic; a current, successfully queried
    // 7d/30d window can contain none. Freshness and query-failure checks still apply.
    emptyIsExpected: true,
  },
  {
    name: "chain-weights",
    artifactKey: CHAIN_WEIGHTS_PROJECTION_KEY,
    compute: computeChainWeights,
  },
  {
    name: "chain-weight-setters",
    artifactKey: CHAIN_WEIGHT_SETTERS_PROJECTION_KEY,
    compute: computeChainWeightSetters,
  },
  {
    name: "chain-ownership",
    artifactKey: CHAIN_OWNERSHIP_PROJECTION_KEY,
    compute: computeChainOwnership,
    // Not a chain-scope route: the stream is read by the ENTITIES and
    // OWNERSHIP-HISTORY cold tiers, which narrow it per address and per subnet.
    servedBy: "loadOwnershipChangeRows",
    // One SubnetOwnerChanged event in the whole chain's history, so a stream
    // read from the events floor is empty almost always, and that empty is a
    // measured answer. Freshness and query failure still fault.
    emptyIsExpected: true,
  },
];

/**
 * Which chains the lanes run for, and so which the staleness watchdog expects.
 *
 * DERIVED from the chains the chain core ingests rather than listed again: a
 * lane computes from the chain core, so a chain nothing ingests has no rows to
 * project, and a lane for it declines on every tick. It was derived from the
 * lakehouse namespace map, which still names testnet after its decode lane
 * retired: the runner computed eighteen testnet lanes that could never answer,
 * and the watchdog reported every one absent. A chain gains lanes the moment
 * it gains an ingest (INGESTED_CHAIN_NETWORKS), never before.
 */
export const PROJECTION_NETWORKS: ChainNetworkId[] = [
  ...INGESTED_CHAIN_NETWORKS,
];

/** Re-exported from its home in chain-network.ts, where it sits beside
 * `networkKvKey` and `chainTable` -- the same scoping rule for the third
 * store. Kept here so the lane registry and its tests read one module. */
export { projectionKey };

export interface ProjectionLaneDeps {
  recordException?: typeof recordExceptionEvent;
}

export interface ProjectionLaneResult {
  name: string;
  ok: boolean;
  /** The written body's own row_count, or null when nothing was written. */
  rows: number | null;
  reason?: string;
}

/**
 * Run one lane: compute, and write the artifact ONLY on a non-null body. A
 * null compute (or a throwing store) leaves the previous artifact in place,
 * logs, and records one exception under `projection:<name>`.
 */
/** A body none of whose windows a windowed producer's source holds whole:
 * the same decline as a null compute, so the previous artifact stays. */
function withoutWindows(body: Record<string, unknown>): boolean {
  const windows = body.windows;
  return (
    typeof windows === "object" &&
    windows !== null &&
    Object.keys(windows).length === 0
  );
}

export async function runProjectionLane(
  env: Env,
  lane: ProjectionLane,
  deps: ProjectionLaneDeps = {},
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ProjectionLaneResult> {
  const record = deps.recordException ?? recordExceptionEvent;
  // One label for logs, telemetry and the result map, so a failing testnet lane
  // is not reported under the mainnet lane's name -- which would make an
  // exception on the secondary chain look like an outage on the primary.
  const label =
    network === DEFAULT_CHAIN_NETWORK ? lane.name : `${lane.name}:${network}`;
  const bucket = artifactWriteBucket(env);
  if (!bucket) {
    // Without the bucket a computed body has nowhere durable to land —
    // refuse before spending second-scale queries on an answer that would be
    // dropped (raw-capture-sync's posture).
    return {
      name: label,
      ok: false,
      rows: null,
      reason: "r2_binding_missing",
    };
  }
  try {
    if (lane.refreshExisting && lane.split)
      throw new Error("An artifact refresh cannot split its conditional write");
    const body = lane.refreshExisting
      ? await refreshExistingArtifact(
          env,
          projectionKey(lane.artifactKey, network),
          () => lane.compute(env, network),
        )
      : await lane.compute(env, network);
    if (body === null || (projectionWindowed(env) && withoutWindows(body))) {
      console.error(
        `[projection:${label}] compute declined; previous artifact left in place`,
      );
      await record(env, {
        error: new Error(`projection lane ${label}: compute declined`),
        route: `projection:${label}`,
        // An EXPECTED condition, not a fault (#9900). `compute()` returning
        // null is this lane's own documented "I have nothing better than what
        // is already published" answer -- handled two lines below by
        // returning reason: "compute_declined" and leaving the previous
        // artifact in place. Reporting the same handled outcome a second time
        // as an $exception cost ~25K events/month against a 100K free tier,
        // per lane per network, and drowned real faults in the inbox.
        //
        // Still recorded, and still queryable by this exact route label -- a
        // lane that goes permanently dark must remain visible. It is now a
        // counted usage_event rather than an error.
        expected: true,
        errorCode: "compute_declined",
      });
      return {
        name: label,
        ok: false,
        rows: null,
        reason: "compute_declined",
      };
    }
    const objects = lane.refreshExisting
      ? {}
      : lane.split
        ? lane.split(body)
        : { [lane.artifactKey]: body };
    for (const [key, value] of Object.entries(objects)) {
      await bucket.put(projectionKey(key, network), JSON.stringify(value));
    }
    const rows = (body as { row_count?: unknown }).row_count;
    return {
      name: label,
      ok: true,
      rows: typeof rows === "number" ? rows : null,
    };
  } catch (error) {
    // A throwing store is the same decline as a failed compute: the previous
    // artifact survives, and the NEXT lane still runs.
    console.error(
      `[projection:${label}]`,
      String((error as Error)?.message ?? error),
    );
    await record(env, { error, route: `projection:${label}` });
    return { name: label, ok: false, rows: null, reason: "lane_failed" };
  }
}

/**
 * The cron entrypoint: every registered lane, sequentially. `lanes` maps each
 * lane name to the row count it wrote, or null when it wrote nothing.
 */
export async function runProjectionLanes(
  bound: Env,
  deps: ProjectionLaneDeps = {},
): Promise<{
  ok: boolean;
  skipped?: true;
  reason?: string;
  lanes: Record<string, number | null>;
}> {
  // Where the chain core is bound, the lanes compute from it and write their
  // own keys (src/chain-core-projection.ts); the native manifest, which no
  // producer writes there, owns nothing.
  const core = await chainCoreProjectionEnv(bound, PROJECTION_NETWORKS);
  const env = core ?? bound;
  if (!core && nativeProjectionsEnabled(env)) {
    const lanes: Record<string, number | null> = {};
    let ok = true;
    for (const network of PROJECTION_NETWORKS) {
      const manifest = await loadNativeProjectionManifest(env, network, true);
      const current =
        manifest !== null &&
        manifest.generatedAt <= Date.now() &&
        Date.now() - manifest.generatedAt <= NATIVE_PROJECTION_STALE_MS;
      for (const lane of PROJECTION_LANES) {
        const name =
          network === DEFAULT_CHAIN_NETWORK
            ? lane.name
            : `${lane.name}:${network}`;
        lanes[name] = current
          ? manifest.artifacts.find(
              (item) =>
                item.artifactKey === projectionKey(lane.artifactKey, network),
            )!.rowCount
          : null;
      }
      if (!current) {
        await (deps.recordException ?? recordExceptionEvent)(env, {
          error: new Error(
            `Native projections unavailable or stale: ${network}`,
          ),
          route: `projection:native:${network}`,
        });
      }
      if (network === DEFAULT_CHAIN_NETWORK) ok = current;
    }
    return { ok, lanes };
  }
  if (!projectionQuery(env)) {
    // Unconfigured is a deliberate deployment state (local/CI/self-hosters
    // have no lakehouse), not a fault: skip quietly, the same contract as the
    // ACCOUNT_EVENTS_ROLLUP_CRON skip — an exception per tick forever would
    // burn the telemetry allowance announcing a permanent non-event.
    return {
      ok: false,
      skipped: true,
      reason: "native projection producer not configured",
      lanes: {},
    };
  }
  const lanes: Record<string, number | null> = {};
  let ok = true;
  for (const network of PROJECTION_NETWORKS) {
    for (const lane of PROJECTION_LANES) {
      const result = await runProjectionLane(env, lane, deps, network);
      lanes[result.name] = result.rows;
      // MAINNET DECIDES THE VERDICT. A testnet lane that cannot answer -- its
      // decode lane is younger and its tables can genuinely be empty for a
      // window -- must not report the whole tick as failed, or the signal that
      // mainnet is broken stops meaning anything. Its own decline is still
      // logged and recorded under its own `:testnet` route label.
      if (network === DEFAULT_CHAIN_NETWORK) ok = ok && result.ok;
    }
  }
  return { ok, lanes };
}
