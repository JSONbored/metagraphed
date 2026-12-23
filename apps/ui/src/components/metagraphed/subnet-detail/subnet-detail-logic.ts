/**
 * The derivations behind /subnets/$netuid (#11612).
 *
 * Every function here is pure and takes only API shapes, so the seven
 * sections stay declarative and the arithmetic that decides what a reader
 * sees -- a rank, a delta, a residual -- is testable without a DOM.
 */
import { safeExternalUrl, type FactCellData, type FactCells } from "@jsonbored/ui-kit";
import { ROOT_NETUID } from "@/lib/metagraphed/bittensor";
import type {
  CommitmentField,
  CommitmentReveal,
  DeclaredEmissionSplit,
  EmissionSplitPoint,
  MetagraphNeuron,
  SubnetEconomics,
  SubnetHistoryPoint,
  SubnetOhlcCandle,
  SubnetAlphaAssetsState,
  SubnetGammaState,
  SubnetMechanisms,
  SubnetBaskets,
  SubnetServices,
  SubnetSwapState,
  SubnetPoolSample,
  SubnetRegistration,
  SubnetWeightDelegates,
  SubnetWeightSimilarity,
  SwapQuote,
  Surface,
  Uptime,
} from "@/lib/metagraphed/types";
import {
  formatAmount,
  formatAtomicAmount,
  formatDecimal,
  formatNumber,
  formatPct,
  formatSignedAmount,
} from "@/lib/metagraphed/format";
import { parseUnsignedDecimal, u64f64ToNumber, UNITS_PER_WHOLE } from "@/lib/metagraphed/units";

/** A registration in the netuid's list of them. */
export function registrationLabel({ registered_at_block, ended_at_block }: SubnetRegistration) {
  const from = formatNumber(registered_at_block);
  return ended_at_block === null
    ? `From block ${from} · current`
    : `Blocks ${from} to ${formatNumber(ended_at_block)} · gone`;
}

/** What to say of a registration that ended. Null while the subnet exists. */
export function goneNote(
  netuid: number,
  { registered_at_block, ended_at_block }: SubnetRegistration,
  newest: SubnetRegistration,
): string | null {
  if (ended_at_block === null) return null;
  const gone = `gone by block ${formatNumber(ended_at_block)}`;
  return registered_at_block === newest.registered_at_block
    ? `SN${netuid} no longer exists. It was ${gone}. This is what was recorded of it.`
    : `This is an earlier subnet that used netuid ${netuid}. It was registered at block ${formatNumber(registered_at_block)} and ${gone}. The subnet registered at block ${formatNumber(newest.registered_at_block)} is a different one.`;
}

/** Epochs can be a day apart and are read hourly, so a new subnet's first one
 * can be this far behind its registration. */
const FIRST_EPOCH_BLOCKS = 7_500;

/** What a pool history's first record is: where the registration starts, or
 * only where the record does. Both blocks are given, so a reader can judge. */
export function historyStart(registered: number | null, oldest: number): string {
  const first = `first recorded epoch, at block ${formatNumber(oldest)}`;
  if (registered === null) return `Start of what is recorded: the ${first}.`;
  const after = `${formatNumber(oldest - registered)} blocks after it was registered at block ${formatNumber(registered)}`;
  return oldest - registered <= FIRST_EPOCH_BLOCKS
    ? `Start of this registration: its ${first}, is ${after}.`
    : `Start of what is recorded, not of this registration: the ${first}, is ${after}.`;
}

export type Window = "7d" | "30d" | "90d";

export const WINDOW_OPTIONS = [
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "90d", label: "90d" },
] as const;

export function windowDays(window: Window): number {
  return window === "7d" ? 7 : window === "30d" ? 30 : 90;
}

const DAY_MS = 86_400_000;

/**
 * The label for a window's opening level. A series that reaches the whole
 * window opens `window` ago; one that begins inside it (a subnet younger than
 * the window, or a history the capture began recording days ago) opens on its
 * first point's day, and the label names that day. Calling a six-day-old
 * reading "30d ago" put the wrong date on a correct number.
 */
