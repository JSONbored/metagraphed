// The registrations the state schema holds against the chain's own ordered
// NetworkAdded and NetworkRemoved events, at the state's observed block.
//
// The two are read apart: the state from storage, the events from finalized
// blocks. The last event of a netuid says whether it should be held and since
// when. A disagreement is reported, never repaired here.
interface Query {
  query<T>(text: string, values: unknown[]): Promise<T[]>;
}

/** The events compared: thirty days of blocks before the observation. */
export const RECEIPT_WINDOW_BLOCKS = 30 * 7_200;
const RECEIPT_CAP = 4_096;

const SQL =
  "SELECT k.name AS method, e.block_number::text AS block, e.event_index, e.args " +
  "FROM coverage c JOIN event_kinds k ON k.pallet = 'SubtensorModule' " +
  "AND k.name IN ('NetworkAdded', 'NetworkRemoved') " +
  "JOIN LATERAL (SELECT block_number, event_index, args FROM events " +
  "WHERE network_id = 'finney' AND kind = k.kind AND block_number BETWEEN ? AND ? " +
  `LIMIT ${RECEIPT_CAP + 1}) e ON true ` +
  "WHERE c.network_id = 'finney' AND c.family = 'events' " +
  "AND c.complete_from <= ? AND c.complete_through >= ?";

export interface RegistrationReceipt {
  method: string;
  block: number;
  event_index: number;
  netuid: number;
}

/** Each netuid whose newest receipt and held registration disagree. */
export function receiptMismatches(
  held: ReadonlyMap<number, number>,
  receipts: readonly RegistrationReceipt[],
  from: number,
): string[] {
  const last = new Map<number, RegistrationReceipt>();
  for (const receipt of [...receipts].sort(
    (a, b) => a.block - b.block || a.event_index - b.event_index,
  ))
    last.set(receipt.netuid, receipt);
  const mismatches: string[] = [];
  for (const [netuid, { method, block }] of last) {
    const since = held.get(netuid);
    if (method === "NetworkRemoved") {
      if (since !== undefined)
        mismatches.push(
          `${netuid} removed at ${block} and still held since ${since}`,
        );
    } else if (since !== block) {
      mismatches.push(
        `${netuid} added at ${block} and held since ${since ?? "never"}`,
      );
    }
  }
  for (const [netuid, since] of held)
    if (since >= from && !last.has(netuid))
      mismatches.push(`${netuid} held since ${since} with no added event`);
  return mismatches;
}

/** The mismatches at one observed block, or null where the events do not
 * cover the window or did not fit one read. */
export async function readReceiptMismatches(
  chain: Query,
  held: ReadonlyMap<number, number>,
  through: number,
): Promise<string[] | null> {
  const from = Math.max(0, through - RECEIPT_WINDOW_BLOCKS);
  const rows = await chain.query<{
    method: string;
    block: string;
    event_index: number;
    args: unknown;
  }>(SQL, [from, through, from, through]);
  // Thirty days always hold a registration or a removal, so no row at all is
  // a window the events do not cover.
  if (rows.length === 0 || rows.length > RECEIPT_CAP) return null;
  return receiptMismatches(
    held,
    rows.map((row) => {
      const value = Array.isArray(row.args) ? row.args[0] : null;
      return {
        method: row.method,
        block: Number(row.block),
        event_index: row.event_index,
        netuid: Number(Array.isArray(value) ? value[0] : value),
      };
    }),
    from,
  );
}
