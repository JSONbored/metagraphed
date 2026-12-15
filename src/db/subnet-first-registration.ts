// The archive walk covers the whole netuid keyspace, including the empty
// tail of the last chunk. It stores a row only for an ID it actually saw.
// For a later first allocation, walk the remaining empty interval against
// indexed finalized events. Keep the original receipt and all rows intact.
import type { SubnetTimelineRead } from "../subnet-state-store.ts";

interface Query {
  query<T>(text: string, values: unknown[]): Promise<T[]>;
}

const COMPLETED_WALK = `
  SELECT w.block_number::text AS tip,
    (SELECT max(netuid) FROM subnet_history) AS highest
  FROM walks w JOIN observations o USING (family, block_number)
  JOIN observations i ON i.family = 'subnet_identities' AND i.block_number >= ?
  WHERE w.family = 'subnet_history' AND w.completed_at IS NOT NULL
    AND cardinality(w.received) = w.chunks
    AND EXISTS (SELECT 1 FROM subnet_history WHERE netuid = 0)
    AND NOT EXISTS (
      SELECT 1 FROM subnet_history h
      WHERE h.block_number <> w.block_number OR h.complete_from <> 0
        OR h.exact_from IS DISTINCT FROM 0
    )`;

// Before the first registration a slot cannot have an owner or a lease.
// Check additions, removals and any evidence of an earlier identity.
// Read only the indexed kinds, once for all new IDs. Exhaustion is required.
const INTERVAL = `
  SELECT k.name AS method, e.block_number::text AS height, e.args
  FROM coverage c JOIN event_kinds k ON k.pallet = 'SubtensorModule'
    AND k.name IN ('NetworkAdded', 'NetworkRemoved',
                   'SubnetIdentitySet', 'SubnetIdentityRemoved')
  JOIN LATERAL (
    SELECT block_number, args FROM events WHERE network_id = 'finney'
      AND kind = k.kind AND block_number BETWEEN ? AND ? LIMIT 4097
  ) e ON true
  WHERE c.network_id = 'finney' AND c.family = 'events'
    AND c.complete_from <= ? AND c.complete_through >= ?
  LIMIT 4097`;

interface Boundary {
  method: string;
  height: string;
  args: unknown;
}

export async function walkFirstRegistrations(
  state: Query,
  chain: Query,
  reads: Map<number, SubnetTimelineRead>,
) {
  const starts = new Map<number, number>();
  for (const [id, read] of reads) {
    const first = read.subnets[0];
    if (
      read.walk ||
      !first ||
      first.valid_from !== first.registered_at_block ||
      read.identities.some((r) => r.valid_from < first.valid_from)
    )
      continue;
    starts.set(id, first.valid_from);
  }
  if (!starts.size) return;
  const end = Math.max(...starts.values());
  const [walk] = await state.query<{ tip: string; highest: number }>(
    COMPLETED_WALK,
    [end],
  );
  if (!walk || Number(walk.tip) >= end) return;
  const from = Number(walk.tip) + 1;
  const rows = await chain.query<Boundary>(INTERVAL, [from, end, from, end]);
  if (rows.length > 4096) return;
  const confirmed = new Set<number>();
  for (const { method, height, args } of rows) {
    // NetworkAdded carries [NetUid, mechanism]. NetUid may be wrapped.
    const value = Array.isArray(args) ? args[0] : null;
    const id = Array.isArray(value) ? value[0] : value;
    if (!Number.isSafeInteger(id) || id < 0 || id > 65535) return;
    const start = starts.get(id);
    if (start === undefined || Number(height) > start) continue;
    if (
      Number(height) !== start ||
      method === "NetworkRemoved" ||
      (method === "NetworkAdded" && confirmed.has(id))
    ) {
      starts.delete(id);
    } else if (method === "NetworkAdded") {
      confirmed.add(id);
    }
  }
  for (const [id, start] of starts) {
    if (id <= walk.highest || start < from || !confirmed.has(id)) continue;
    // The verified prefix ends immediately before the first held state.
    // Forward entries still need their own event confirmation.
    reads.get(id)!.walk = {
      complete_from: 0,
      exact_from: 0,
      subnets_floor: start,
      identities_floor: start,
    };
  }
}
