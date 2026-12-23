// chain/fees' daily median fee and tip, each finished UTC day's scanned once.
//
// The lane's two median statements (chainFeesMedianSql in
// src/projection-lanes.ts) rank every signed extrinsic of the window, once for
// the fee and once for the tip. The 30-day pair ran 5.3 to 6.9 s each on every
// half-hourly tick (2026-12-23), though all but two of its days had ended and
// could give only the answer they gave before. A median cannot be folded from
// per-block parts as the day rollups' counts are, so a finished day's is kept.
//
// WHAT IS SCANNED. Each day is read alone, over its own blocks, both columns
// in one pass: the window's partial first day, today, and any finished day not
// kept yet. The rest come from the keep.
//
// A KEPT DAY IS CHECKED, NEVER TRUSTED. It carries its rows' fingerprint: how
// many extrinsics it was read from, how many were signed, and their fee and
// tip totals in rao. chain.extrinsic_days (migration 0119) holds the same four
// for every day and is kept by the writes themselves, in their own
// transaction: an insert adds to the count, and a signer filled in later adds
// to the signed count, whatever the day's age. Those are the only two writes
// that change a held day, and both counts only rise, so a late block, a refill
// or a filled signer cannot leave the fingerprint as it was. A kept day is
// used only while the two agree, and is read again when they do not. A day is
// kept only if the rows it was read from match the rollup, so a day read
// beside an uncommitted write, or one whose rollup is wrong, is never kept.
//
// THE SAME ANSWER. The value is the lane's own: the middle value, or the
// average of the middle two, each read as TAO before it is averaged. Ranking
// by rao orders the values as ranking by TAO does, since that conversion never
// reverses two of them. A day with no value in a column has no row, as in the
// lane's statement. tests/chain-core-extrinsic-medians.test.ts holds both
// against one fixture, before and after late writes to old days.
//
// THE KEEP is one generated artifact a network. A missing, unreadable or
// other-version keep means every day is read again, and a failed write means
// the next tick reads them again; neither changes an answer.
import {
  chainCoreExtrinsicWindow,
  type ChainCoreExtrinsicWindow,
} from "./chain-core-extrinsic-days.ts";
import { wholeNumber } from "./chain-core-transfers.ts";
import type { ChainNetworkId } from "./chain-network.ts";
import {
  selectedGeneratedArtifactStore,
  type GeneratedArtifactStore,
} from "./generated-artifact-store.ts";

const DAY_MS = 86_400_000;

/** What a kept day's values mean: a change to how a median is taken changes
 * this, so none taken the old way is served. */
export const MEDIANS_KEEP_VERSION = 1;
/** Days kept at most, newest first: the 30-day window several times over. */
export const MEDIANS_KEPT_MAX = 128;
/** Where a network's keep is stored, by the chain core's name for it. */
export const mediansKeepKey = (core: string) =>
  `chain-extrinsic-day-medians/${core}`;

/** One day's medians in TAO, null where no signed extrinsic has a value, with
 * the fingerprint of the rows they were read from. */
export interface DayMedians {
  held: string;
  fee: number | null;
  tip: number | null;
}

/** A day's median as the lane's statement returns it. */
interface MedianRow extends Record<string, unknown> {
  day_index: number;
  median_value: number;
}

interface ChainCoreExtrinsicMedians {
  fee: MedianRow[];
  tip: MedianRow[];
}

/** (network, first whole day): each day's fingerprint in the rollup. */
const HELD_DAYS_SQL =
  "SELECT d.day, concat_ws(':', d.extrinsics, d.signed, d.fee_rao, d.tip_rao) AS held " +
  "FROM chain.extrinsic_days d WHERE d.network_id = ? AND d.day >= ? ORDER BY d.day";

/** A UTC day's first block for the day `day` names, or one past the newest. */
const firstOf = (day: string) =>
  "COALESCE((SELECT b.block_number FROM chain.blocks b WHERE b.network_id = ? " +
  `AND b.produced_at >= to_timestamp((${day})::float8 * 86400) ` +
  "ORDER BY b.produced_at LIMIT 1), n.past)";

/** (network, network, days, network): each day's blocks, [low, high). */
const BOUNDS_SQL =
  `SELECT m.day, ${firstOf("m.day")} AS low, ${firstOf("m.day + 1")} AS high ` +
  "FROM unnest(?::integer[]) AS m(day) CROSS JOIN (SELECT COALESCE(max(block_number) + 1, 0) AS past " +
  "FROM chain.blocks WHERE network_id = ?) n ORDER BY m.day";

/** A column's signed, known values in rank order. */
const ranked = (column: string) =>
  `${column} AS (SELECT r.${column}_rao::float8 / 1e9 AS tao, ` +
  `row_number() OVER (ORDER BY r.${column}_rao) AS rn, count(*) OVER () AS cnt ` +
  `FROM r WHERE r.signer IS NOT NULL AND r.${column}_rao IS NOT NULL)`;

/** The middle one of an odd count, the middle two of an even one, averaged. */
const median = (column: string) =>
  `(SELECT avg(tao) FROM ${column} WHERE rn * 2 BETWEEN cnt AND cnt + 2) AS ${column}`;

/** (network, first block, block after the last): one day's medians and the
 * fingerprint of the rows read for them, HELD_DAYS_SQL's four. */
