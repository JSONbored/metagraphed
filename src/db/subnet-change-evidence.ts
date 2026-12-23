// Confirm a state boundary against finalized events. Look only immediately
// before changed observations (64 blocks, just over two normal passes).
// No global scan of the compressed event stream, even for the network feed.
//
// A change the history walk recorded already has its own block. What it lacks
// is the event that made it, so its owner and token changes read that one
// block. A finalized block's events never change: `held` keeps them, and the
// network feed reads each such block once per process.
import { decodeChainEventArgs } from "../chain-event-args.ts";
import { encodeAccountId32 } from "../ss58.ts";
import type { SubnetTimelineRead } from "../subnet-state-store.ts";
import { timelineEntries, type TimelineEntry } from "../subnet-timeline.ts";
import { armReads, armsOf } from "./block-arms.ts";

interface Query {
  query<T>(text: string, values: unknown[]): Promise<T[]>;
}

interface Evidence {
  seen: string;
  block: string;
  ms: string;
  event_index: number;
  extrinsic_index?: number | null;
  method: string;
  args: unknown;
}

/** The owner and token events of exact blocks already read, by block. */
export type HeldEvents = Map<number, Evidence[]>;

/** The events of one window that are read. */
const WINDOW_EVENTS = 65;

// The windows can overlap, so each arm names its own. At 65 events a window
// says no more than that it holds too many to tell the one apart.
const WINDOW_ARM =
  "(SELECT ?::bigint AS seen, block_number, event_index, extrinsic_index, kind, args " +
  "FROM events WHERE network_id = 'finney' AND block_number BETWEEN ? AND ? " +
  "AND kind = ANY(ARRAY(SELECT kind FROM event_kinds WHERE pallet = 'SubtensorModule' AND name IN " +
  "('ColdkeySwapped','SubnetOwnerChanged','SubnetOwnerHotkeySet','SymbolUpdated'," +
  "'NetworkRemoved','SubnetIdentitySet','SubnetIdentityRemoved')))" +
  ` LIMIT ${WINDOW_EVENTS})`;

/** (an observed block and its window's two ends an arm) */
const windowSql = (read: readonly number[]) =>
  "SELECT e.seen::text, e.block_number::text AS block, e.event_index, e.extrinsic_index, " +
  "k.name AS method, e.args, " +
  "(extract(epoch FROM b.produced_at) * 1000)::bigint::text AS ms " +
  `FROM (${armsOf(read, WINDOW_ARM)}) e ` +
  "JOIN coverage c ON c.network_id = 'finney' AND c.family = 'events' " +
  "AND c.complete_from <= GREATEST(e.seen - 63, 0) AND c.complete_through >= e.seen " +
  "JOIN event_kinds k ON k.kind = e.kind " +
  "JOIN blocks b ON b.network_id = 'finney' AND b.block_number = e.block_number";

// One lookup per block, every kind at once: a compressed batch is read by
// its blocks, so a lookup per kind would decompress the same batch each time.
const EXACT_ARM =
  "SELECT block_number, kind, event_index, extrinsic_index, args FROM events " +
  "WHERE network_id = 'finney' AND block_number = ? AND kind = ANY(ARRAY(" +
  "SELECT kind FROM event_kinds WHERE pallet = 'SubtensorModule' AND name IN " +
  "('ColdkeySwapped','SubnetOwnerChanged','SubnetOwnerHotkeySet','SymbolUpdated')))";

/** (the blocks, then a block an arm) */
const exactSql = (read: readonly number[]) =>
  "SELECT w.seen::text, w.seen::text AS block, e.event_index, e.extrinsic_index, " +
  "k.name AS method, e.args, " +
  "(extract(epoch FROM b.produced_at) * 1000)::bigint::text AS ms " +
  "FROM unnest(?::bigint[]) AS w(seen) " +
  "JOIN coverage c ON c.network_id = 'finney' AND c.family = 'events' " +
  "AND c.complete_from <= w.seen AND c.complete_through >= w.seen " +
  "JOIN blocks b ON b.network_id = 'finney' AND b.block_number = w.seen " +
  `LEFT JOIN (${armsOf(read, EXACT_ARM)}) e ON e.block_number = w.seen ` +
  "LEFT JOIN event_kinds k ON k.kind = e.kind";

type Args = Record<string, unknown>;

// NetUid is a transparent newtype. SubnetIdentitySet and NetworkRemoved
// carry positional tuples, while SubnetOwnerChanged has named fields.
function applies(event: Evidence, netuid: number, entry: TimelineEntry) {
  const { method, args } = event;
  const fields = args as Args | null;
  const id = Array.isArray(args) ? args[0] : fields?.netuid;
  if (
    method !== "ColdkeySwapped" &&
    (Array.isArray(id) ? id[0] : id) !== netuid
  )
    return false;
  switch (entry.kind) {
    case "identity_changed":
      return (
        method === "SubnetIdentitySet" || method === "SubnetIdentityRemoved"
      );
    case "deregistered":
      return method === "NetworkRemoved";
    case "token_changed":
      return method === "SymbolUpdated";
    default: {
      if (method === "SubnetOwnerHotkeySet") return true;
      if (method !== "ColdkeySwapped" && method !== "SubnetOwnerChanged")
        return false;
      const keys = decodeChainEventArgs(args) as Args | null;
      return (
        keys?.old_coldkey === entry.previous_owner_coldkey &&
        keys.new_coldkey === entry.owner_coldkey
      );
    }
  }
}

