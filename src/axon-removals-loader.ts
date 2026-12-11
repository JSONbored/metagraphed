// Derive removals from neuron_daily through the shared removal rules (#10805).
// SQL selects slots that lost a reachable axon; TypeScript distinguishes a
// confirmed teardown from a missed reading or UID reuse. Keep the transition
// predicate aligned with the derivation: populated -> empty alone misses moves
// to unroutable addresses (#11399).
//
// D1 reads small subnet groups and account reads first select relevant slots
// through the hotkey index. Every selected slot retains its whole day series,
// including other hotkeys, so narrowing cannot manufacture a removal by hiding
// a replacement operator or a later confirming/recovered reading.
import {
  deriveAxonRemovals,
  type DerivedAxonRemovals,
  type NeuronAxonDayRow,
  isoDaysAgo,
} from "./axon-removal-derivation.ts";
import { AXON_LOSS_SQL, axonSequenceSql } from "./axon-transition.ts";
import {
  axonHotkeySlotsPgSql,
  axonSequencePgSql,
  boundedStateSequencePgSql,
} from "./axon-transition-pg.ts";
import { accountIdFromSs58, isFinneySs58Address } from "./finney-ss58.ts";
import { encodeAccountId32 } from "./ss58.ts";
import { coalescedReadMemo } from "./coalesced-read-memo.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  selectedAxonTransitionStore,
  type AxonTransitionStore,
} from "./axon-transition-store.ts";
export { isoDaysAgo } from "./axon-removal-derivation.ts";

/** Baseline history to retain as transition context for shorter windows. */
export const AXON_REMOVALS_LOOKBACK_DAYS = 30;

/**
 * One subnet's rollup, in the shape `buildChainAxonRemovals` already takes.
 *
 * A `type` and not an `interface`: the builders take `Record<string, unknown>[]`,
 * and an interface has no implicit index signature, so naming this as one would
 * oblige every call site to assert. Same reason as ArtifactSizeEntry in
 * scripts/build-artifacts.ts.
 */
export type AxonRemovalSubnetRow = {
  netuid: number;
  distinct_removers: number;
  removals: number;
};

export interface AxonRemovalsRollup {
  subnets: AxonRemovalSubnetRow[];
  /** Distinct hotkeys that removed an axon anywhere, and the newest removal. */
  network: { distinct_removers: number; newest_observed: string | null };
  derivation: DerivedAxonRemovals["derivation"];
  removals: DerivedAxonRemovals["removals"];
}

/**
 * The day series for every slot that lost a reachable axon in the window.
 *
 * The inner query is the narrowing, and the outer query returns the matching
 * slots WHOLE, because the derivation needs the readings on either side to tell
 * a teardown from a missed poll. It projects only the five columns
 * `NeuronAxonDayRow` names: the sequence carries `routable` and `prev_*` for
 * the predicate's benefit, and re-deciding reachability in the derivation from
 * the raw `axon` keeps `isRoutableAxon` the one place that answers it.
 */
function candidateSlotsSql(sequence: string): string {
  return (
    `WITH windowed AS MATERIALIZED (${sequence}), dropped AS (` +
    ` SELECT DISTINCT netuid, uid FROM windowed WHERE ${AXON_LOSS_SQL}` +
    ")" +
    " SELECT w.netuid, w.uid, w.snapshot_date, w.hotkey, w.axon" +
    " FROM windowed w JOIN dropped d ON d.netuid = w.netuid AND d.uid = w.uid" +
    " ORDER BY w.netuid, w.uid, w.snapshot_date"
  );
}
const CANDIDATE_SLOTS_SQL = candidateSlotsSql(axonSequenceSql());

export interface AxonRemovalsLoadDeps {
  /** Injectable for tests: a runner the shared candidate-slot SQL runs on
   * over a `neuron_daily`-shaped relation. Production reads the composed
   * axon-transition store. */
  query?: (sql: string, params: unknown[]) => Promise<unknown>;
  now?: () => number;
  /** Validated requested window. Older rows remain transition context only. */
  windowDays?: number;
  /** Subnet cards consume only this subnet, so D1 need not scan the network. */
  netuid?: number;
  /** Account reads need whole slot histories, including replacement hotkeys. */
  hotkey?: string;
}

// The native HTTP path has no edge Cache API. Keep the commonly repeated
// subnet cards within the public short cache's 60-second freshness window.
// Each memo isolates store instances and shares one pending read.
const MAX_SUBNET_ROLLUP_MEMOS = 64;

function subnetRollupMemo(netuid: number, windowDays: number) {
  return coalescedReadMemo(
    (store: AxonTransitionStore) =>
      readAxonRemovalRollup({ netuid, windowDays }, (cutoff, sinceDate) =>
        loadComposedAxonRemovalRows(store, { netuid }, cutoff, sinceDate),
      ),
    60_000,
  );
}

const subnetRollupMemos = new Map<
  string,
  ReturnType<typeof subnetRollupMemo>
>();
registerModuleStateReset("src/axon-removals-loader.ts", () => {
  subnetRollupMemos.clear();
});