const DAY_SQL =
  "WITH r AS MATERIALIZED (SELECT x.signer, x.fee_rao, x.tip_rao FROM chain.extrinsics x " +
  "WHERE x.network_id = ? AND x.block_number >= ? AND x.block_number < ?), " +
  `${ranked("fee")}, ${ranked("tip")} ` +
  "SELECT (SELECT concat_ws(':', count(*), count(signer), sum(COALESCE(fee_rao, 0)), " +
  `sum(COALESCE(tip_rao, 0))) FROM r) AS held, ${median("fee")}, ${median("tip")}`;

type HeldRow = { day: unknown; held: unknown };
type BoundsRow = { day: unknown; low: unknown; high: unknown };
type DayRow = { held: unknown; fee: unknown; tip: unknown };

/** A whole number the statement returned; a malformed one fails the read. */
function count(value: unknown): number {
  const n = wholeNumber(value);
  if (n === null) throw new TypeError(`not a whole number: ${String(value)}`);
  return n;
}

const isMedian = (value: unknown): value is number | null =>
  value === null ||
  (typeof value === "number" && Number.isFinite(value) && value >= 0);

/** A stored keep's days, or none when it is another version or any part of it
 * does not parse: a keep is read whole or not at all. Pure. */
export function parseMediansKeep(value: unknown): Map<number, DayMedians> {
  const none = new Map<number, DayMedians>();
  if (typeof value !== "object" || value === null) return none;
  const { version, days } = value as { version?: unknown; days?: unknown };
  if (version !== MEDIANS_KEEP_VERSION || !Array.isArray(days)) return none;
  const kept = new Map<number, DayMedians>();
  for (const entry of days as unknown[]) {
    if (!Array.isArray(entry)) return none;
    const [day, held, fee, tip] = entry as unknown[];
    if (typeof day !== "number" || !Number.isSafeInteger(day)) return none;
    if (typeof held !== "string" || !isMedian(fee) || !isMedian(tip))
      return none;
    kept.set(day, { held, fee, tip });
  }
  return kept;
}

/** The keep as it is stored: its newest days as [day, held, fee, tip]. */
export function mediansKeepArtifact(
  kept: ReadonlyMap<number, DayMedians>,
): string {
  return JSON.stringify({
    version: MEDIANS_KEEP_VERSION,
    days: [...kept]
      .sort(([a], [b]) => a - b)
      .slice(-MEDIANS_KEPT_MAX)
      .map(([day, { held, fee, tip }]) => [day, held, fee, tip]),
  });
}

async function readDay(
  { store, core }: ChainCoreExtrinsicWindow,
  low: number,
  high: number,
): Promise<DayMedians> {
  const [row] = await store.query<DayRow>(DAY_SQL, [core, low, high]);
  if (!row || !isMedian(row.fee) || !isMedian(row.tip))
    throw new TypeError("a day's medians are unreadable");
  return { held: String(row.held), fee: row.fee, tip: row.tip };
}

/** Store the keep. A failed write is logged: the read it follows already has
 * its days, and the next tick reads them again. */
async function storeKeep(
  artifacts: GeneratedArtifactStore,
  core: string,
  kept: ReadonlyMap<number, DayMedians>,
): Promise<void> {
  try {
    await artifacts.put(mediansKeepKey(core), mediansKeepArtifact(kept));
  } catch (error) {
    console.error("chain extrinsic medians keep write failed:", error);
  }
}

/** A window's daily medians, or null where the rollups cannot vouch for its
 * days, which leaves the lane's own statements. `now` is the lane's capture
 * time: a day that has not ended by it is never kept. */
export async function loadChainCoreExtrinsicMedians(
  env: unknown,
  network: ChainNetworkId,
  cutoff: number,
  now: number,
): Promise<ChainCoreExtrinsicMedians | null> {
  try {
    const window = await chainCoreExtrinsicWindow(env, network, cutoff);
    if (!window?.folded) return null;
    const { store, core, first, wholeDay, whole } = window;
    const artifacts = selectedGeneratedArtifactStore(env);
    const kept = parseMediansKeep(
      await artifacts?.get(mediansKeepKey(core)).catch(() => null),
    );
    const found = new Map<number, DayMedians>();
    if (first < whole)
      found.set(wholeDay - 1, await readDay(window, first, whole));
    const missing = new Map<number, string>();
    const held = await store.query<HeldRow>(HELD_DAYS_SQL, [core, wholeDay]);
    for (const row of held) {
      const day = count(row.day);
      const known = kept.get(day);
      if (known && known.held === row.held) found.set(day, known);
      else missing.set(day, String(row.held));
    }
    const bounds = await store.query<BoundsRow>(BOUNDS_SQL, [
      core,
      core,
      `{${[...missing.keys()].join(",")}}`,
      core,
    ]);
    let keptNew = false;
    for (const row of bounds) {
      const day = count(row.day);
      const read = await readDay(window, count(row.low), count(row.high));
      found.set(day, read);
      if ((day + 1) * DAY_MS <= now && read.held === missing.get(day)) {
        kept.set(day, read);
        keptNew = true;
      }
    }
    if (artifacts && keptNew) await storeKeep(artifacts, core, kept);
    const days = [...found].sort(([a], [b]) => a - b);
    const column = (name: "fee" | "tip"): MedianRow[] =>
      days.flatMap(([day_index, { [name]: median_value }]) =>
        median_value === null ? [] : [{ day_index, median_value }],
      );
    return { fee: column("fee"), tip: column("tip") };
  } catch (error) {
    // Logged, since the lane's own statements answer in its place and cost
    // the whole window.
    console.error("chain extrinsic medians read failed:", error);
    return null;
  }
}
