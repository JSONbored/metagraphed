// The reads of the relations derived from the chain core (ADR 0029 phase 5,
// migration 0095): an account's relation events and the admin actions, each
// newest first and keyset-paginated on (block, index). Handed the `state`
// source, whose search_path is the schema, so the views are named
// unqualified; they join the chain core's blocks, event kinds and accounts as
// their owner.

import {
  RELATION_FAMILIES,
  type AdminActionRow,
  type RelationCoverage,
  type RelationEventRow,
  type RelationFamily,
  type RelationsStore,
} from "./relations-store.ts";
// The most rows one page reads: the routes' own published bound.
import { RELATIONS_PAGE_MAX } from "./route-limits.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

export interface RelationsDatabase {
  read: Query;
}

/** The only network the state routes serve. */
const NETWORK = "finney";
const EVENT_COLUMNS =
  "block_number::text AS block_number, event_index, extrinsic_index, pallet, method, family, " +
  "encode(account, 'hex') AS account, encode(counterparty, 'hex') AS counterparty, netuid, " +
  "encode(item_hash, 'hex') AS item_hash, item_id::text AS item_id, amount::text AS amount, args, detail, " +
  "(extract(epoch FROM produced_at) * 1000)::bigint::text AS produced_at_ms";

const ACTION_COLUMNS =
  "block_number::text AS block_number, extrinsic_index, signer, via, pallet, call, netuid, success, args, " +
  "(extract(epoch FROM produced_at) * 1000)::bigint::text AS produced_at_ms";

function pageLimit(limit: number): number {
  const n = Math.trunc(limit);
  if (!Number.isSafeInteger(n) || n < 1 || n > RELATIONS_PAGE_MAX)
    throw new TypeError("Invalid native relations page");
  return n;
}

/** A keyset cursor: rows strictly before (block, index). */
function before(cursor: { block: number; index: number } | null) {
  if (cursor === null) return null;
  if (
    !Number.isSafeInteger(cursor.block) ||
    cursor.block < 0 ||
    !Number.isSafeInteger(cursor.index) ||
    cursor.index < 0
  )
    throw new TypeError("Invalid native relations cursor");
  return cursor;
}

/**
 * The coverage a read can claim. `derived` is the claim for the families
 * migration 0095 derived; a family whose kinds a later file added is whole
 * only once its own refill is done (`refilling`, migration 0120). So a read
 * of one family waits on that family's refill, a read of every family on
 * every refill, and the admin actions, which no refill derives, on none.
 */
async function coverage(
  read: Query,
  reach: RelationFamily | "every" | "admin",
): Promise<RelationCoverage | null> {
  const [row] = await read.query<
    RelationCoverage & { refilling: string[] | null }
  >(
    "SELECT complete_from::text AS complete_from, complete_through::text AS complete_through, derived, " +
      "refilling FROM relation_coverage WHERE network_id = ?",
    [NETWORK],
  );
  if (!row) return null;
  const { refilling, ...claim } = row;
  const pending = refilling ?? [];
  const waiting =
    reach === "admin"
      ? false
      : reach === "every"
        ? pending.length > 0
        : pending.includes(reach);
  return { ...claim, derived: claim.derived === true && !waiting };
}

export function createPgRelationsStore(
  database: RelationsDatabase,
): RelationsStore {
  const { read } = database;
  const store: RelationsStore = {
    coverage: () => coverage(read, "every"),
    async account(publicKey, options) {
      if (!/^[0-9a-f]{64}$/.test(publicKey))
        throw new TypeError("Invalid native relations account");
      const family = options.family;
      if (family !== null && !RELATION_FAMILIES.includes(family))
        throw new TypeError("Invalid native relations family");
      const limit = pageLimit(options.limit);
      const cursor = before(options.before);
      // One index walk a side (the account, then the counterparty), each
      // newest first and cut at the page, merged and cut again.
      const side = (column: string) =>
        `(SELECT ${EVENT_COLUMNS}, block_number AS b, event_index AS i FROM relation_event_rows ` +
        `WHERE network_id = ? AND ${column} = decode(?, 'hex')` +
        (family === null ? "" : " AND family = ?") +
        (cursor === null ? "" : " AND (block_number, event_index) < (?, ?)") +
        " ORDER BY block_number DESC, event_index DESC LIMIT ?)";
      const values = (): unknown[] => [
        NETWORK,
        publicKey,
        ...(family === null ? [] : [family]),
        ...(cursor === null ? [] : [cursor.block, cursor.index]),
        limit,
      ];
      const rows = await read.query<
        RelationEventRow & { b: unknown; i: unknown }
      >(
        `SELECT * FROM (${side("account")} UNION ${side("counterparty")}) s ` +
          "ORDER BY b DESC, i DESC LIMIT ?",
        [...values(), ...values(), limit],
      );
      return {
        coverage: await coverage(read, family ?? "every"),
        rows: rows.map(({ b: _b, i: _i, ...row }) => row),
      };
    },
    async adminActions(options) {
      const limit = pageLimit(options.limit);
      const cursor = before(options.before);
      const netuid = options.netuid;
      if (
        netuid !== null &&
        (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
      )
        throw new TypeError("Invalid native admin actions subnet");
      const rows = await read.query<AdminActionRow>(
        `SELECT ${ACTION_COLUMNS} FROM admin_action_rows WHERE network_id = ?` +
          (netuid === null ? "" : " AND netuid = ?") +
          (cursor === null
            ? ""
            : " AND (block_number, extrinsic_index) < (?, ?)") +
          " ORDER BY block_number DESC, extrinsic_index DESC LIMIT ?",
        [
          NETWORK,
          ...(netuid === null ? [] : [netuid]),
          ...(cursor === null ? [] : [cursor.block, cursor.index]),
          limit,
        ],
      );
      return { coverage: await coverage(read, "admin"), rows };
    },
  };
  return Object.freeze(store);
}