export function openingLabel(
  subject: string,
  window: Window,
  openedAt: number | null | undefined,
  now: number = Date.now(),
): string {
  if (openedAt == null || !Number.isFinite(openedAt)) return `${subject} ${window} ago`;
  // A day of slack: a daily point stamped at 00:00 UTC thirty days back is
  // still the window's opening.
  if (now - openedAt >= (windowDays(window) - 1) * DAY_MS) return `${subject} ${window} ago`;
  const day = new Date(openedAt).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  return `${subject} on ${day}`;
}

/**
 * The subnet's position in the emission ranking, 1-based.
 *
 * Ranked over EVERY row the economics list carries, not over the rows that
 * happen to declare a share: a subnet earning nothing is still ranked last,
 * and dropping it would silently promote everyone below it.
 */
/**
 * Whether the subnet's emission has not started: its economics row carries
 * `first_emission_block` and it is null. Root has no first emission and is
 * never "not started"; a row that omits the field (an older response) proves
 * nothing, so it answers false.
 */
export function emissionNotStarted(
  row: SubnetEconomics | null | undefined,
  netuid: number,
): boolean {
  if (!row || netuid === ROOT_NETUID) return false;
  return "first_emission_block" in row && row.first_emission_block === null;
}

/** The API declined the read as an unverified tier rather than answering. */
export function isDataTierUnavailable(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "data_tier_unavailable"
  );
}

export function emissionRank(rows: readonly SubnetEconomics[], netuid: number): number | null {
  if (rows.length === 0) return null;
  const share = (row: SubnetEconomics) =>
    typeof row.emission_share === "number" && Number.isFinite(row.emission_share)
      ? row.emission_share
      : -1;
  // Root (netuid 0) is not in the ranking: it is paid no emission share, so
  // placing it below every application subnet ("Ranked #133") stated a
  // measurement that does not exist. An application subnet with no share
  // still ranks last (below), since leaving it out would promote the rest.
  if (netuid === ROOT_NETUID) return null;
  const mine = rows.find((row) => row.netuid === netuid);
  if (!mine) return null;
  const ahead = rows.filter((row) => share(row) > share(mine)).length;
  return ahead + 1;
}

/** Fractional change between the first and last finite value, or null. */
export function changeOver(values: readonly (number | null | undefined)[]): number | null {
  const finite = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const first = finite[0];
  const last = finite[finite.length - 1];
  if (first === undefined || last === undefined || first === 0) return null;
  return (last - first) / first;
}

/**
 * OHLC candles → chronological close-price points, newest-last.
 *
 * The API serves candles newest-FIRST; a line drawn in that order runs
 * backwards through time and every delta reads with its sign flipped.
 */
export function closePoints(
  candles: readonly Partial<Pick<SubnetOhlcCandle, "bucket_start" | "close">>[],
  days: number,
): { t: number; v: number }[] {
  const points = candles
    .filter(
      (c) =>
        typeof c.bucket_start === "number" &&
        typeof c.close === "number" &&
        Number.isFinite(c.close),
    )
    .map((c) => ({ t: c.bucket_start as number, v: c.close as number }))
    .sort((a, b) => a.t - b.t);
  return points.slice(-days);
}

/** The trailing `days` history points, oldest-first. */
export function trailing<T extends { snapshot_date: string }>(
  points: readonly T[],
  days: number = points.length,
): T[] {
  return [...points].sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date)).slice(-days);
}

/** Traded volume in TAO over the window. */
export function volumeOver(
  candles: readonly Partial<Pick<SubnetOhlcCandle, "bucket_start" | "volume_tao">>[],
  days: number,
): number | null {
  const recent = [...candles]
    .filter((c) => typeof c.bucket_start === "number")
    .sort((a, b) => (a.bucket_start as number) - (b.bucket_start as number))
    .slice(-days);
  const sum = recent.reduce(
    (acc, c) => acc + (typeof c.volume_tao === "number" ? c.volume_tao : 0),
    0,
  );
  return recent.length > 0 ? sum : null;
}

export const EMISSION_SERIES = ["owner", "validators", "miners", "burned", "gamma"] as const;

export interface EmissionColumn {
  key: string;
  label: string;
  axisLabel: string;
  total: number;
  segments: { key: string; label: string; value: number }[];
}

