import type { AccountEventsRow } from "../generated/lakehouse/types.ts";

export interface AccountFeedSelector {
  side: "hotkey" | "coldkey" | "all";
  account: string;
  counterparty?: string;
  kind?: string | null;
  netuid?: number | null;
  blockStart?: number;
  blockEnd?: number;
  observedStart?: number;
  observedEnd?: number;
  cursor?: [number, number, number] | null;
}
export interface IndexedAccountFeedEntry {
  token: string;
  row: AccountEventsRow;
}

/** Equal physical captures have the same complete sort suffix and are adjacent
 * in this merge. Keep only that suffix, rather than a lifetime-sized seen set. */
export async function* mergeAccountFeedEntries(
  streams: AsyncGenerator<IndexedAccountFeedEntry>[],
): AsyncGenerator<AccountEventsRow> {
  // A page merges at most one stream per selector and window, well inside
  // this bound.
  if (streams.length > 21)
    throw new Error("Account feed page exceeds its budget");
  let previous: string | undefined;
  try {
    const heads = await Promise.all(streams.map((stream) => stream.next()));
    while (true) {
      let index = -1;
      heads.forEach((head, i) => {
        if (
          !head.done &&
          (index < 0 ||
            head.value.token.slice(64) < heads[index].value!.token.slice(64))
        )
          index = i;
      });
      if (index < 0) break;
      const entry = heads[index].value!;
      const identity = entry.token.slice(64);
      if (identity !== previous) {
        previous = identity;
        yield entry.row;
      }
      heads[index] = await streams[index].next();
    }
  } finally {
    await Promise.all(streams.map((stream) => stream.return(undefined)));
  }
}

/** OR unions deduplicate physical captures, preserving separate retained rows. */
export async function mergeAccountFeedPage(
  streams: AsyncGenerator<IndexedAccountFeedEntry>[],
  limit: number,
  offset = 0,
): Promise<AccountEventsRow[]> {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 5001 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 5000 ||
    streams.length > 11
  )
    throw new Error("Account feed page exceeds its budget");
  const rows: AccountEventsRow[] = [];
  for await (const row of mergeAccountFeedEntries(streams)) {
    rows.push(row);
    if (rows.length === limit + offset) break;
  }
  return rows.slice(offset);
}
