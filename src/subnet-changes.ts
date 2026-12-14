// One Finney feed for REST, GraphQL and MCP. A keyset includes a tie-breaker
// within the block because a registration can close the old tenure, install
// a new owner and change the token all at once.
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { selectedSubnetStateStore } from "./subnet-state-store.ts";
import { timelineEntries, type TimelineEntry } from "./subnet-timeline.ts";

export const CHANGE_LIMIT = 50;
export const CHANGE_MAX = 100;

interface Filters {
  netuid?: number | null;
  kind?: string | null;
  from_block?: number | null;
  to_block?: number | null;
  since?: string | null;
  until?: string | null;
  cursor?: string | null;
  limit?: number | null;
}

type Change = TimelineEntry & { netuid: number };
type Position = { block: number; subnet: number; ordinal: number };

function order(a: Position, b: Position) {
  return b.block - a.block || a.subnet - b.subnet || b.ordinal - a.ordinal;
}

export async function subnetChanges(env: unknown, filters: Filters) {
  const {
    netuid,
    kind,
    from_block: from,
    to_block: to,
    since,
    until,
    cursor,
  } = filters;
  const limit = Math.min(filters.limit ?? CHANGE_LIMIT, CHANGE_MAX);
  const start = since == null ? null : Date.parse(since);
  const end = until == null ? null : Date.parse(until);
  if (from != null && to != null && from > to)
    return {
      error: { parameter: "to_block", message: "to_block precedes from_block" },
    };
  if (start !== null && end !== null && start > end)
    return { error: { parameter: "until", message: "until precedes since" } };
  let before: Position | null = null;
  if (cursor != null) {
    const parts = decodeCursor(cursor, 3);
    if (!parts || parts[1]! > 65535)
      return {
        error: { parameter: "cursor", message: "Invalid subnet change cursor" },
      };
    before = { block: parts[0]!, subnet: parts[1]!, ordinal: parts[2]! };
  }

  const snapshot = await selectedSubnetStateStore(env)
    ?.timelines?.()
    .catch(() => null);
  const matches: { entry: Change; position: Position }[] = [];
  let total = 0;
  let common: number | null = 0;
  for (const [id, read] of snapshot?.reads ?? []) {
    if (netuid != null && id !== netuid) continue;
    if (common !== null)
      common = read.walk ? Math.max(common, read.walk.complete_from) : null;
    let block = -1;
    let ordinal = 0;
    for (const entry of timelineEntries(read)) {
      ordinal = entry.block_number === block ? ordinal + 1 : 0;
      block = entry.block_number;
      if (kind != null && entry.kind !== kind) continue;
      if (from != null && block < from) continue;
      if (to != null && block > to) continue;
      if (start !== null || end !== null) {
        if (entry.observed_at === null) continue;
        const time = Date.parse(entry.observed_at);
        if (start !== null && time < start) continue;
        if (end !== null && time > end) continue;
      }
      total++;
      const position = { block, subnet: id, ordinal };
      if (before && order(position, before) <= 0) continue;
      matches.push({ entry: { netuid: id, ...entry }, position });
    }
  }
  matches.sort((a, b) => order(a.position, b.position));
  const entries = matches.slice(0, limit).map((match) => match.entry);
  const last = matches.length > limit ? matches[limit - 1]!.position : null;
  return {
    data: {
      schema_version: 1,
      observed_block: snapshot?.observed_block ?? null,
      captured_at: snapshot
        ? new Date(snapshot.observed_ms).toISOString()
        : null,
      complete_from:
        snapshot?.reads.size && (netuid == null || snapshot.reads.has(netuid))
          ? common
          : null,
      total: snapshot ? total : null,
      count: snapshot ? entries.length : null,
      entries,
      limit,
      next_cursor: last
        ? encodeCursor([last.block, last.subnet, last.ordinal])
        : null,
    },
  };
}
