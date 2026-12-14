// Confirm a state boundary against finalized events. Look only immediately
// before changed observations (64 blocks, just over two normal passes).
// No global scan of the compressed event stream, even for the network feed.
import { decodeChainEventArgs } from "../chain-event-args.ts";
import { encodeAccountId32 } from "../ss58.ts";
import type { SubnetTimelineRead } from "../subnet-state-store.ts";
import { timelineEntries, type TimelineEntry } from "../subnet-timeline.ts";

interface Query {
  query<T>(text: string, values: unknown[]): Promise<T[]>;
}

interface Evidence {
  seen: string;
  block: string;
  ms: string;
  event_index: number;
  method: string;
  args: unknown;
}

const SQL =
  "SELECT w.seen::text, e.block_number::text AS block, e.event_index, " +
  "k.name AS method, e.args, " +
  "(extract(epoch FROM b.produced_at) * 1000)::bigint::text AS ms " +
  "FROM unnest(?::bigint[]) AS w(seen) " +
  "JOIN coverage c ON c.network_id = 'finney' AND c.family = 'events' " +
  "AND c.complete_from <= GREATEST(w.seen - 63, 0) AND c.complete_through >= w.seen " +
  "JOIN event_kinds k ON k.pallet = 'SubtensorModule' AND k.name IN " +
  "('ColdkeySwapped','SubnetOwnerChanged','SubnetOwnerHotkeySet','SymbolUpdated'," +
  "'NetworkRemoved','SubnetIdentitySet','SubnetIdentityRemoved') " +
  "JOIN LATERAL (SELECT block_number, event_index, args FROM events " +
  "WHERE network_id = 'finney' AND kind = k.kind " +
  "AND block_number BETWEEN w.seen - 63 AND w.seen LIMIT 65) e ON true " +
  "JOIN blocks b ON b.network_id = 'finney' AND b.block_number = e.block_number";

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
      const hotkey = (event.args as unknown[])[1];
      return (
        entry.previous_owner_coldkey === entry.owner_coldkey &&
        Array.isArray(hotkey) &&
        Array.isArray(hotkey[0]) &&
        encodeAccountId32(hotkey[0]) === entry.owner_hotkey
      );
    }
    case "ColdkeySwapped":
      return entry.previous_owner_hotkey === entry.owner_hotkey;
    default:
      return true;
  }
}

export async function confirmSubnetChanges(
  chain: Query,
  reads: Map<number, SubnetTimelineRead>,
) {
  const pending = new Map<
    number,
    { netuid: number; entry: TimelineEntry; after: number }[]
  >();
  for (const [netuid, read] of reads) {
    const last = new Map<string, number>();
    for (const entry of timelineEntries(read)) {
      const { kind, block_number: seen } = entry;
      const after = last.get(kind) ?? -1;
      last.set(kind, seen);
      if (entry.block_exact) continue;
      const group = pending.get(seen) ?? [];
      group.push({ netuid, entry, after });
      pending.set(seen, group);
    }
  }
  const windows = [...pending.keys()];
  for (let i = 0; i < windows.length; i += 32) {
    // A missing event source must not take the underlying observations down.
    const rows = await chain
      .query<Evidence>(SQL, [windows.slice(i, i + 32).map(String)])
      .catch(() => []);
    const groups = new Map<number, Evidence[]>();
    for (const event of rows) {
      const seen = Number(event.seen);
      const group = groups.get(seen) ?? [];
      group.push(event);
      groups.set(seen, group);
    }
    for (const [seen, events] of groups) {
      // The per-kind read stopped before it could establish uniqueness.
      if (events.length >= 65) continue;
      for (const { netuid, entry, after } of pending.get(seen)!) {
        const candidates = events.filter(
          (event) =>
            Number(event.block) > after &&
            Number(event.block) >= (entry.registered_at_block ?? 0) &&
            applies(event, netuid, entry),
        );
        if (candidates.length !== 1) continue;
        const event = candidates[0]!;
        if (!event.ms || !agrees(event, entry)) continue;
        const read = reads.get(netuid)!;
        const block = Number(event.block);
        read.times[block] = Number(event.ms);
        read.confirmations ??= new Map();
        read.confirmations.set(`${entry.kind}:${seen}`, {
          first_observed_block: seen,
          event_index: event.event_index,
          event_method: event.method,
          block_number: block,
        });
      }
    }
  }
}