/**
 * Derived removals, rolled up per subnet.
 *
 * Returns null when there is no store to read -- the caller keeps its existing
 * schema-stable empty rather than turning an unbound binding into "no removals
 * happened", which is the confident-zero this whole family is trying to stop
 * publishing.
 */
export async function loadAxonRemovals(
  env: unknown,
  deps: AxonRemovalsLoadDeps = {},
): Promise<AxonRemovalsRollup | null> {
  const { netuid, windowDays } = deps;
  if (
    netuid !== undefined &&
    (windowDays === 7 || windowDays === 30) &&
    deps.hotkey === undefined &&
    !deps.query &&
    !deps.now
  ) {
    const store = selectedAxonTransitionStore(env);
    if (store === null) return null;
    const now = Date.now();
    const key = `${netuid}:${windowDays}:${isoDaysAgo(now, 0)}`;
    let memo = subnetRollupMemos.get(key);
    if (!memo) {
      if (subnetRollupMemos.size >= MAX_SUBNET_ROLLUP_MEMOS) {
        const oldest = subnetRollupMemos.keys().next();
        if (!oldest.done) subnetRollupMemos.delete(oldest.value);
      }
      memo = subnetRollupMemo(netuid, windowDays);
      subnetRollupMemos.set(key, memo);
    }
    return memo.read(store, now);
  }
  return readAxonRemovalRollup(deps, (cutoff, sinceDate) =>
    loadAxonRemovalRows(env, deps, cutoff, sinceDate),
  );
}

async function readAxonRemovalRollup(
  deps: AxonRemovalsLoadDeps,
  readRows: (
    cutoff: string,
    sinceDate?: string,
  ) => Promise<NeuronAxonDayRow[] | null>,
): Promise<AxonRemovalsRollup | null> {
  const nowMs = (deps.now ?? Date.now)();
  // Keep the existing 30-day context for short windows and read wider account
  // windows in full, plus the preceding daily observation at the boundary.
  // The bound is a cap: the state readings start each subnet at its last
  // epoch day before the window (src/axon-transition-pg.ts).
  const lookbackDays = Math.max(
    AXON_REMOVALS_LOOKBACK_DAYS,
    (deps.windowDays ?? 0) + 1,
  );
  const cutoff = isoDaysAgo(nowMs, lookbackDays);
  const sinceDate =
    deps.windowDays === undefined
      ? undefined
      : isoDaysAgo(nowMs, deps.windowDays);
  const rows = await readRows(cutoff, sinceDate);
  if (rows === null) return null;
  return rollupAxonRemovals(
    deriveAxonRemovals(rows, {
      lookbackDays,
      sinceDate,
    }),
  );
}

/** Shared producer read; public requests use the compact projection when fresh. */
export async function loadAxonRemovalRows(
  env: unknown,
  deps: AxonRemovalsLoadDeps,
  cutoff: string,
  /** The window's first day; the state readings need history only to reach
   * the reading before it. */
  sinceDate?: string,
): Promise<NeuronAxonDayRow[] | null> {
  if (deps.query)
    return (await deps.query(CANDIDATE_SLOTS_SQL, [cutoff])) as
      NeuronAxonDayRow[] | null;
  // The composed axon-transition store is the one source: the Neon
  // `neuron_daily` table the portable reader fell back to is not in the
  // native schema.
  const composed = selectedAxonTransitionStore(env);
  if (!composed) return null;
  return loadComposedAxonRemovalRows(composed, deps, cutoff, sinceDate);
}

/**
 * The composed-tree arm.
 *
 * Unlike D1, this store has no per-request CPU ceiling to respect, so there is
 * no subnet grouping here: the window partitions by (netuid, uid) either way,
 * and one statement over the whole window gives the derivation exactly the
 * same sequences the grouped D1 reads assemble. The netuid/hotkey narrowing is
 * still applied, because a subnet card and an account read genuinely want less
 * than the network.
 *
 * `assertReadable` runs before the read, not after: a reading the text unwrap
 * cannot represent must refuse by name rather than be silently coerced into a
 * removal (or out of one).
 */