const finiteOrNull = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * Per-day emission by recipient class, in alpha.
 *
 * Every segment is a DAY's alpha. The API's `validator_alpha`, `miner_alpha`
 * and `burned_alpha` are not: they sum each UID's chain `Emission`, which is
 * one tempo's payout, while `owner_alpha` is the owner's cut of the day's
 * `total_alpha`. Stacking them put a day beside a tempo -- SN133 drew its
 * owner at 82% of a column whose validators, at one tempo's 32 α, were a
 * twentieth of their day. So the UID legs are the day's distributable alpha
 * (what the owner cut, the declared burn/recycle and gamma leave) split by the
 * measured shares, which are ratios and hold for any period. A burn UID and
 * the declared burn/recycle slots both leave circulation, so both are
 * "Burned".
 *
 * Days with no daily total, or where nothing was paid, are dropped rather than
 * drawn as an empty column -- an all-zero column in a stacked chart reads as
 * "the subnet paid nobody", which is a different claim from "we have no
 * reading".
 */
export function emissionColumns(points: readonly EmissionSplitPoint[]): EmissionColumn[] {
  const columns: EmissionColumn[] = [];
  for (const point of points) {
    const total = finiteOrNull(point.total_alpha);
    const owner = finiteOrNull(point.owner_alpha);
    if (total === null || owner === null) continue;
    const removed = finiteOrNull(point.removed_alpha) ?? 0;
    const gamma = finiteOrNull(point.gamma_alpha) ?? 0;
    const distributable = Math.max(0, total - owner - removed - gamma);
    const leg = (share: number | null | undefined) => distributable * (finiteOrNull(share) ?? 0);
    const parts = [
      { key: "owner", label: "Owner", value: owner },
      { key: "validators", label: "Validators", value: leg(point.validator_share_of_uid) },
      { key: "miners", label: "Miners", value: leg(point.miner_share_of_uid) },
      { key: "burned", label: "Burned", value: leg(point.burned_share_of_uid) + removed },
      { key: "gamma", label: "Gamma", value: gamma },
    ];
    const sum = parts.reduce((acc, p) => acc + p.value, 0);
    if (sum <= 0) continue;
    const day = point.snapshot_date;
    columns.push({
      key: day,
      label: day,
      axisLabel: day.slice(5),
      total: sum,
      segments: parts,
    });
  }
  return columns;
}

/** Totals per recipient class over the whole series, for the legend. */
export function emissionTotals(columns: readonly EmissionColumn[]): {
  key: string;
  label: string;
  value: number;
  share: number;
}[] {
  const totals = new Map<string, { label: string; value: number }>();
  let grand = 0;
  for (const column of columns) {
    for (const segment of column.segments) {
      const entry = totals.get(segment.key) ?? { label: segment.label, value: 0 };
      entry.value += segment.value;
      totals.set(segment.key, entry);
      grand += segment.value;
    }
  }
  return (
    [...totals.entries()]
      // Gamma is a leg only some subnets pay; a legend row of "Gamma 0 α" on
      // every other subnet says nothing. A zero miner leg stays: miners earning
      // nothing is the finding.
      .filter(([key, entry]) => key !== "gamma" || entry.value > 0)
      .map(([key, entry]) => ({
        key,
        label: entry.label,
        value: entry.value,
        share: grand > 0 ? entry.value / grand : 0,
      }))
      .sort((a, b) => b.value - a.value)
  );
}

/** The validator with the most stake — the hero's delegate target. */
export function topValidator(validators: readonly MetagraphNeuron[]): MetagraphNeuron | null {
  let best: MetagraphNeuron | null = null;
  for (const v of validators) {
    const stake = typeof v.stake_tao === "number" ? v.stake_tao : 0;
    const bestStake = best && typeof best.stake_tao === "number" ? best.stake_tao : -1;
    if (stake > bestStake) best = v;
  }
  return best;
}

/** Per-surface uptime as a percentage, keyed by surface id. */
export function uptimeBySurface(
  surfaces: readonly { surface_id?: string; uptime_ratio?: number | null }[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of surfaces) {
    if (!row.surface_id) continue;
    if (typeof row.uptime_ratio !== "number" || !Number.isFinite(row.uptime_ratio)) continue;
    map.set(row.surface_id, row.uptime_ratio * 100);
  }
  return map;
}

