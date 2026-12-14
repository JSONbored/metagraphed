// The root call table (/api/v1/sudo, GraphQL `sudo`, MCP get_sudo): every
// call made with root origin, newest first.
//
// It was the extrinsics feed filtered to a top-level Sudo call. The sudo key
// is a 2-of-3 multisig account, so it signs nothing itself: every root call
// since about block 7.06M reached the chain as Multisig.as_multi wrapping
// Sudo.sudo, and the feed showed none of them, only direct Sudo.sudo
// attempts by accounts that are not the key, each a failure.
//
// So the table is read from the admin actions (migration 0095, with the
// wrapped calls 0123 adds): an action a Sudo call dispatched, however it was
// wrapped, and the Sudo pallet's own calls. A row is still an extrinsic in
// the feed's shape, but its headline is the root call: `call_module` and
// `call_function` name what the Sudo call dispatched, `call_args` its
// arguments, and `success` its own result (Sudid's sudo_result), never the
// wrapper's. The extrinsic's hash, fee and tip come from the chain core.
// While 0123's refill of the rows held before it runs, a page reaches the
// newest root calls whole and may stop short of older wrapped ones: a short
// page then is labelled a window answer, as the feed's own is.
//
// With no relations store bound, or a read that fails, the feed declines to
// the extrinsics feed it was before.
import { summarizeCall } from "@jsonbored/chain-summaries";
import {
  EXTRINSIC_ROW_SETTLED_MS,
  EXTRINSIC_ROWS_KEPT_MAX,
} from "./chain-core-detail.ts";
import {
  chainCoreExtrinsicRows,
  chainViewsStore,
  type ChainViewsStore,
} from "./chain-core-read.ts";
import { recordChainCoreWindowAnswer } from "./chain-core-window.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import {
  type ExtrinsicFeedQuery,
  loadExtrinsicFeedColdTier,
} from "./extrinsics-cold-tier.ts";
import {
  buildExtrinsicFeed,
  decodeDispatchedCallArgs,
  type ExtrinsicApi,
  formatExtrinsic,
} from "./extrinsics.ts";
import { safeBlockNumber, safeNameLiteral } from "./history-readers.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import {
  type AdminActionRow,
  selectedRelationsStore,
} from "./relations-store.ts";
import { RELATIONS_PAGE_MAX } from "./route-limits.ts";
import type { HistoryReadEnv } from "./history-readers.ts";

/** The extrinsic feed's cursor: (observed_at ms, block, index). */
const CURSOR_ARITY = 3;
/** The chain core's network the root calls are read on. */
const CORE_NETWORK = "finney";
const CORE_COLUMNS =
  "block_number, extrinsic_index, extrinsic_hash, fee_tao, tip_tao, observed_at";

type Feed = ReturnType<typeof buildExtrinsicFeed>;
type Metadata = Record<string, unknown>;

let settledMetadata = new WeakMap<ChainViewsStore, Map<string, Metadata>>();
registerModuleStateReset("src/root-calls.ts", () => {
  settledMetadata = new WeakMap();
});

/** Root calls are sparse across compressed chunks. Reuse the hash, fee and
 * tip of each settled extrinsic while selecting the requested actions afresh.
 * A missing row or failed lookup remains eligible on the next read. */
async function rootCallMetadata(
  store: ChainViewsStore | null,
  actions: readonly AdminActionRow[],
): Promise<Map<string, Metadata>> {
  const rows = new Map<string, Metadata>();
  if (!store || actions.length === 0) return rows;
  let kept = settledMetadata.get(store);
  if (!kept) {
    kept = new Map();
    settledMetadata.set(store, kept);
  }
  const missing: [number, number][] = [];
  for (const action of actions) {
    const key = `${action.block_number}-${action.extrinsic_index}`;
    const row = kept.get(key);
    if (row) {
      kept.delete(key);
      kept.set(key, row);
      rows.set(key, row);
    } else {
      missing.push([Number(action.block_number), action.extrinsic_index]);
    }
  }
  if (missing.length === 0) return rows;
  const read = chainCoreExtrinsicRows(CORE_COLUMNS, CORE_NETWORK, missing);
  const settledThrough = Date.now() - EXTRINSIC_ROW_SETTLED_MS;
  try {
    for (const row of await store.query<Metadata>(read.sql, read.params)) {
      const key = `${row.block_number}-${row.extrinsic_index}`;
      rows.set(key, row);
      const observedAt = safeBlockNumber(row.observed_at);
      if (observedAt === null || observedAt > settledThrough) continue;
      if (
        [row.extrinsic_hash, row.fee_tao, row.tip_tao].some(
          (value) => value == null,
        )
      )
        continue;
      kept.set(key, row);
      if (kept.size > EXTRINSIC_ROWS_KEPT_MAX)
        kept.delete(kept.keys().next().value!);
    }
  } catch {
    // Keep the actions even when some extrinsic metadata is unavailable.
  }
  return rows;
}

