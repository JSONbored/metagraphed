// The child-key detail from the state schema (ADR 0029 phase 3, migrations
// 0070 and 0073) behind the store /accounts/{ss58}/children and /parents read
// it through (src/child-keys-store.ts): each childkey's take, the pending
// relation queue, the threshold bookkeeping and the relation history. Each
// read answers in the row shape the app tables (migration 0054, dropped by
// 0091) served once the producer has observed its family, and no rows until
// then: nothing ever wrote those tables, so no rows is what they served.
//
// A current row's captured_at is its family's newest whole pass, the stamp
// the app tables refreshed every capture with. The history is the relation's
// validity ranges, one row per change rather than one per capture, each
// stamped with the wall time of the block it was first observed at, from the
// chain core (null for a block the core does not hold).

import type { ChildKeysStore } from "../child-keys-store.ts";
import { accountIdFromSs58, isFinneySs58Address } from "../finney-ss58.ts";
import { encodeAccountId32 } from "../ss58.ts";
import { completeFrom } from "./history-served.ts";

/** The history bound: the newest changes answer "how did this relation
 * move" without an unbounded walk. */
export const CHILD_KEYS_HISTORY_ROW_CAP = 512;

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** Where the child keys' history is whole from. */
const WHOLE_FROM = completeFrom("child-keys");

// A chunk can close the previous range before the pass completes. Read
// the range containing the observation block and its stamp in one snapshot.
const CAPTURED_AT =
  "(extract(epoch FROM o.observed_at) * 1000)::bigint::text AS captured_at";
const AT_OBSERVATION =
  "valid_from <= o.block_number AND (valid_to IS NULL OR valid_to > o.block_number)";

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
): ChildKeysStore {
  /** One key's relation history, newest change first, with each change's
   * block time. */
  async function history(side: "parent" | "child", hex: string) {
    const other = side === "parent" ? "child" : "parent";
    const ranges = await state.query<RangeRow>(
      "SELECT encode(parent, 'hex') AS parent, netuid, encode(child, 'hex') AS child, " +
        `proportion::text AS proportion, greatest(r.valid_from, ${WHOLE_FROM})::text AS valid_from FROM child_keys r ` +
        "JOIN observations o ON o.family = 'child_keys' AND r.valid_from <= o.block_number " +
        `WHERE r.${side} = decode(?, 'hex') AND (r.valid_to IS NULL OR r.valid_to > ${WHOLE_FROM}) ` +
        // A row that only continues the one it touches is no change.
        "AND NOT EXISTS (SELECT 1 FROM child_keys p WHERE p.parent = r.parent AND p.netuid = r.netuid " +
        `AND p.child = r.child AND p.valid_to = r.valid_from AND p.valid_to > ${WHOLE_FROM} ` +
        "AND p.proportion = r.proportion) " +
        `ORDER BY r.valid_from DESC, netuid, ${other} LIMIT ?`,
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
      return state.query<{ netuid: number; take: number; captured_at: string }>(
        `SELECT netuid, take, ${CAPTURED_AT} FROM childkey_takes ` +
          "JOIN observations o ON o.family = 'takes' " +
          `WHERE hotkey = decode(?, 'hex') AND ${AT_OBSERVATION} ORDER BY netuid`,
        [hex],
      );
    },
    async pending(parent: string) {
      const hex = keyHex(parent, "pending child keys");
      const rows = await state.query<{
        netuid: number;
        child: string;
        proportion: string;
        cool_down_block: string;
        captured_at: string;
      }>(
        "SELECT netuid, encode(child, 'hex') AS child, proportion::text AS proportion, " +
          `cool_down_block::text AS cool_down_block, ${CAPTURED_AT} FROM pending_child_keys ` +
          "JOIN observations o ON o.family = 'child_keys' " +
          `WHERE parent = decode(?, 'hex') AND ${AT_OBSERVATION}`,
        [hex],
      );
      return rows
        .map((row) => ({ ...row, child: ss58(row.child) }))
        .sort((a, b) => a.netuid - b.netuid || byText(a.child, b.child));
    },
    async threshold(parent: string) {
      const hex = keyHex(parent, "childkey threshold");
      // A parent in neither map holds no row.
      return state.query<{
        pending_check: boolean;
        suspended: boolean;
        captured_at: string;
      }>(
        `SELECT pending_check, suspended, ${CAPTURED_AT} FROM childkey_thresholds ` +
          "JOIN observations o ON o.family = 'childkey_thresholds' " +
          `WHERE parent = decode(?, 'hex') AND ${AT_OBSERVATION}`,
        [hex],
      );
    },
    async historyByParent(parent: string) {
      return history("parent", keyHex(parent, "child keys history"));
    },
    async historyByChild(child: string) {
      return history("child", keyHex(child, "child keys history"));
    },
  });
}