/** Sample-weighted subnet uptime, preferring the API's own aggregate grade. */
export function subnetUptimePct(uptime: Uptime | null | undefined): number | null {
  const aggregate = uptime?.reliability?.uptime_ratio;
  if (typeof aggregate === "number" && Number.isFinite(aggregate)) return aggregate * 100;

  let weighted = 0;
  let samples = 0;
  for (const surface of uptime?.surfaces ?? []) {
    const ratio = surface.uptime_ratio ?? surface.reliability?.uptime_ratio;
    const count = surface.samples ?? surface.reliability?.sample_count;
    if (
      typeof ratio !== "number" ||
      !Number.isFinite(ratio) ||
      typeof count !== "number" ||
      !Number.isFinite(count) ||
      count <= 0
    ) {
      continue;
    }
    weighted += ratio * count;
    samples += count;
  }
  return samples > 0 ? (weighted / samples) * 100 : null;
}

/** Copy that keeps loading, failure, and genuinely unmeasured states distinct. */
export function uptimeSentence(
  uptimePct: number | null,
  state: "pending" | "error" | "ready",
): string {
  if (state === "pending") return "Loading 90d uptime";
  if (state === "error") return "90d uptime unavailable";
  return uptimePct == null ? "Not yet probed" : `${formatDecimal(uptimePct, 1)}% up over 90d`;
}

/**
 * Probed surfaces, most-reliable last so the rail reads as a ranking.
 *
 * A surface with no probe reading keeps its row with a null value -- the rail
 * draws no marker for it, which is the honest rendering of "never measured"
 * and is not the same picture as 0%.
 */
export function surfaceRail(
  surfaces: readonly Surface[],
  uptime: Map<string, number>,
  subnetName?: string,
): { key: string; label: string; value: number | null; tag?: string; href?: string }[] {
  return surfaces
    .filter((s) => s.public_safe !== false && Boolean(s.url))
    .map((s) => ({
      key: s.id ?? s.url ?? s.name ?? "",
      label: withoutSubnetPrefix(s.name ?? s.kind ?? s.url ?? "surface", subnetName),
      value: s.id ? (uptime.get(s.id) ?? null) : null,
      tag: s.kind,
      href: s.url,
    }))
    .filter((row) => row.key !== "")
    .sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
}

/**
 * Drops the subnet's own name from the front of a surface name.
 *
 * Every surface a subnet registers tends to be titled "<Subnet> <thing>", and
 * the rail already says which subnet you are on -- so the prefix costs the
 * characters that carry the distinction. Only stripped when something is left
 * behind: "blockmachine" alone stays "blockmachine".
 */
export function withoutSubnetPrefix(label: string, subnetName?: string): string {
  if (!subnetName) return label;
  const prefix = subnetName.trim().toLowerCase();
  if (prefix.length === 0 || !label.toLowerCase().startsWith(prefix)) return label;
  const rest = label.slice(prefix.length).replace(/^[\s:-]+/, "");
  return rest.length > 0 ? rest : label;
}

/** Peer subnets in the same domain, by emission share, richest first. */
export function domainPeers(
  rows: readonly SubnetEconomics[],
  netuids: readonly number[],
  limit = 10,
): SubnetEconomics[] {
  const wanted = new Set(netuids);
  return rows
    .filter((row) => wanted.has(row.netuid))
    .sort((a, b) => (b.emission_share ?? 0) - (a.emission_share ?? 0))
    .slice(0, limit);
}

/**
 * Peers for a subnet with no domain: the rows immediately either side of it
 * in the emission ranking. A subnet the registry has not classified still has
 * comparable subnets -- the ones it is competing with for emission.
 */
export function emissionNeighbours(
  rows: readonly SubnetEconomics[],
  netuid: number,
  span = 10,
): SubnetEconomics[] {
  const ranked = [...rows].sort((a, b) => (b.emission_share ?? 0) - (a.emission_share ?? 0));
  const index = ranked.findIndex((row) => row.netuid === netuid);
  if (index < 0) return ranked.slice(0, span);
  const half = Math.floor(span / 2);
  const start = Math.max(0, Math.min(index - half, ranked.length - span));
  return ranked.slice(start, start + span);
}

export interface ActivityKind {
  key: string;
  label: string;
  value: number;
  detail: { key: string; label: string; value: string }[];
}

/**
 * Event kinds as rail rows, busiest first.
 *
 * A kind that fired zero times in the window is dropped rather than railed at
 * zero: an empty rail row claims the kind is possible here and idle, which is
 * a stronger statement than "it did not appear".
 */
