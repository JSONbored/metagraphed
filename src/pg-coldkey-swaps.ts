// PostgreSQL implementation of the coldkey-swaps store (#13166): bounded
// reads of the current rows of state.coldkey_swap_announcements,
// state.coldkey_swap_policy, state.coldkey_successors and
// state.hotkey_successors (ADR 0029 phase 5, migration 0095), the validity
// ranges the producer's complete reads of ColdkeySwapAnnouncements /
// ColdkeySwapReservedDestination / ColdkeySwapDisputes /
// ColdkeySwapV2PolicySnapshots, the two delays and the successor lineage
// keep, all watermarked under the `coldkey_swaps` observation.
//
// Two sources, each the schema's search_path: the `state` source for the
// tables, and the read-only `state_views` source for the block an
// announcement landed at (relation_event_rows). Keys cross as hex and are
// rendered as addresses here; ordering by the key is ordering by the address
// (src/state-account-keys.ts). Every captured_at is the observation's time,
// and with no observation there is no read to serve: the joins yield
// nothing, the builders' "capture has not run" decline.
//
// THE TWO KINDS OF ANNOUNCEMENT. One made by announce_coldkey_swap or its v2
// lands with a ColdkeySwapAnnounced; the destination is the reserved one the
// producer reads (ColdkeySwapReservedDestination) for a v2 announcement, and
// a legacy one keeps only the destination's hash until the swap reveals it.
// One the v1 scheduler made (ColdkeySwapScheduled, carrying the destination
// in cleartext) was carried into ColdkeySwapAnnouncements by the runtime's
// migration as the destination's Blake2-256, with no event of its own. So an
// announcement's block is its coldkey's newest ColdkeySwapAnnounced or
// ColdkeySwapScheduled, and where the producer read no destination, a
// scheduled swap's destination is served when its Blake2-256 is the
// announcement's hash -- the chain's own commitment, checked here, since SQL
// has no Blake2.
import { blake2b } from "@noble/hashes/blake2.js";
import type { ColdkeySwapsStore } from "./coldkey-swaps-store.ts";
import { finneyKeyHex, ss58FromKeyHex } from "./state-account-keys.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The hard row bound on the chain-wide pending list: the chain map holds at
 * most one in-flight announcement per announcing account, so one request
 * carries the soonest-executable swaps rather than an unbounded scan -- same
 * cap discipline as GAMMA_DEPOSITS_ROW_CAP. */
export const PENDING_COLDKEY_SWAPS_ROW_CAP = 1024;

/** The per-key lineage bound: a key appears at most once per (kind, netuid),
 * so one read is capped well above any plausible subnet count. */
export const KEY_LINEAGE_ROW_CAP = 256;

/** The only network the state schema's relations are derived for. */
const NETWORK = "finney";

const OBSERVED_AT =
  "(extract(epoch FROM o.observed_at) * 1000)::bigint::text AS captured_at";

/** The row the announcement SELECTs below produce: keys as hex. */
type AnnouncementRow = {
  coldkey: string;
  new_coldkey: string | null;
  announcement_hash: string | null;
  /** bigint block heights, crossed as text. */
  execute_at: string | null;
  disputed: boolean | null;
  disputed_at: string | null;
  policy_snapshot: boolean | null;
  /** The observation's block, crossed as text. */
  observed_block: string;
  /** The observation's epoch-ms, crossed as text. */
  captured_at: string;
};

type PolicyRow = {
  announcement_delay: string | null;
  reannouncement_delay: string | null;
  captured_at: string;
};

type SuccessorRow = {
  kind: string;
  netuid: number | null;
  successor: string | null;
  root: string | null;
  captured_at: string;
};