function agrees(event: Evidence, entry: TimelineEntry) {
  switch (event.method) {
    case "SubnetIdentitySet":
      return entry.changes.some((change) => change.to !== null);
    case "SubnetIdentityRemoved":
      return entry.changes.every((change) => change.to === null);
    case "SymbolUpdated": {
      const symbol = (event.args as Args).symbol;
      return (
        Array.isArray(symbol) &&
        new TextDecoder().decode(Uint8Array.from(symbol)) === entry.token_symbol
      );
    }
    case "SubnetOwnerHotkeySet": {
      const hotkey = setHotkey(event);
      return (
        entry.previous_owner_coldkey === entry.owner_coldkey &&
        hotkey !== null &&
        hotkey === entry.owner_hotkey
      );
    }
    case "ColdkeySwapped":
      return entry.previous_owner_hotkey === entry.owner_hotkey;
    default:
      return true;
  }
}

/** The owner hotkey a SubnetOwnerHotkeySet names, or null. */
function setHotkey(event: Evidence): string | null {
  const value = Array.isArray(event.args) ? event.args[1] : null;
  const bytes = Array.isArray(value) ? value[0] : null;
  return Array.isArray(bytes) ? encodeAccountId32(bytes) : null;
}

/** The one event that made the change, or null when none or several could
 * have. A reassignment sets the owner hotkey first and then reports the new
 * coldkey, so that ordered pair in one block is one change. */
function changeEvent(candidates: Evidence[], entry: TimelineEntry) {
  if (candidates.length === 2) {
    const [first, second] = [...candidates].sort(
      (a, b) =>
        Number(a.block) - Number(b.block) || a.event_index - b.event_index,
    ) as [Evidence, Evidence];
    return first.method === "SubnetOwnerHotkeySet" &&
      second.method === "SubnetOwnerChanged" &&
      Number(first.block) === Number(second.block) &&
      setHotkey(first) === entry.owner_hotkey
      ? second
      : null;
  }
  const [event] = candidates;
  return candidates.length === 1 && agrees(event!, entry) ? event! : null;
}

export async function confirmSubnetChanges(
  chain: Query,
  reads: Map<number, SubnetTimelineRead>,
  held: HeldEvents = new Map(),
) {
  const pending = new Map<
    number,
    { netuid: number; entry: TimelineEntry; after: number }[]
  >();
  const exact: { netuid: number; entry: TimelineEntry }[] = [];
  for (const [netuid, read] of reads) {
    const last = new Map<string, number>();
    for (const entry of timelineEntries(read)) {
      const { kind, block_number: seen } = entry;
      const after = last.get(kind) ?? -1;
      last.set(kind, seen);
      if (entry.block_exact) {
        if (entry.cause === "unmatched") exact.push({ netuid, entry });
        continue;
      }
      const group = pending.get(seen) ?? [];
      group.push({ netuid, entry, after });
      pending.set(seen, group);
    }
  }
  for (const windows of armReads(pending.keys())) {
    // A missing event source must not take the underlying observations down.
    const rows = await chain
      .query<Evidence>(
        windowSql(windows),
        windows.flatMap((seen) => [seen, seen - 63, seen]),
      )
      .catch(() => []);
    const groups = new Map<number, Evidence[]>();
    for (const event of rows) {
      const seen = Number(event.seen);
      const group = groups.get(seen) ?? [];
      group.push(event);
      groups.set(seen, group);
    }
    for (const [seen, events] of groups) {
      // The read stopped before it could establish uniqueness.
      if (events.length >= WINDOW_EVENTS) continue;
      for (const { netuid, entry, after } of pending.get(seen)!) {
        const candidates = events.filter(
          (event) =>
            Number(event.block) > after &&
            Number(event.block) >= (entry.registered_at_block ?? 0) &&
            applies(event, netuid, entry),
        );
        const event = changeEvent(candidates, entry);
        if (!event?.ms) continue;
        const read = reads.get(netuid)!;
        const block = Number(event.block);
        read.times[block] = Number(event.ms);
        read.confirmations ??= new Map();
        read.confirmations.set(`${entry.kind}:${seen}`, {
          first_observed_block: seen,
          event_index: event.event_index,
          extrinsic_index: event.extrinsic_index ?? null,
          event_method: event.method,
          block_number: block,
        });
      }
    }
  }
  const unread = exact
    .map(({ entry }) => entry.block_number)
    .filter((block) => !held.has(block));
  for (const blocks of armReads(unread)) {
    const rows = await chain
      .query<Evidence>(exactSql(blocks), [blocks.map(String), ...blocks])
      .catch(() => []);
    // A covered block with no such event still returns a row, so "none" is
    // kept and a block outside coverage is asked for again.
    for (const event of rows) {
      const block = Number(event.seen);
      const events = held.get(block) ?? [];
      if (event.method !== null) events.push(event);
      held.set(block, events);
    }
  }
  for (const { netuid, entry } of exact) {
    const block = entry.block_number;
    const event = changeEvent(
      (held.get(block) ?? []).filter((row) => applies(row, netuid, entry)),
      entry,
    );
    if (!event) continue;
    const read = reads.get(netuid)!;
    read.confirmations ??= new Map();
    read.confirmations.set(`${entry.kind}:${block}`, {
      event_index: event.event_index,
      extrinsic_index: event.extrinsic_index ?? null,
      event_method: event.method,
      block_number: block,
    });
  }
}