export function activityKindRail(
  kinds: readonly {
    event_kind?: string;
    category?: string;
    event_count?: number;
    hotkey_count?: number;
    coldkey_count?: number;
  }[],
): ActivityKind[] {
  return kinds
    .filter((kind) => Boolean(kind.event_kind) && (kind.event_count ?? 0) > 0)
    .map((kind) => ({
      key: kind.event_kind!,
      label: kind.event_kind!,
      value: kind.event_count!,
      detail: [
        { key: "category", label: "Category", value: kind.category ?? "other" },
        { key: "hotkeys", label: "Hotkeys", value: String(kind.hotkey_count ?? 0) },
        { key: "coldkeys", label: "Coldkeys", value: String(kind.coldkey_count ?? 0) },
      ],
    }))
    .sort((a, b) => b.value - a.value);
}

/** Category totals and their share of the window, busiest first. */
export function categoryTotals(
  categories: readonly { category?: string; event_count?: number }[],
): { key: string; label: string; value: number; share: number }[] {
  const rows = categories
    .filter((row) => Boolean(row.category) && (row.event_count ?? 0) > 0)
    .map((row) => ({ key: row.category!, label: row.category!, value: row.event_count! }));
  const grand = rows.reduce((acc, row) => acc + row.value, 0);
  return rows
    .map((row) => ({ ...row, share: grand > 0 ? row.value / grand : 0 }))
    .sort((a, b) => b.value - a.value);
}

/** History points → the value series a momentum delta is computed from. */
export function seriesOf(
  points: readonly SubnetHistoryPoint[],
  pick: (point: SubnetHistoryPoint) => number | null | undefined,
): (number | null | undefined)[] {
  return points.map(pick);
}

/**
 * The split the chain DECLARES (MET-7365), one row a recipient, largest
 * first. Burn and recycle are one row because both take alpha out of the
 * subnet's circulation; a slot the subnet does not use is left out rather
 * than drawn as a zero, and each gamma share names the subnet it converts
 * into.
 */
export function declaredSplitRows(
  split: DeclaredEmissionSplit | null,
): { key: string; label: string; share: number }[] {
  if (!split) return [];
  const rows = [
    { key: "owner", label: "Owner", share: split.owner },
    { key: "validator", label: "Validators", share: split.validator },
    { key: "miner", label: "Miners", share: split.miner },
    { key: "burn", label: "Burn + recycle", share: split.burn + split.recycle },
    ...split.gamma_shares.map((gamma) => ({
      key: `gamma-${gamma.target_netuid}`,
      label: `Gamma, SN${gamma.target_netuid}`,
      share: gamma.share,
    })),
  ];
  return rows.filter((row) => row.share > 0).sort((a, b) => b.share - a.share);
}

const HASH_LABELS: Record<string, string> = {
  blake2_256: "BLAKE2-256 hash",
  sha256: "SHA-256 hash",
  keccak256: "Keccak-256 hash",
  sha3_256: "SHA3-256 hash",
};

/**
 * What one commitment says, in a line (MET-7365): its printable fields' text,
 * joined, and otherwise what each field is -- a content hash, a timelock and
 * the drand round it opens at, the bonds-reset flag. A hotkey holding only
 * revealed payloads reads as its newest reveal. Bounded, because a field may
 * be half a kilobyte and the table is a lookup, not a reader.
 */