// ColdkeySwapDisputes holds a dispute's block, or 0 once root cleared the
// dispute but kept the record: `disputed` says which, and `disputed_at` is a
// block only when one is recorded.
const ANNOUNCEMENTS =
  "SELECT encode(a.coldkey, 'hex') AS coldkey, encode(a.new_coldkey, 'hex') AS new_coldkey, " +
  "'0x' || encode(a.announcement_hash, 'hex') AS announcement_hash, " +
  "a.execute_at::text AS execute_at, " +
  "CASE WHEN a.disputed_at IS NOT NULL THEN a.disputed_at > 0 END AS disputed, " +
  "NULLIF(a.disputed_at, 0)::text AS disputed_at, a.policy_snapshot, " +
  "o.block_number::text AS observed_block, " +
  `${OBSERVED_AT} ` +
  "FROM coldkey_swap_announcements a JOIN observations o ON o.family = 'coldkey_swaps' " +
  "WHERE a.valid_to IS NULL";

const POLICY =
  "SELECT p.announcement_delay::text AS announcement_delay, " +
  "p.reannouncement_delay::text AS reannouncement_delay, " +
  `${OBSERVED_AT} ` +
  "FROM coldkey_swap_policy p JOIN observations o ON o.family = 'coldkey_swaps' " +
  "WHERE p.valid_to IS NULL";

// HotkeySuccessor is keyed (netuid, hotkey): one key's rows across subnets.
const LINEAGE =
  "SELECT 'coldkey' AS kind, NULL::integer AS netuid, encode(c.successor, 'hex') AS successor, " +
  `encode(c.root, 'hex') AS root, ${OBSERVED_AT} ` +
  "FROM coldkey_successors c JOIN observations o ON o.family = 'coldkey_swaps' " +
  "WHERE c.coldkey = decode(?, 'hex') AND c.valid_to IS NULL " +
  "UNION ALL " +
  "SELECT 'hotkey', h.netuid, encode(h.successor, 'hex'), encode(h.root, 'hex'), " +
  "(extract(epoch FROM o.observed_at) * 1000)::bigint::text " +
  "FROM hotkey_successors h JOIN observations o ON o.family = 'coldkey_swaps' " +
  "WHERE h.hotkey = decode(?, 'hex') AND h.valid_to IS NULL " +
  `ORDER BY kind, netuid NULLS FIRST LIMIT ${KEY_LINEAGE_ROW_CAP}`;

// The newest announcement event of each coldkey a page holds -- its
// ColdkeySwapAnnounced, or the ColdkeySwapScheduled the runtime carried into
// an announcement -- read as one set: the page's coldkeys (at most
// PENDING_COLDKEY_SWAPS_ROW_CAP, the page's own bound) are one semi-join on
// relation_events_account, and DISTINCT ON keeps each coldkey's newest. A
// coldkey announces again only after the chain's reannouncement delay, so
// each holds a handful of these events. A scheduled swap's destination is
// its counterparty.
const ANNOUNCED =
  "SELECT DISTINCT ON (account) encode(account, 'hex') AS coldkey, " +
  "block_number::text AS announced_at, " +
  "CASE WHEN method = 'ColdkeySwapScheduled' THEN encode(counterparty, 'hex') END AS scheduled_to " +
  "FROM relation_event_rows " +
  "WHERE network_id = ? AND family = 'key_swap' AND pallet = 'SubtensorModule' " +
  "AND method IN ('ColdkeySwapAnnounced', 'ColdkeySwapScheduled') " +
  "AND account IN (SELECT decode(value, 'hex') FROM jsonb_array_elements_text(?::jsonb)) " +
  "ORDER BY account, block_number DESC, event_index DESC";

/** A destination the announcement's hash commits to: its key as hex when its
 * Blake2-256 is the hash, else null. */
export function committedDestination(
  destination: string | null | undefined,
  announcementHash: string | null,
): string | null {
  if (
    typeof destination !== "string" ||
    !/^[0-9a-f]{64}$/.test(destination) ||
    typeof announcementHash !== "string" ||
    !/^0x[0-9a-f]{64}$/.test(announcementHash)
  )
    return null;
  const hash = blake2b(Buffer.from(destination, "hex"), { dkLen: 32 });
  return `0x${Buffer.from(hash).toString("hex")}` === announcementHash
    ? destination
    : null;
}