/** A number the query carries, or undefined when absent, or null when it is
 * not a block-shaped number (the query is refused). */
function bound(value: unknown): number | null | undefined {
  if (value == null) return undefined;
  return safeBlockNumber(value);
}

/** One root call in the extrinsic feed's shape. */
export function rootCallExtrinsic(
  action: AdminActionRow,
  core: Record<string, unknown> | undefined,
): ExtrinsicApi {
  // An object row always formats; formatExtrinsic declines only a non-object.
  const base = formatExtrinsic({
    block_number: action.block_number,
    extrinsic_index: action.extrinsic_index,
    extrinsic_hash: core?.extrinsic_hash ?? null,
    signer: action.signer,
    call_module: action.pallet,
    call_function: action.call,
    call_args: null,
    success: action.success === null ? null : action.success ? 1 : 0,
    fee_tao: core?.fee_tao ?? null,
    tip_tao: core?.tip_tao ?? null,
    observed_at:
      action.produced_at_ms === null ? null : Number(action.produced_at_ms),
  })!;
  const callArgs = decodeDispatchedCallArgs(
    action.pallet,
    action.call,
    action.args,
  );
  return {
    ...base,
    call_args: callArgs,
    summary:
      summarizeCall(action.pallet, action.call, callArgs, {
        signer: action.signer,
      }) ?? null,
  };
}

/** The root calls a query asks for, or null when the admin actions cannot
 * answer it (no store, a failed read, an offset past one page). */
export async function loadRootCallFeed(
  env: HistoryReadEnv | null | undefined,
  /** The extrinsic feed's query, but for the module (it is fixed). */
  query: Omit<ExtrinsicFeedQuery, "module" | "signer">,
): Promise<Feed | null> {
  const limit = safeBlockNumber(query.limit);
  const offset = safeBlockNumber(query.offset ?? 0);
  if (limit === null || offset === null || limit <= 0) return null;
  const cursor = decodeCursor(query.cursor, CURSOR_ARITY);
  // An offset walk is read as one page past it, within the store's bound.
  const skip = cursor ? 0 : offset;
  if (limit + skip > RELATIONS_PAGE_MAX) return null;
  if (
    query.callFunction != null &&
    safeNameLiteral(query.callFunction) === null
  )
    return null;
  if (query.success != null && typeof query.success !== "boolean") return null;
  const block = bound(query.block);
  const blockStart = bound(query.blockStart);
  const blockEnd = bound(query.blockEnd);
  const fromMs = bound(query.from);
  const toMs = bound(query.to);
  if ([block, blockStart, blockEnd, fromMs, toMs].includes(null)) return null;

  let store;
  try {
    store = selectedRelationsStore(env);
  } catch {
    return null;
  }
  if (store === null) return null;
  const low = Math.max(block ?? 0, blockStart ?? 0);
  const high = Math.min(
    block ?? Number.MAX_SAFE_INTEGER,
    blockEnd ?? Number.MAX_SAFE_INTEGER,
  );
  let page;
  try {
    page = await store.adminActions({
      netuid: null,
      before: cursor ? { block: cursor[1]!, index: cursor[2]! } : null,
      limit: limit + skip,
      root: true,
      call: (query.callFunction as string | null | undefined) ?? null,
      success: (query.success as boolean | null | undefined) ?? null,
      blockStart: low > 0 ? low : null,
      blockEnd: high < Number.MAX_SAFE_INTEGER ? high : null,
      fromMs: fromMs ?? null,
      toMs: toMs ?? null,
    });
  } catch {
    return null;
  }
  // No coverage row: the relations are not derived on this database at all.
  if (page.coverage === null) return null;
  const actions = page.rows.slice(skip, skip + limit);

  const core = await rootCallMetadata(chainViewsStore(env), actions);

  const extrinsics = actions.map((a) =>
    rootCallExtrinsic(a, core.get(`${a.block_number}-${a.extrinsic_index}`)),
  );
  const tail = actions.length === limit ? actions.at(-1)! : null;
  if (tail === null && page.coverage.derived !== true)
    recordChainCoreWindowAnswer();
  return {
    schema_version: 1,
    extrinsic_count: extrinsics.length,
    limit,
    offset,
    next_cursor: tail
      ? encodeCursor([
          Number(tail.produced_at_ms ?? 0),
          Number(tail.block_number),
          tail.extrinsic_index,
        ])
      : null,
    extrinsics,
  };
}

/** The root call table: the admin actions' root calls, or, when they cannot
 * answer, the extrinsics feed filtered to a top-level Sudo call. */
export async function loadSudoFeed(
  env: HistoryReadEnv | null | undefined,
  /** The extrinsic feed's query, but for the module (it is fixed). */
  query: Omit<ExtrinsicFeedQuery, "module" | "signer">,
): Promise<Feed | null> {
  return (
    (await loadRootCallFeed(env, query)) ??
    (await loadExtrinsicFeedColdTier(env, { ...query, module: "Sudo" }))
  );
}
