// What changed across a set of subnets since a moment: one list for REST,
// GraphQL, MCP, the explorer and the alerts, so none can disagree.
//
// FIVE SOURCES, EACH SAYING HOW FAR IT WAS READ. Registrations, owners, names
// and repositories come from the subnet timelines, which hold every change with
// its block. Large movements come from stake events, takes from the observed
// take history, net flow from hourly trade totals, and liquidity and emission
// from two stored daily readings.
//
// A REUSED NETUID IS ANOTHER SUBNET. A registration installs a new owner,
// token and identity at once: that is one `reregistered`, never an owner
// change, a rebrand and an edit. A measured value is compared only while both
// readings belong to one registration.
//
// STAKE MOVED WITHIN A SUBNET IS NOT A FLOW (src/alpha-volume.ts). Between two
// hotkeys of one coldkey it is nothing at all; between two coldkeys it is one
// movement, from the first to the second.
import type { z } from "zod";
import {
  WATCH_CHANGE_KINDS,
  WATCH_CHANGE_SOURCES,
  type WatchChangeSchema,
  type WatchlistChangesArtifactSchema,
  type WatchSourceSchema,
} from "../schemas-src/routes/watchlist-changes.ts";
import { SITE_ORIGIN } from "./contracts.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import { createSharedReads, type SharedReads } from "./shared-reads.ts";
import { selectedSubnetStateStore } from "./subnet-state-store.ts";
import type { SubnetTimelineRead } from "./subnet-state-store.ts";
import { timelineEntries, type TimelineEntry } from "./subnet-timeline.ts";
import {
  DEFAULT_MIN_CHANGE_PCT,
  DEFAULT_MIN_FLOW_TAO,
  DEFAULT_MIN_MOVE_TAO,
  WATCH_CHANGE_LIMIT,
  WATCH_CHANGE_MAX,
  WATCH_NETUIDS_MAX,
  WATCH_RANGE_DAYS_MAX,
} from "./watch-change-limits.ts";
import {
  selectedWatchChangeStore,
  type WatchChangeStore,
  type WatchMove,
  type WatchPoolDay,
  type WatchRange,
} from "./watch-change-store.ts";

export type WatchChange = z.infer<typeof WatchChangeSchema>;
export type WatchKind = WatchChange["kind"];
type WatchSource = z.infer<typeof WatchSourceSchema>;
type Artifact = z.infer<typeof WatchlistChangesArtifactSchema>;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** The most stake movements one read returns. */
export const WATCH_MOVE_CAP = 1_000;
/** The most take changes one read returns, one for each subnet it is on. */
export const WATCH_TAKE_CAP = 1_000;
/** How far behind the range's end a source may stop and still be whole. */
export const WATCH_LAG_MS = 2 * HOUR_MS;

/** Changes measured between two readings, not events at a block. */
export const WATCH_MEASURED_KINDS: ReadonlySet<WatchKind> = new Set([
  "net_flow",
  "liquidity_changed",
  "emission_changed",
]);

export interface WatchThresholds {
  min_flow_tao: number;
  min_move_tao: number;
  min_change_pct: number;
}