async function loadComposedAxonRemovalRows(
  store: AxonTransitionStore,
  deps: AxonRemovalsLoadDeps,
  cutoff: string,
  sinceDate = cutoff,
): Promise<NeuronAxonDayRow[]> {
  const indexed = await store.readings();
  await store.assertReadable(indexed);
  // The state readings carry each hotkey as its key's hex.
  const state = indexed === "state";
  const scope: string[] = [];
  const values: unknown[] = [cutoff];
  if (deps.netuid !== undefined) {
    scope.push("netuid = ?");
    values.push(deps.netuid);
  }
  if (deps.hotkey !== undefined) {
    // The whole slot history, including a replacement operator's readings:
    // narrowing to the hotkey's own rows could manufacture a removal by
    // hiding the reading that confirms the slot kept serving.
    scope.push(axonHotkeySlotsPgSql(indexed));
    values.push(state ? hotkeyHex(deps.hotkey) : deps.hotkey, cutoff);
  }
  // The state readings take the subnet when one is asked for, the cap and
  // the window's first day where they are made, ahead of the sequence's own
  // placeholders; the member readings are plain tables, which the sequence's
  // filter reaches.
  const oneSubnet = deps.netuid !== undefined;
  const rows = await store.query<NeuronAxonDayRow>(
    candidateSlotsSql(
      state
        ? boundedStateSequencePgSql(scope.join(" AND "), oneSubnet)
        : axonSequencePgSql(scope.join(" AND "), indexed),
    ),
    state
      ? [
          ...(oneSubnet ? [deps.netuid, deps.netuid] : []),
          cutoff,
          cutoff,
          sinceDate,
          ...values,
        ]
      : values,
  );
  return state
    ? rows.map((row) => ({
        ...row,
        hotkey: encodeAccountId32(hexToBytes(row.hotkey as string)) as string,
      }))
    : rows;
}

/** A finney SS58 as its key's hex; an address that is none matches no
 * slot. */
function hotkeyHex(ss58: string): string | null {
  return isFinneySs58Address(ss58)
    ? bytesToHex(accountIdFromSs58(ss58)!)
    : null;
}

/** Roll up already classified transitions without scanning neuron history. */
export function rollupAxonRemovals(
  derived: DerivedAxonRemovals,
): AxonRemovalsRollup {
  // Per subnet: how many removals, and how many DISTINCT hotkeys did them.
  // Distinct removers is the honest denominator -- one operator tearing down
  // forty miners is one actor, and the builder's removals_per_remover is what
  // says so.
  const perNetuid = new Map<
    number,
    { removals: number; hotkeys: Set<string> }
  >();
  const networkHotkeys = new Set<string>();
  let newest: string | null = null;
  for (const removal of derived.removals) {
    const bucket = perNetuid.get(removal.netuid) ?? {
      removals: 0,
      hotkeys: new Set<string>(),
    };
    bucket.removals += 1;
    bucket.hotkeys.add(removal.hotkey);
    perNetuid.set(removal.netuid, bucket);
    networkHotkeys.add(removal.hotkey);
    if (newest === null || removal.removed_on > newest)
      newest = removal.removed_on;
  }

  return {
    subnets: [...perNetuid]
      .map(([netuid, bucket]) => ({
        netuid,
        distinct_removers: bucket.hotkeys.size,
        removals: bucket.removals,
      }))
      .sort((a, b) => b.removals - a.removals || a.netuid - b.netuid),
    network: {
      distinct_removers: networkHotkeys.size,
      newest_observed: newest,
    },
    derivation: derived.derivation,
    removals: derived.removals,
  };
}

/**
 * The single row `buildSubnetAxonRemovals` takes, for one subnet.
 *
 * Null when the rollup itself is null -- "no store" has to stay
 * distinguishable from "this subnet removed nothing", which is a real answer
 * and returns a zeroed row.
 */
export function subnetAxonRemovalRow(
  rollup: AxonRemovalsRollup | null,
  netuid: number,
): Record<string, unknown> | null {
  if (!rollup) return null;
  const mine = rollup.removals.filter((r) => r.netuid === netuid);
  const hotkeys = new Set(mine.map((r) => r.hotkey));
  return {
    distinct_removers: hotkeys.size,
    removals: mine.length,
    // The newest removal ON THIS SUBNET, not the network's -- an observed_at
    // borrowed from elsewhere would date this card to an event it did not
    // include.
    newest_observed: mine.reduce<string | null>(
      (newest, r) =>
        newest === null || r.removed_on > newest ? r.removed_on : newest,
      null,
    ),
  };
}

/**
 * Per-subnet rows for one account, as `buildAccountAxonRemovals` takes them.
 *
 * The account here is the HOTKEY that stopped announcing. `neuron_daily` names
 * the hotkey on the slot, so a coldkey's removals are not derivable from this
 * table alone -- an empty answer for a coldkey is honest, and the same one the
 * route gave before.
 */
export function accountAxonRemovalRows(
  rollup: AxonRemovalsRollup | null,
  ss58: string,
): Record<string, unknown>[] | null {
  if (!rollup) return null;
  const perNetuid = new Map<
    number,
    { removals: number; first: string; last: string }
  >();
  for (const removal of rollup.removals) {
    if (removal.hotkey !== ss58) continue;
    const bucket = perNetuid.get(removal.netuid);
    if (bucket) {
      bucket.removals += 1;
      if (removal.removed_on < bucket.first) bucket.first = removal.removed_on;
      if (removal.removed_on > bucket.last) bucket.last = removal.removed_on;
    } else {
      perNetuid.set(removal.netuid, {
        removals: 1,
        first: removal.removed_on,
        last: removal.removed_on,
      });
    }
  }
  return [...perNetuid].map(([netuid, bucket]) => ({
    netuid,
    removals: bucket.removals,
    first_observed: bucket.first,
    last_observed: bucket.last,
  }));
}
