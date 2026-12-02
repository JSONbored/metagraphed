// The child-key detail from the state schema (ADR 0029 phase 3, migrations
// 0070 and 0073) behind the store /accounts/{ss58}/children and /parents read
// it through (src/child-keys-store.ts): each childkey's take, the pending
// relation queue, the threshold bookkeeping and the relation history. Each
// read answers in the app tables' row shape once the producer has observed its
// family, and from the app tables until then, so a deployment ahead of its
// first pass serves what it served before.
//
// A current row's captured_at is its family's newest whole pass, the stamp
// the app tables refreshed every capture with. The history is the relation's
// validity ranges, one row per change rather than one per capture, each
// stamped with the wall time of the block it was first observed at, from the
// chain core (null for a block the core does not hold).

import type { ChildKeysStore } from "../child-keys-store.ts";
import { accountIdFromSs58, isFinneySs58Address } from "../finney-ss58.ts";
import { CHILD_KEYS_HISTORY_ROW_CAP } from "../pg-child-keys.ts";
import { encodeAccountId32 } from "../ss58.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The newest block a family was observed whole at, in epoch ms (as text),
 * or null before its first pass. */
async function observedMs(
  state: Query,
  family: string,
): Promise<string | null> {
  const [row] = await state.query<{ ms: string }>(
    "SELECT (extract(epoch FROM observed_at) * 1000)::bigint::text AS ms " +
      "FROM observations WHERE family = ?",
    [family],
  );
  return row?.ms ?? null;
}

/** A finney address as its key's hex, or the refusal the app store gave. */
function keyHex(value: string, what: string): string {
  if (!isFinneySs58Address(value))
    throw new TypeError(`Invalid native ${what} identity`);
  return Buffer.from(accountIdFromSs58(value)!).toString("hex");
}

/** A stored key (32 bytes by the table's CHECK) as SS58. */
const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;

/** Two keys' text order, as the app tables' "C" collation sorted them. */
const byText = (left: string, right: string) =>
  Number(left > right) - Number(left < right);

type RangeRow = {
  parent: string;
  netuid: number;
  child: string;
  proportion: string;
  valid_from: string;
};

export function createStateChildKeysStore(
  state: Query,
  chain: Query,
  fallback: ChildKeysStore,
): ChildKeysStore {
  /** One key's relation history, newest change first, with each change's
   * block time. */
  async function history(side: "parent" | "child", hex: string) {
    const other = side === "parent" ? "child" : "parent";
    const ranges = await state.query<RangeRow>(
      "SELECT encode(parent, 'hex') AS parent, netuid, encode(child, 'hex') AS child, " +
        "proportion::text AS proportion, valid_from::text AS valid_from FROM child_keys " +
        `WHERE ${side} = decode(?, 'hex') ORDER BY valid_from DESC, netuid, ${other} LIMIT ?`,
      [hex, CHILD_KEYS_HISTORY_ROW_CAP],
    );
    const blocks = [...new Set(ranges.map((row) => row.valid_from))];
    const times =
      blocks.length === 0
        ? []
        : await chain.query<{ block: string; ms: string }>(
            "SELECT block_number::text AS block, " +
              "(extract(epoch FROM produced_at) * 1000)::bigint::text AS ms " +
              "FROM blocks WHERE network_id = 'finney' AND block_number = ANY(?::bigint[])",
            [blocks],
          );
    const at = new Map(times.map((row) => [row.block, row.ms]));
    // The app table's order: newest capture, then netuid, then the other
    // key's text.
    return ranges
      .map((row) => ({
        parent: ss58(row.parent),
        netuid: Number(row.netuid),
        child: ss58(row.child),
        proportion: row.proportion,
        block: BigInt(row.valid_from),
        captured_at: at.get(row.valid_from) ?? null,
      }))
      .sort(
        (a, b) =>
          (a.block < b.block ? 1 : a.block > b.block ? -1 : 0) ||
          a.netuid - b.netuid ||
          byText(a[other], b[other]),
      )
      .map(({ block: _, ...row }) => row);
  }

  return Object.freeze({
    async takes(hotkey: string) {
      const hex = keyHex(hotkey, "childkey take");
      const at = await observedMs(state, "takes");
      if (at === null) return fallback.takes(hotkey);
      const rows = await state.query<{ netuid: number; take: number }>(
        "SELECT netuid, take FROM childkey_takes " +
          "WHERE hotkey = decode(?, 'hex') AND valid_to IS NULL ORDER BY netuid",
        [hex],
      );
      return rows.map((row) => ({ ...row, captured_at: at }));
    },
    async pending(parent: string) {
      const hex = keyHex(parent, "pending child keys");
      const at = await observedMs(state, "child_keys");
      if (at === null) return fallback.pending(parent);
      const rows = await state.query<{
        netuid: number;
        child: string;
        proportion: string;
        cool_down_block: string;
      }>(
        "SELECT netuid, encode(child, 'hex') AS child, proportion::text AS proportion, " +
          "cool_down_block::text AS cool_down_block FROM pending_child_keys " +
          "WHERE parent = decode(?, 'hex') AND valid_to IS NULL",
        [hex],
      );
      return rows
        .map((row) => ({ ...row, child: ss58(row.child), captured_at: at }))
        .sort((a, b) => a.netuid - b.netuid || byText(a.child, b.child));
    },
    async threshold(parent: string) {
      const hex = keyHex(parent, "childkey threshold");
      const at = await observedMs(state, "childkey_thresholds");
      if (at === null) return fallback.threshold(parent);
      // A parent in neither map holds no row.
      const rows = await state.query<{
        pending_check: boolean;
        suspended: boolean;
      }>(
        "SELECT pending_check, suspended FROM childkey_thresholds " +
          "WHERE parent = decode(?, 'hex') AND valid_to IS NULL",
        [hex],
      );
      return rows.map((row) => ({ ...row, captured_at: at }));
    },
    async historyByParent(parent: string) {
      const hex = keyHex(parent, "child keys history");
      if ((await observedMs(state, "child_keys")) === null)
        return fallback.historyByParent(parent);
      return history("parent", hex);
    },
    async historyByChild(child: string) {
      const hex = keyHex(child, "child keys history");
      if ((await observedMs(state, "child_keys")) === null)
        return fallback.historyByChild(child);
      return history("child", hex);
    },
  });
}