export function commitmentSummary(
  fields: readonly CommitmentField[],
  reveals: readonly CommitmentReveal[],
  max = 120,
): string {
  const parts = fields
    .map((field) => {
      if (field.text) return field.text;
      if (field.kind in HASH_LABELS) return HASH_LABELS[field.kind]!;
      if (field.kind === "timelock")
        return field.reveal_round === null
          ? "timelocked"
          : `timelocked until round ${field.reveal_round}`;
      if (field.kind === "timelock_failed") return "timelock that failed to reveal";
      if (field.kind === "reset_bonds") return "bonds reset";
      if (field.kind === "none") return "";
      return `${field.kind} bytes`;
    })
    .filter((part) => part !== "");
  const newest = reveals.reduce<CommitmentReveal | null>(
    (best, reveal) => (best === null || reveal.block > best.block ? reveal : best),
    null,
  );
  const line =
    parts.length > 0
      ? parts.join(" · ")
      : newest
        ? `revealed: ${newest.text ?? "binary payload"}`
        : "empty";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The mechanism shares worth drawing (MET-7365), one row per mechanism. Empty
 * for a subnet that runs only the mechanism every subnet has -- its share is
 * the whole emission, and the note says so -- and before a capture is observed.
 */
export function mechanismShareRows(
  registry: SubnetMechanisms | null | undefined,
): { key: string; label: string; share: number | null }[] {
  if (!registry || registry.mechanism_count === null || registry.mechanisms.length < 2) return [];
  return registry.mechanisms.map((mechanism) => ({
    key: `mechanism-${mechanism.mechid}`,
    label: `Mechanism ${mechanism.mechid}`,
    share: mechanism.emission_split,
  }));
}

/** What the mechanism registry says, in a line (MET-7365). */
export function mechanismsNote(registry: SubnetMechanisms | null | undefined): string {
  const count = registry?.mechanism_count ?? null;
  if (count === null) return "No capture observed yet · chain-direct";
  if (count === 1)
    return "One mechanism, which carries all of this subnet's emission · chain-direct";
  return `${formatNumber(count)} mechanisms · chain-direct`;
}

/**
 * What the service registry says about a subnet, in a line (MET-7365). A null
 * count is the decline -- no whole read observed -- and stays apart from a
 * read that found the subnet binds nothing.
 */
export function servicesNote(registry: SubnetServices | null | undefined): string {
  const count = registry?.service_count ?? null;
  if (count === null) return "No capture observed yet · chain-direct";
  if (count === 0) return "No service bound at the last whole read · chain-direct";
  return `${formatNumber(count)} ${count === 1 ? "service" : "services"} bound · chain-direct`;
}

/**
 * The gamma price series as a line, oldest first (the history serves newest
 * first). A capture whose price or stamp does not read is left out rather
 * than drawn at zero: a missing reading is not a price of nothing.
 */
export function gammaPricePoints(
  points: readonly Pick<SubnetGammaState, "price" | "captured_at">[],
): { t: number; v: number }[] {
  const line: { t: number; v: number }[] = [];
  for (const point of points) {
    const t = point.captured_at ? Date.parse(point.captured_at) : Number.NaN;
    const v = u64f64ToNumber(point.price);
    if (Number.isFinite(t) && v !== null) line.push({ t, v });
  }
  return line.sort((a, b) => a.t - b.t);
}

/**
 * What a subnet's gamma state says beside its numbers, in a line. The price's
 * raw U64F64 bits are stated, because they are the field's contract and the
 * TAO-per-alpha reading is derived from them. A flag the capture did not carry
 * is "not captured", never "off".
 */
export function gammaNote(
  gamma: SubnetGammaState | null | undefined,
  captures: number | null,
  historyFailed = false,
): string {
  if (!gamma) return "No gamma capture observed yet · chain-direct";
  const parts = [
    gamma.enabled === null ? "Gamma switch not captured" : gamma.enabled ? "Gamma on" : "Gamma off",
    gamma.whitelisted === null
      ? "emission whitelist not captured"
      : gamma.whitelisted
        ? "whitelisted for gamma emission"
        : "not whitelisted for gamma emission",
    gamma.price === null ? "price not captured" : `raw price ${gamma.price} (U64F64 bits)`,
  ];
  if (historyFailed) parts.push("price history unavailable");
  else if (captures !== null)
    parts.push(`${formatNumber(captures)} ${captures === 1 ? "capture" : "captures"}`);
  return `${parts.join(" · ")} · chain-direct`;
}

/** `Swap.FeeRate` is in parts of 65,535: 33 is about 0.05% of a swap. */
export function swapFeeShare(feeRate: number | null): number | null {
  return feeRate === null ? null : feeRate / 65_535;
}

/** One of a subnet's own outbound links, as the hero names it. */
export interface SubnetHeroLink {
  label: string;
  href: string;
}

/**
 * The subnet's own places, in the order a reader looks for them. A profile
 * often publishes one address as both its website and its homepage, or its
 * repository as its docs: each address is offered once, under its first name.
 */
export function subnetHeroLinks(profile: {
  website?: string;
  homepage?: string;
  docs?: string;
  repo?: string;
  dashboard?: string;
}): SubnetHeroLink[] {
  const candidates: [string, string | undefined][] = [
    ["Website", safeExternalUrl(profile.website) ? profile.website : profile.homepage],
    ["Docs", profile.docs],
    ["Repository", profile.repo],
    ["Dashboard", profile.dashboard],
  ];
  const seen = new Set<string>();
  const links: SubnetHeroLink[] = [];
  for (const [label, href] of candidates) {
    const address = href?.trim();
    const url = safeExternalUrl(address);
    if (!address || !url || seen.has(url)) continue;
    seen.add(url);
    links.push({ label, href: address });
  }
  return links;
}

/**
 * The chain's measured staker yield as a share of one: it is published in
 * basis points a year. A subnet the chain has not sampled yet has none, which
 * is not a yield of zero.
 */
export function stakerYieldShare(bps: number | null | undefined): number | null {
  return typeof bps === "number" && Number.isFinite(bps) ? bps / 10_000 : null;
}

/**
 * What the pool evidence holds, in a line. Each capture declines on its own,
 * so a subnet with alpha accounting and no balancer reading says exactly that
 * rather than showing an empty pool.
 */
export function poolNote(
  swap: SubnetSwapState | null | undefined,
  assets: SubnetAlphaAssetsState | null | undefined,
): string {
  if (!swap && !assets) return "No pool or alpha accounting capture observed yet · chain-direct";
  const pool = swap ? "Pool reservoirs at their last capture" : "Pool reservoirs not captured yet";
  const accounting = assets
    ? "alpha accounting at its last capture"
    : "alpha accounting not captured yet";
  return `${pool} · ${accounting} · chain-direct`;
}

/** An unsigned amount of up to 128 bits in atomic units (10^9 to one whole),
 * as whole units. */
function wholeUnits(text: string | null | undefined): number | null {
  const parsed = parseUnsignedDecimal(text, 128);
  if (parsed === null) return null;
  return Number(parsed / UNITS_PER_WHOLE) + Number(parsed % UNITS_PER_WHOLE) / 1e9;
}

/** A signed integer or exact decimal in rao, as signed TAO. */
export function signedTao(text: string | null | undefined): string {
  if (text == null || !/^-?[0-9]+(\.[0-9]+)?$/.test(text)) return "—";
  return formatSignedAmount(Number(text) / 1e9, "τ");
}

/** What the subnet's pool emits and takes in per block, and where its flow
 * stands, from its newest sample, as two strips of four. Empty before a sample
 * is held. */
/**
 * The pool's two reserves from its newest sample: `tao_in` (`SubnetTAO`) and
 * `alpha_in` (`SubnetAlphaIn`), whose ratio is the alpha price. A sample that
 * has not arrived, or a field it lacks, reads as a dash, never a zero.
 */
export function poolReserveCells(
  sample: SubnetPoolSample | null | undefined,
): [FactCellData, FactCellData] {
  return [
    { label: "TAO in pool", value: formatAtomicAmount(sample?.values.tao_in, "τ") },
    { label: "Alpha in pool", value: formatAtomicAmount(sample?.values.alpha_in, "α") },
  ];
}

export function poolFlowFacts(sample: SubnetPoolSample | null | undefined): FactCells[] {
  if (!sample) return [];
  const v = sample.values;
  const amount = (field: string, unit: string) => formatAmount(wholeUnits(v[field]), unit);
  return [
    [
      { label: "TAO in / block", value: amount("tao_in_emission", "τ") },
      { label: "Alpha in / block", value: amount("alpha_in_emission", "α") },
      { label: "Alpha out / block", value: amount("alpha_out_emission", "α") },
      { label: "Volume", value: amount("volume", "τ") },
    ],
    [
      { label: "Net TAO flow", value: signedTao(v.tao_flow) },
      { label: "TAO flow EMA", value: signedTao(v.ema_tao_flow) },
      { label: "Pending to validators", value: amount("pending_validator_emission", "α") },
      { label: "Owner cut accrued", value: amount("owner_cut_accrued", "α") },
    ],
  ];
}

/** One TAO, and one alpha, in the runtime's raw units: the size every quote
 * on the subnet page is asked for. */
export const ONE_WHOLE_RAW = "1000000000";

/** What staking one TAO into the pool and unstaking one alpha out of it would
 * fetch at the finalized head, as the runtime simulates them: the amount out,
 * the fee, and the slippage against spot as a share of the amount out. Empty
 * until either quote answers. */
export function swapQuoteFacts(
  stake: SwapQuote | null | undefined,
  unstake: SwapQuote | null | undefined,
): FactCells | null {
  const buy = stake?.quote ?? null;
  const sell = unstake?.quote ?? null;
  if (!buy && !sell) return null;
  const share = (slip: string | undefined, out: string | undefined) => {
    const s = wholeUnits(slip);
    const o = wholeUnits(out);
    return s === null || o === null || o + s === 0 ? null : s / (o + s);
  };
  return [
    { label: "1τ stakes to", value: formatAmount(wholeUnits(buy?.alpha_amount), "α") },
    {
      label: "Stake slippage",
      value: formatPct(share(buy?.alpha_slippage, buy?.alpha_amount), 2),
    },
    { label: "1α unstakes to", value: formatAmount(wholeUnits(sell?.tao_amount), "τ") },
    {
      label: "Swap fee on 1τ",
      value: formatAmount(wholeUnits(buy?.tao_fee), "τ"),
    },
  ];
}

/** Where the quotes were read, in a line. */
export function swapQuoteNote(quote: SwapQuote | null | undefined): string {
  return quote?.block_number != null
    ? `Quoted by the runtime at block ${formatNumber(quote.block_number)}`
    : "No quote from the runtime";
}

/** What the flow sample says, in a line. */
export function poolFlowNote(sample: SubnetPoolSample | null | undefined): string {
  if (!sample) return "No pool sample held yet · chain-direct";
  return `Sampled at block ${formatNumber(sample.block_number)} · chain-direct`;
}

/** What the weight-delegate capture says, in a line. */
export function weightSimilarityNote(data: SubnetWeightSimilarity | null | undefined): string {
  if (!data || data.validator_count === null)
    return "No weight capture observed yet · state.weights";
  const count = data.validator_count;
  const validators = `${formatNumber(count)} ${count === 1 ? "validator" : "validators"}`;
  if (data.pair_count === null || data.pair_count === 0 || data.mean_cosine === null)
    return `${validators} compared · state.weights`;
  return `${validators} · median cosine ${formatDecimal(data.median_cosine, 3)} · ${formatNumber(
    data.near_identical_pairs,
  )} of ${formatNumber(data.pair_count)} pairs at or above ${formatDecimal(
    data.near_identical_threshold,
    2,
  )} · state.weights`;
}

export function weightDelegatesNote(data: SubnetWeightDelegates | null | undefined): string {
  if (!data || data.observed_block === null)
    return "No weight-delegate capture observed yet · chain-direct";
  const count = data.delegate_count ?? data.delegates.length;
  return `${formatNumber(count)} ${count === 1 ? "delegation" : "delegations"} · block ${formatNumber(
    data.observed_block,
  )} · chain-direct`;
}

/** What the subnet's basket evidence says, keeping "no fund holds it" apart
 * from "no holdings capture yet", and the target list apart from holdings. */
export function basketsNote(baskets: SubnetBaskets | null | undefined): string {
  const held = baskets?.held_count ?? null;
  const targeted = baskets?.target_count ?? null;
  if (held === null && targeted === null) return "No basket capture observed yet · chain-direct";
  const holding =
    held === null
      ? "No holdings capture yet"
      : held === 0
        ? "No fund holds this subnet"
        : `${formatNumber(held)} ${held === 1 ? "fund holds" : "funds hold"} this subnet`;
  const at = held !== null && baskets?.holdings_block ? ` at block ${baskets.holdings_block}` : "";
  const targets =
    targeted === null || targeted === 0
      ? "none targets it"
      : `${formatNumber(targeted)} ${targeted === 1 ? "targets" : "target"} it`;
  return `${holding}${at} · ${targets} · chain-direct`;
}

/** A section's empty line (#12026): nothing while its read is still loading,
 * since the page renders before hydration with no visual and an empty line
 * there reads as a measured absence; afterwards the reason in words. */
export function sectionEmpty(loading: boolean, reason: string): string | false {
  return loading ? false : reason;
}

/** Why the Value flow section has no columns: root has no alpha emission to
 * split, and any other subnet recorded none in the window. */
export function emissionSplitEmptyReason(netuid: number): string {
  return netuid === 0
    ? "Root has no alpha emission to split."
    : "No emission recorded in this window.";
}