/**
 * An announcement's state at the block the swaps were read at, as the chain
 * reads it: `disputed` while a dispute is recorded, `executable` once that
 * block reaches the execute block, and `pending` before. The chain stores no status of its own
 * (ColdkeySwapAnnouncements holds the execute block and the hash), so this is
 * the route's reading of those fields; null when the execute block is not
 * carried and no dispute is.
 */
export function swapStatus(
  executeAt: string | null,
  disputed: boolean | null,
  observedBlock: string | null,
): "pending" | "executable" | "disputed" | null {
  if (disputed === true) return "disputed";
  if (executeAt === null || !/^[0-9]+$/.test(executeAt)) return null;
  if (observedBlock === null || !/^[0-9]+$/.test(observedBlock)) return null;
  return BigInt(observedBlock) >= BigInt(executeAt) ? "executable" : "pending";
}

export function createPgColdkeySwapsStore(database: {
  state: { read: Query };
  views: { read: Query };
}): ColdkeySwapsStore {
  const { state, views } = database;
  // The announcement rows as the builders read them: addresses rendered, the
  // announcement block joined in, a scheduled swap's committed destination
  // where the producer read none, and the status the execute block and the
  // dispute give at the block they were read at (swapStatus).
  async function served(rows: AnnouncementRow[]) {
    if (rows.length === 0) return [];
    // At most a page's coldkeys: pending() reads PENDING_COLDKEY_SWAPS_ROW_CAP
    // rows, announcement() one.
    const coldkeys = [...new Set(rows.map((row) => row.coldkey))];
    const announced = new Map(
      (
        await views.read.query<{
          coldkey: string;
          announced_at: string | null;
          scheduled_to: string | null;
        }>(ANNOUNCED, [NETWORK, JSON.stringify(coldkeys)])
      ).map((row) => [row.coldkey, row]),
    );
    return rows.map((row) => ({
      coldkey: ss58FromKeyHex(row.coldkey) ?? "",
      new_coldkey: ss58FromKeyHex(
        row.new_coldkey ??
          committedDestination(
            announced.get(row.coldkey)?.scheduled_to,
            row.announcement_hash,
          ),
      ),
      announcement_hash: row.announcement_hash,
      announced_at: announced.get(row.coldkey)?.announced_at ?? null,
      execute_at: row.execute_at,
      disputed: row.disputed,
      disputed_at: row.disputed_at,
      policy_snapshot: row.policy_snapshot,
      status: swapStatus(row.execute_at, row.disputed, row.observed_block),
      captured_at: row.captured_at,
    }));
  }
  return {
    async pending() {
      // Soonest-executable first; an announcement without an execute block
      // sorts last rather than being dropped.
      return served(
        await state.read.query<AnnouncementRow>(
          `${ANNOUNCEMENTS} ORDER BY a.execute_at NULLS LAST, a.coldkey ` +
            `LIMIT ${PENDING_COLDKEY_SWAPS_ROW_CAP}`,
        ),
      );
    },
    async announcement(coldkey: string) {
      // Same identity bound the routes enforce; a store must not widen a
      // malformed address into a scan nothing can have asked for.
      const key = finneyKeyHex(coldkey);
      if (key === null)
        throw new TypeError("Invalid native coldkey swap identity");
      return served(
        await state.read.query<AnnouncementRow>(
          `${ANNOUNCEMENTS} AND a.coldkey = decode(?, 'hex')`,
          [key],
        ),
      );
    },
    async policy() {
      return await state.read.query<PolicyRow>(POLICY);
    },
    async lineage(key: string) {
      const hex = finneyKeyHex(key);
      if (hex === null)
        throw new TypeError("Invalid native key lineage identity");
      const rows = await state.read.query<SuccessorRow>(LINEAGE, [hex, hex]);
      return rows.map((row) => ({
        ...row,
        successor: ss58FromKeyHex(row.successor),
        root: ss58FromKeyHex(row.root),
      }));
    },
  };
}
