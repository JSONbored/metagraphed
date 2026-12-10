// The chain core's account feed over a fixed set of rows: every selector's
// matching rows, newest first, through the same merge and folds the real core
// read hands its consumer (src/chain-core-account-feed.ts). A fold's parity
// with an independent SQL oracle is then a property of the fold, whichever
// store produced the rows.
import { vi } from "vitest";
import type { AccountEventsRow } from "../../generated/lakehouse/types.ts";
import * as core from "../../src/chain-core-account-feed.ts";
import type {
  AccountFeedSelector,
  IndexedAccountFeedEntry,
} from "../../src/history-account-feed.ts";

const inverse = (value: number, maximum: number, width: number) =>
  (maximum - value).toString(16).padStart(width, "0");

/** Newest first: observed time, then block, then event. */
function newer(a: AccountEventsRow, b: AccountEventsRow) {
  return (
    b.observed_at! - a.observed_at! ||
    b.block_number! - a.block_number! ||
    b.event_index! - a.event_index!
  );
}

/** Whether a row is one the selector names, its bounds inclusive and its
 * cursor exclusive. */
function selects(selector: AccountFeedSelector, row: AccountEventsRow) {
  const { observed_at: at, block_number: block, event_index: event } = row;
  const cursor = selector.cursor;
  return (
    (selector.side === "all" || row[selector.side] === selector.account) &&
    (selector.kind == null || row.event_kind === selector.kind) &&
    (selector.netuid == null || row.netuid === selector.netuid) &&
    (selector.counterparty === undefined ||
      (selector.side === "hotkey" ? row.coldkey : row.hotkey) ===
        selector.counterparty) &&
    (selector.blockStart === undefined || block! >= selector.blockStart) &&
    (selector.blockEnd === undefined || block! <= selector.blockEnd) &&
    (selector.observedStart === undefined || at! >= selector.observedStart) &&
    (selector.observedEnd === undefined || at! <= selector.observedEnd) &&
    (!cursor ||
      at! < cursor[0] ||
      (at === cursor[0] &&
        (block! < cursor[1] || (block === cursor[1] && event! < cursor[2]))))
  );
}

/**
 * Answer every chain-core account read from `rows`. Each row keeps its own
 * identity in the merge, so two physical captures of one event stay two.
 * `fail()` makes the next reads fail as a failed core read does.
 */
export function coreAccountFeed(rows: readonly AccountEventsRow[]) {
  const ordered = rows.toSorted(newer);
  const tokens = new Map(
    ordered.map((row, i) => [
      row,
      "0".repeat(64) +
        inverse(row.observed_at!, Number.MAX_SAFE_INTEGER, 14) +
        inverse(row.block_number!, 0xffffffff, 8) +
        inverse(row.event_index!, 0xffffffff, 8) +
        String(i).padStart(72, "0"),
    ]),
  );
  let failing = false;
  vi.spyOn(core, "loadChainCoreAccountGroups").mockResolvedValue(undefined);
  const read = vi
    .spyOn(core, "loadChainCoreAccountFeed")
    .mockImplementation(async (_env, selectors, _network, _all, consume) => {
      if (failing) throw new Error("canceling statement due to timeout");
      return consume(
        selectors.map(
          async function* (selector): AsyncGenerator<IndexedAccountFeedEntry> {
            for (const row of ordered)
              if (selects(selector, row))
                yield { token: tokens.get(row)!, row };
          },
        ),
      );
    });
  return {
    read,
    fail() {
      failing = true;
    },
  };
}