export interface WatchFilter extends WatchThresholds {
  netuids: readonly number[];
  kinds: readonly WatchKind[] | null;
  sinceMs: number;
  untilMs: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const blockUrl = (block: number) => `${SITE_ORIGIN}/blocks/${block}`;
const eventUrl = (block: number, event: number) =>
  `${SITE_ORIGIN}/events/${block}/${event}`;

const BLANK = {
  first_observed_block: null,
  from_block: null,
  from_at: null,
  account: null,
  counterparty: null,
  amount_tao: null,
  change_pct: null,
  changes: [],
} satisfies Partial<WatchChange>;

/** The registration a netuid held at a block, or null for none known. */
function tenureOf(read: SubnetTimelineRead | undefined, block: number) {
  return (
    read?.subnets.findLast((row) => row.registered_at_block <= block)
      ?.registered_at_block ?? null
  );
}

/** One netuid's timeline as watch changes, oldest first. */
export function registryChanges(
  netuid: number,
  read: SubnetTimelineRead,
): WatchChange[] {
  const out: WatchChange[] = [];
  let registrations = 0;
  let owner: string | null = null;
  // Whether this registration's own identity has been set yet.
  let identified = false;
  let ended = false;
  const add = (
    entry: TimelineEntry,
    kind: WatchKind,
    changes: WatchChange["changes"],
  ) => {
    const seen = entry.first_observed_block ?? entry.block_number;
    out.push({
      ...BLANK,
      id: `${netuid}-${kind}-${seen}-${entry.registered_at_block ?? 0}`,
      netuid,
      registered_at_block: entry.registered_at_block,
      kind,
      block: entry.block_number,
      at: entry.observed_at,
      evidence: entry.block_exact ? "exact" : "first_observed",
      first_observed_block:
        entry.first_observed_block ??
        (entry.block_exact ? null : entry.block_number),
      changes,
      source_url:
        entry.event_index === undefined
          ? blockUrl(entry.block_number)
          : eventUrl(entry.block_number, entry.event_index),
    });
  };
  for (const entry of timelineEntries(read)) {
    switch (entry.kind) {
      case "registered":
        add(entry, registrations > 0 ? "reregistered" : "registered", [
          {
            field: "owner_coldkey",
            before: owner,
            after: entry.owner_coldkey,
          },
          { field: "token_symbol", before: null, after: entry.token_symbol },
        ]);
        registrations++;
        owner = entry.owner_coldkey;
        identified = false;
        ended = false;
        break;
      case "deregistered":
        ended = true;
        add(entry, "deregistered", [
          {
            field: "registered_at_block",
            before: String(entry.registered_at_block),
            after: null,
          },
        ]);
        break;
      case "owner_changed":
        owner = entry.owner_coldkey;
        if (entry.cause !== "registration")
          add(
            entry,
            "owner_changed",
            [
              {
                field: "owner_coldkey",
                before: entry.previous_owner_coldkey,
                after: entry.owner_coldkey,
              },
              {
                field: "owner_hotkey",
                before: entry.previous_owner_hotkey,
                after: entry.owner_hotkey,
              },
            ].filter((change) => change.before !== change.after),
          );
        break;
      case "token_changed":
        if (entry.cause !== "registration")
          add(entry, "rebranded", [
            {
              field: "token_symbol",
              before: entry.previous_token_symbol,
              after: entry.token_symbol,
            },
          ]);
        break;
      default: {
        // An identity that went with its subnet is not an edit, and the
        // first one of a reused netuid replaces another subnet's.
        if (ended) break;
        const inherited = registrations > 1 && !identified;
        identified ||= entry.changes.some((change) => change.to !== null);
        const groups = new Map<WatchKind, WatchChange["changes"]>();
        for (const { field, from, to } of entry.changes) {
          const before = inherited ? null : from;
          if (before === to) continue;
          const kind =
            field === "subnet_name" && before !== null
              ? "rebranded"
              : field === "github_repo" && !inherited
                ? "repository_changed"
                : "identity_changed";
          const group = groups.get(kind) ?? [];
          group.push({ field, before, after: to });
          groups.set(kind, group);
        }
        for (const [kind, changes] of groups) add(entry, kind, changes);
      }
    }
  }
  return out;
}

/** Large movements, newest first in and any order out. */
export function movementChanges(
  rows: readonly WatchMove[],
  tenure: (netuid: number, block: number) => number | null,
): WatchChange[] {
  const ordered = [...rows].sort(
    (a, b) => a.block - b.block || a.event - b.event,
  );
  const out: WatchChange[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const row = ordered[i]!;
    const next = ordered[i + 1];
    const paired =
      row.kind === "StakeRemoved" &&
      next?.kind === "StakeAdded" &&
      next.block === row.block &&
      next.event === row.event + 1 &&
      next.extrinsic === row.extrinsic &&
      next.netuid === row.netuid &&
      next.tao === row.tao &&
      next.alpha === row.alpha;
    if (paired) i++;
    if (paired && next.coldkey === row.coldkey) continue;
    out.push({
      ...BLANK,
      id: `${row.netuid}-holder_moved-${row.block}-${row.event}`,
      netuid: row.netuid,
      registered_at_block: tenure(row.netuid, row.block),
      kind: "holder_moved",
      block: row.block,
      at: iso(row.ms),
      evidence: "exact",
      account: row.coldkey,
      counterparty: paired ? next.coldkey : null,
      amount_tao: row.kind === "StakeAdded" || paired ? row.tao : -row.tao,
      source_url: eventUrl(row.block, row.event),
    });
  }
  return out;
}

/** The two readings of one subnet as liquidity and emission changes. */
function poolChanges(
  from: WatchPoolDay,
  to: WatchPoolDay,
  registered: number | null,
): WatchChange[] {
  const measured = (
    kind: WatchKind,
    field: string,
    before: number | null,
    after: number | null,
  ): WatchChange[] =>
    before === null || after === null || before === after
      ? []
      : [
          {
            ...BLANK,
            id: `${to.netuid}-${kind}-${from.block}-${to.block}`,
            netuid: to.netuid,
            registered_at_block: registered,
            kind,
            block: to.block,
            at: iso(to.ms),
            evidence: "measured",
            from_block: from.block,
            from_at: iso(from.ms),
            change_pct:
              before === 0
                ? null
                : Math.round(((after - before) / before) * 1e6) / 1e4,
            changes: [{ field, before: String(before), after: String(after) }],
            source_url: blockUrl(to.block),
          },
        ];
  return [
    ...measured(
      "liquidity_changed",
      "liquidity_tao",
      from.liquidity_tao,
      to.liquidity_tao,
    ),
    ...measured(
      "emission_changed",
      "emission_tao_per_block",
      from.emission_tao,
      to.emission_tao,
    ),
  ];
}

export interface WatchRead {
  entries: WatchChange[];
  sources: WatchSource[];
  /** The kinds with more changes than one read returns, each with the instant
   * up to which some were left out. */
  cut: { kind: WatchKind; at: number }[];
}

/** The newest rows within a cap, of a read that asked for one more. The block
 * the cap falls in is left out whole, so one movement's two events are never
 * parted. */
function newestRows<T extends { block: number; ms: number | null }>(
  rows: readonly T[],
  cap: number,
  untilMs: number,
): { rows: readonly T[]; cut: number | null } {
  const next = rows[cap];
  return next
    ? {
        rows: rows.filter((row) => row.block > next.block),
        cut: next.ms ?? untilMs,
      }
    : { rows, cut: null };
}

/** Every subnet's registry history, or null when it cannot be read. */
export const readTimelines = async (env: unknown) =>
  (await selectedSubnetStateStore(env)
    ?.timelines?.()
    .catch(() => null)) ?? null;

const UNAVAILABLE = {
  status: "unavailable",
  through: null,
  note: null,
} as const;

function sourceOf(
  source: WatchSource["source"],
  through: number,
  untilMs: number,
  note: string | null,
  lagMs = WATCH_LAG_MS,
): WatchSource {
  const behind =
    through < untilMs - lagMs ? `Read through ${iso(through)}.` : null;
  const notes = [behind, note].filter((text) => text !== null);
  return {
    source,
    status: notes.length ? "partial" : "measured",
    through: iso(Math.min(through, untilMs)),
    note: notes.join(" ") || null,
  };
}

/** Every change of the range at the lowest thresholds the caller needs. A
 * source that fails is unavailable, and never takes the others down. A caller
 * with several ranges reads the registry once for all of them. */
export async function readWatchChanges(
  env: unknown,
  range: WatchRange,
  registry: ReturnType<typeof readTimelines> = readTimelines(env),
): Promise<WatchRead> {
  const { netuids, sinceMs, untilMs } = range;
  const store = selectedWatchChangeStore(env);
  const ask = async <T>(
    part: NonNullable<WatchRange["only"]>,
    read: (from: WatchChangeStore) => Promise<T>,
  ): Promise<T | null> => {
    if (!store || (range.only && range.only !== part)) return null;
    try {
      return await read(store);
    } catch (error) {
      console.error("watchlist source read failed:", error);
      return null;
    }
  };
  const [timelines, moves, takes, flows, pools] = await Promise.all([
    registry,
    ask("events", (from) => from.moves(range, WATCH_MOVE_CAP + 1)),
    ask("events", (from) => from.takes(range, WATCH_TAKE_CAP + 1)),
    ask("measured", (from) => from.flows(range)),
    ask("measured", (from) => from.pools(range)),
  ]);
  const entries: WatchChange[] = [];
  const sources: WatchSource[] = [];
  const cut: WatchRead["cut"] = [];
  const tenure = (netuid: number, block: number) =>
    tenureOf(timelines?.reads.get(netuid), block);
  /** Whether both readings are known to belong to one registration. */
  const comparable = (netuid: number, from: number, to: number) => {
    const held = tenure(netuid, from);
    return held !== null && held === tenure(netuid, to);
  };

  if (timelines) {
    const unknown = netuids.filter((netuid) => !timelines.reads.has(netuid));
    for (const netuid of netuids) {
      const read = timelines.reads.get(netuid);
      if (read)
        // An undated change cannot be placed in a range of time.
        entries.push(
          ...registryChanges(netuid, read).filter((entry) => entry.at !== null),
        );
    }
    sources.push(
      sourceOf(
        "registry",
        timelines.observed_ms,
        untilMs,
        unknown.length ? `No record of ${unknown.join(", ")}.` : null,
      ),
    );
  } else sources.push({ source: "registry", ...UNAVAILABLE });

  if (moves) {
    const kept = newestRows(moves.rows, WATCH_MOVE_CAP, untilMs);
    entries.push(...movementChanges(kept.rows, tenure));
    if (kept.cut !== null) cut.push({ kind: "holder_moved", at: kept.cut });
    sources.push(
      sourceOf(
        "stake_events",
        moves.through,
        untilMs,
        kept.cut !== null
          ? `Only the newest movements, after ${iso(kept.cut)}.`
          : moves.from > sinceMs
            ? `Read from ${iso(moves.from)}.`
            : null,
      ),
    );
  } else sources.push({ source: "stake_events", ...UNAVAILABLE });

  if (takes) {
    const kept = newestRows(takes.rows, WATCH_TAKE_CAP, untilMs);
    if (kept.cut !== null) cut.push({ kind: "take_changed", at: kept.cut });
    for (const row of kept.rows)
      entries.push({
        ...BLANK,
        id: `${row.netuid}-take_changed-${row.block}-${row.hotkey}`,
        netuid: row.netuid,
        registered_at_block: tenure(row.netuid, row.block),
        kind: "take_changed",
        block: row.block,
        at: row.ms === null ? null : iso(row.ms),
        evidence: "first_observed",
        first_observed_block: row.block,
        account: row.hotkey,
        changes: [
          {
            field: "take",
            before: row.before.toFixed(4),
            after: row.after.toFixed(4),
          },
        ],
        source_url: `${SITE_ORIGIN}/validators/${row.hotkey}`,
      });
    sources.push(
      sourceOf(
        "validator_takes",
        takes.through,
        untilMs,
        kept.cut === null
          ? null
          : `Only the newest take changes, after ${iso(kept.cut)}.`,
      ),
    );
  } else sources.push({ source: "validator_takes", ...UNAVAILABLE });

  const RESET =
    "Subnets without one known registration across the range are left out.";
  if (flows) {
    const kept = flows.rows.filter((row) =>
      comparable(row.netuid, row.from_block, row.to_block),
    );
    for (const row of kept)
      entries.push({
        ...BLANK,
        id: `${row.netuid}-net_flow-${row.from_block}-${row.to_block}`,
        netuid: row.netuid,
        registered_at_block: tenure(row.netuid, row.to_block),
        kind: "net_flow",
        block: row.to_block,
        at: iso(Math.min(flows.through, untilMs)),
        evidence: "measured",
        from_block: row.from_block,
        from_at: iso(Math.max(flows.from, sinceMs)),
        amount_tao: row.net_tao,
        source_url: `${SITE_ORIGIN}/subnets/${row.netuid}`,
      });
    sources.push(
      sourceOf(
        "stake_flows",
        flows.through,
        untilMs,
        flows.from > sinceMs
          ? `Read from ${iso(flows.from)}.`
          : kept.length < flows.rows.length
            ? RESET
            : null,
      ),
    );
  } else sources.push({ source: "stake_flows", ...UNAVAILABLE });

  if (pools?.length) {
    let compared = 0;
    for (const netuid of netuids) {
      const [from, to] = (["from", "to"] as const).map((side) =>
        pools.find((row) => row.netuid === netuid && row.side === side),
      );
      if (!from || !to || !comparable(netuid, from.block, to.block)) continue;
      compared++;
      entries.push(...poolChanges(from, to, tenure(netuid, to.block)));
    }
    sources.push(
      sourceOf(
        "daily_pools",
        Math.max(...pools.map((row) => row.ms)),
        untilMs,
        compared < netuids.length
          ? `${netuids.length - compared} subnets lack two readings of one registration.`
          : null,
        // The newest stored day at a past instant can be that much older.
        DAY_MS,
      ),
    );
  } else sources.push({ source: "daily_pools", ...UNAVAILABLE });
  return { entries, sources, cut };
}

/** How long one read serves every request for the same subnets and range. */
export const WATCH_SHARED_MS = 60_000;
/** Watchlists read at once in this process, and how many more may wait. */
export const WATCH_RUNNING = 2;
export const WATCH_WAITING = 8;

/** Keyed by the bound store: the process's one, and each test's own. */
let shared = new WeakMap<object, SharedReads<WatchRead>>();
registerModuleStateReset("src/watch-changes.ts", () => {
  shared = new WeakMap();
});

/** readWatchChanges for a request: shared, and refused past the queue. */
async function requestWatchChanges(
  env: unknown,
  range: WatchRange,
): Promise<WatchRead> {
  const store = selectedWatchChangeStore(env);
  if (!store) return readWatchChanges(env, range);
  let reads = shared.get(store);
  if (!reads) {
    reads = createSharedReads<WatchRead>({
      ttlMs: WATCH_SHARED_MS,
      entries: 64,
      running: WATCH_RUNNING,
      waiting: WATCH_WAITING,
      keep: (read) =>
        read.sources.every((source) => source.status !== "unavailable"),
    });
    shared.set(store, reads);
  }
  return (
    (await reads.read(JSON.stringify(range), () =>
      readWatchChanges(env, range),
    )) ?? {
      entries: [],
      sources: WATCH_CHANGE_SOURCES.map((source) => ({
        source,
        ...UNAVAILABLE,
        note: "Too many watchlists are being read. Try again shortly.",
      })),
      cut: [],
    }
  );
}

/** The entries one watcher asked for, newest first. */
export function selectWatchChanges(
  entries: readonly WatchChange[],
  filter: WatchFilter,
): WatchChange[] {
  const netuids = new Set(filter.netuids);
  const kinds = filter.kinds && new Set(filter.kinds);
  const large = (entry: WatchChange) => {
    switch (entry.kind) {
      case "holder_moved":
        return Math.abs(entry.amount_tao!) >= filter.min_move_tao;
      case "net_flow":
        return Math.abs(entry.amount_tao!) >= filter.min_flow_tao;
      case "liquidity_changed":
      case "emission_changed":
        // From 0 there is no percentage, and any amount is a change.
        return (
          entry.change_pct === null ||
          Math.abs(entry.change_pct) >= filter.min_change_pct
        );
      default:
        return true;
    }
  };
  return entries
    .filter(
      (entry) =>
        netuids.has(entry.netuid) &&
        (!kinds || kinds.has(entry.kind)) &&
        // A take's block can lack a time; its block is inside the range.
        (entry.at === null ||
          (Date.parse(entry.at) >= filter.sinceMs &&
            Date.parse(entry.at) <= filter.untilMs)) &&
        large(entry),
    )
    .sort(
      (a, b) =>
        b.block - a.block ||
        a.netuid - b.netuid ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}

/** A comma list of ids, each once, or null for one a read cannot hold. */
export function watchNetuids(text: string): number[] | null {
  const ids = [...new Set(text.split(",").map(Number))];
  return ids.length <= WATCH_NETUIDS_MAX &&
    ids.every((id) => Number.isInteger(id) && id >= 0 && id <= 65535)
    ? ids
    : null;
}

/** The 1, 2 or 5 times a power of ten at or below a size. */
function moveFloor(tao: number): number {
  const power = 10 ** Math.floor(Math.log10(tao));
  return power * [5, 2, 1].find((lead) => lead * power <= tao)!;
}

export interface WatchQuery {
  netuids: string;
  kinds?: string | null;
  since?: string | null;
  until?: string | null;
  min_flow_tao?: number | null;
  min_move_tao?: number | null;
  min_change_pct?: number | null;
  cursor?: string | null;
  limit?: number | null;
}

type Position = [block: number, netuid: number, ordinal: number];
const after = (a: Position, b: Position) =>
  a[0] < b[0] ||
  (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));

export async function watchlistChanges(
  env: unknown,
  query: WatchQuery,
  nowMs: number = Date.now(),
): Promise<
  | { data: Artifact; error?: undefined }
  | { data?: undefined; error: { parameter: string; message: string } }
> {
  const refuse = (parameter: string, message: string) => ({
    error: { parameter, message },
  });
  const netuids = watchNetuids(query.netuids);
  if (!netuids)
    return refuse("netuids", `Name 1 to ${WATCH_NETUIDS_MAX} subnet ids.`);
  const kinds = query.kinds
    ? ([...new Set(query.kinds.split(","))] as WatchKind[])
    : null;
  if (kinds?.some((kind) => !WATCH_CHANGE_KINDS.includes(kind)))
    return refuse("kinds", `Kinds are ${WATCH_CHANGE_KINDS.join(", ")}.`);
  // Whole minutes and few distinct floors, so a request changed by a second or
  // a fraction of a TAO shares a read instead of making one.
  const minute = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
  const untilMs = minute(
    query.until == null ? nowMs : Math.min(Date.parse(query.until), nowMs),
  );
  const sinceMs =
    query.since == null ? untilMs - DAY_MS : minute(Date.parse(query.since));
  if (sinceMs >= untilMs) return refuse("since", "since must precede until.");
  if (untilMs - sinceMs > WATCH_RANGE_DAYS_MAX * DAY_MS)
    return refuse(
      "since",
      `A range spans ${WATCH_RANGE_DAYS_MAX} days at most.`,
    );
  const cursor = query.cursor == null ? null : decodeCursor(query.cursor, 3);
  if (query.cursor != null && !cursor)
    return refuse("cursor", "Pass next_cursor verbatim.");
  const thresholds: WatchThresholds = {
    min_flow_tao: query.min_flow_tao ?? DEFAULT_MIN_FLOW_TAO,
    min_move_tao: query.min_move_tao ?? DEFAULT_MIN_MOVE_TAO,
    min_change_pct: query.min_change_pct ?? DEFAULT_MIN_CHANGE_PCT,
  };
  const limit = Math.min(query.limit ?? WATCH_CHANGE_LIMIT, WATCH_CHANGE_MAX);

  const read = await requestWatchChanges(env, {
    netuids: [...netuids].sort((a, b) => a - b),
    sinceMs,
    untilMs,
    minMoveTao: moveFloor(thresholds.min_move_tao),
  });
  const matches = selectWatchChanges(read.entries, {
    ...thresholds,
    netuids,
    kinds,
    sinceMs,
    untilMs,
  });
  const counts = new Map<WatchKind, number>();
  let ordinal = 0;
  const placed = matches.map((entry, i) => {
    counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1);
    const previous = matches[i - 1];
    ordinal =
      previous?.block === entry.block && previous.netuid === entry.netuid
        ? ordinal + 1
        : 0;
    return {
      entry,
      position: [entry.block, entry.netuid, ordinal] as Position,
    };
  });
  const rest = cursor
    ? placed.filter((row) => after(row.position, cursor as Position))
    : placed;
  const page = rest.slice(0, limit);
  return {
    data: {
      schema_version: 1,
      netuids,
      since: iso(sinceMs),
      until: iso(untilMs),
      thresholds,
      sources: read.sources,
      total: read.sources.every((source) => source.status === "unavailable")
        ? null
        : matches.length,
      by_kind: WATCH_CHANGE_KINDS.flatMap((kind) => {
        const count = counts.get(kind);
        return count ? [{ kind, count }] : [];
      }),
      entries: page.map((row) => row.entry),
      limit,
      next_cursor:
        rest.length > page.length ? encodeCursor(page.at(-1)!.position) : null,
    },
  };
}
