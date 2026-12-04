// The transfer projections' windows from the chain core's transfer spans
// (migration 0105).
//
// /chain/transfers and /chain/transfer-pairs fold a window's Transfer events.
// Read through the lanes' derived account_events table
// (src/chain-core-projection.ts), that is every account event of the window
// decompressed (a Transfer is in nearly every compressed batch) and each row
// joined to its block and both its accounts before it is counted: the 7- and
// 30-day windows ran into the 30 s statement timeout (2026-12-03).
// chain.transfer_pair_spans keeps each (sender, recipient) pair's count and
// rao per 1,000-block span, so a window is its whole spans plus the blocks
// below the first whole one (at most 999), read from the account index with
// the same fold. Every sum is over account ids, and only the rows a card
// shows are rendered as addresses.
//
// THE SAME ANSWER. Each statement's parts carry the columns, names and SQL
// types the lanes' statements return (counts bigint, a sum of counts numeric,
// times bigint, volumes float8), so a card is the card the rows give:
// tests/chain-core-transfers.test.ts holds both against one fixture. A volume
// is its rao summed exactly, then read as TAO once, where the rows sum each
// row's TAO as a float: the two agree to the float's last place or better. A
// leaderboard is ranked on ids first, every tie at its limit kept, then
// ordered by its address as the rows' statement orders it. The window starts
// at the first block produced at or after its cutoff, the bound the lanes'
// reader already puts on their statements; a group's newest reading is its
// last block's time (block times only rise).
//
// The spans answer only where they hold the window: the chain core holds its
// account events (chain.coverage), and the writer's fill has folded every
// block from its first on (the fill walks newest first, so recent windows
// answer before it is done). Otherwise these return null and the lane reads
// the rows as before.
import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import type { ChainViewsStore } from "./chain-core-read.ts";
import type { ChainNetworkId } from "./chain-network.ts";

/** Blocks per row of chain.transfer_pair_spans (migration 0105). */
export const CHAIN_CORE_TRANSFER_SPAN = 1000;

type Row = Record<string, unknown>;

/** (network x3, cutoff ms, network): the account index's floor, the block
 * the fill has still to fold down from (NULL once done), and the window's
 * first block. */
const WINDOW_SQL =
  "SELECT (SELECT complete_from FROM chain.coverage WHERE network_id = ? AND family = 'account_events') AS floor, " +
  "(SELECT pending_through FROM chain.transfer_pair_fill f WHERE f.network_id = ? " +
  "AND f.pending_through >= f.first_block) AS pending, " +
  "COALESCE((SELECT block_number FROM chain.blocks WHERE network_id = ? " +
  "AND produced_at >= to_timestamp(?::float8 / 1000) ORDER BY produced_at LIMIT 1), " +
  "(SELECT COALESCE(max(block_number) + 1, 0) FROM chain.blocks WHERE network_id = ?)) AS first_block";

/** (network, first whole span, network, first block, first whole span's first
 * block): every (sender, recipient, valued) group the window holds, its
 * transfers, its rao and its last block. */
const PAIRS_SQL =
  "WITH pairs AS (SELECT sender, recipient, valued, sum(n)::bigint AS n, sum(rao) AS rao, " +
  "max(last_block) AS last_block FROM (" +
  "SELECT s.sender, s.recipient, s.valued, s.transfers::bigint AS n, s.amount_rao AS rao, s.last_block " +
  "FROM chain.transfer_pair_spans s WHERE s.network_id = ? AND s.span >= ? " +
  "UNION ALL SELECT e.hotkey, e.coldkey, COALESCE(e.amount_rao >= 0, false), count(*), " +
  "sum(e.amount_rao)::numeric, max(e.block_number) FROM chain.account_events e " +
  "WHERE e.network_id = ? AND e.block_number >= ? AND e.block_number < ? " +
  "AND e.kind = ANY(chain.transfer_kinds()) GROUP BY 1, 2, 3) p " +
  "GROUP BY sender, recipient, valued)";

/** A block's time, as the lanes' derived tables give it. */
const TIME_OF = (block: string) =>
  "(SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) FROM chain.blocks b " +
  `WHERE b.network_id = ? AND b.block_number = ${block})`;

/** (... PAIRS_SQL's, limit, network, limit): /chain/transfers' window --
 * transferWindowSql's five statements as parts of one. Each leaderboard is
 * the rows' order (volume DESC, a NULL volume first, then the address in
 * byte order) and at most `limit` rows: rank() narrows the accounts to name
 * before the join, and row_number() over the whole order bounds what a run
 * of tied volumes returns. */
const TRANSFERS_SQL =
  PAIRS_SQL +
  ", senders AS (SELECT sender AS account, sum(n)::bigint AS n, sum(rao) AS rao FROM pairs " +
  "WHERE sender IS NOT NULL GROUP BY sender), " +
  "receivers AS (SELECT recipient AS account, sum(n)::bigint AS n, sum(rao) AS rao FROM pairs " +
  "WHERE recipient IS NOT NULL GROUP BY recipient), " +
  "ranked AS (SELECT 'sender' AS part, account, n, rao, " +
  "rank() OVER (ORDER BY rao DESC NULLS FIRST) AS place FROM senders " +
  "UNION ALL SELECT 'receiver', account, n, rao, " +
  "rank() OVER (ORDER BY rao DESC NULLS FIRST) FROM receivers), " +
  "placed AS (SELECT r.part, a.ss58, r.n, r.rao, row_number() OVER (PARTITION BY r.part " +
  'ORDER BY r.rao DESC NULLS FIRST, a.ss58 COLLATE "C") AS place ' +
  "FROM ranked r JOIN chain.accounts a ON a.account = r.account WHERE r.place <= ?) " +
  "SELECT 'total' AS part, NULL::text AS address, COALESCE(sum(n), 0)::bigint AS transfer_count, " +
  "COALESCE(sum(rao)::float8 / 1e9, 0) AS volume_tao, " +
  `${TIME_OF("(SELECT max(last_block) FROM pairs)")} AS newest_observed, ` +
  "(SELECT count(*) FROM senders) AS unique_senders, (SELECT count(*) FROM receivers) AS unique_receivers, " +
  "NULL::text AS rao FROM pairs " +
  "UNION ALL SELECT part, ss58, n, rao::float8 / 1e9, NULL, NULL, NULL, rao::text " +
  "FROM placed WHERE place <= ?";

/** (... PAIRS_SQL's, limit, limit, limit, limit, network, network, limit):
 * /chain/transfer-pairs' window -- chainTransferPairsWindowSql's three
 * statements as parts of one. A pair is a valued transfer between two
 * accounts that are not one. Each leaderboard is the rows' order (volume
 * then count, or count then volume, then sender and recipient in byte
 * order) and at most `limit` rows, as TRANSFERS_SQL bounds its own. */
const TRANSFER_PAIRS_SQL =
  PAIRS_SQL +
  ", priced AS (SELECT sender, recipient, n, rao, last_block FROM pairs " +
  "WHERE valued AND sender IS NOT NULL AND recipient IS NOT NULL AND sender <> recipient), " +
  "ranked AS (SELECT *, rank() OVER (ORDER BY rao DESC, n DESC) AS by_volume, " +
  "rank() OVER (ORDER BY n DESC, rao DESC) AS by_count FROM priced), " +
  "named AS (SELECT r.*, h.ss58 AS from_ss58, c.ss58 AS to_ss58 FROM ranked r " +
  "JOIN chain.accounts h ON h.account = r.sender JOIN chain.accounts c ON c.account = r.recipient " +
  "WHERE r.by_volume <= ? OR r.by_count <= ?), " +
  "placed AS (SELECT 'volume' AS part, n, rao, last_block, from_ss58, to_ss58, " +
  'row_number() OVER (ORDER BY rao DESC, n DESC, from_ss58 COLLATE "C", to_ss58 COLLATE "C") AS place ' +
  "FROM named WHERE by_volume <= ? " +
  "UNION ALL SELECT 'count', n, rao, last_block, from_ss58, to_ss58, " +
  'row_number() OVER (ORDER BY n DESC, rao DESC, from_ss58 COLLATE "C", to_ss58 COLLATE "C") ' +
  "FROM named WHERE by_count <= ?) " +
  "SELECT 'total' AS part, NULL::text AS from_address, NULL::text AS to_address, " +
  "COALESCE(sum(n), 0)::numeric AS total_count, NULL::bigint AS transfer_count, " +
  "COALESCE(sum(rao::float8 / 1e9), 0) AS volume_tao, " +
  "count(*) AS unique_pairs, COALESCE(max(rao)::float8 / 1e9, 0) AS top_pair_volume_tao, " +
  `${TIME_OF("(SELECT max(last_block) FROM priced)")} AS newest_observed, ` +
  "NULL::bigint AS last_block, NULL::text AS rao FROM priced " +
  "UNION ALL SELECT part, from_ss58, to_ss58, NULL, n, rao::float8 / 1e9, NULL, NULL, " +
  `${TIME_OF("placed.last_block")}, last_block, rao::text FROM placed WHERE place <= ?`;

/** A non-negative integer the driver returned (a number, a bigint, or a
 * bigint's digits), or null: an absent value is never read as zero. */
export const wholeNumber = (value: unknown): number | null => {
  if (
    typeof value !== "number" &&
    typeof value !== "bigint" &&
    typeof value !== "string"
  )
    return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

/** The window's PAIRS_SQL parameters, or null where the spans cannot answer
 * it whole. */
async function windowParams(
  store: ChainViewsStore,
  core: string,
  cutoff: number,
): Promise<unknown[] | null> {
  const [window] = await store.query<{
    floor?: unknown;
    pending?: unknown;
    first_block?: unknown;
  }>(WINDOW_SQL, [core, core, core, cutoff, core]);
  const floor = wholeNumber(window?.floor);
  const first = wholeNumber(window?.first_block);
  if (floor === null || first === null || first < floor) return null;
  if (window?.pending != null) {
    const pending = wholeNumber(window.pending);
    if (pending === null || pending >= first) return null;
  }
  const span = Math.ceil(first / CHAIN_CORE_TRANSFER_SPAN);
  return [core, span, core, first, span * CHAIN_CORE_TRANSFER_SPAN];
}

/** The lanes' order for a leaderboard: `keys` compared in turn, a NULL
 * volume first as a descending SQL sort puts it, then the addresses. */
type Key = { field: string };
function leaderboardOrder(keys: readonly Key[], addresses: readonly string[]) {
  const value = (row: Row, key: Key) =>
    row[key.field] == null ? null : BigInt(String(row[key.field]));
  return (a: Row, b: Row): number => {
    for (const key of keys) {
      const [x, y] = [value(a, key), value(b, key)];
      if (x === y) continue;
      if (x === null) return -1;
      if (y === null) return 1;
      return x > y ? -1 : 1;
    }
    for (const field of addresses) {
      const [x, y] = [String(a[field]), String(b[field])];
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  };
}

/** Byte order, as the addresses' "C" collation compares them. */
function cOrder(rows: Row[], keys: readonly Key[], addresses: string[]) {
  return [...rows].sort(leaderboardOrder(keys, addresses));
}

/** /chain/transfers' five answers for one window, each as its statement in
 * transferWindowSql returns it, or null where the spans cannot answer. */
export interface ChainCoreTransfersWindow {
  totals: Row[];
  senderCount: Row[];
  receiverCount: Row[];
  senders: Row[];
  receivers: Row[];
}

export async function loadChainCoreTransfers(
  env: unknown,
  network: ChainNetworkId,
  cutoff: number,
  limit: number,
): Promise<ChainCoreTransfersWindow | null> {
  if (!Number.isSafeInteger(cutoff) || cutoff < 0) return null;
  const store = chainViewsStore(env);
  if (!store) return null;
  const core = chainCoreNetwork(network);
  try {
    const params = await windowParams(store, core, cutoff);
    if (!params) return null;
    const parts = await store.query<Row>(TRANSFERS_SQL, [
      ...params,
      limit,
      core,
      limit,
    ]);
    const total = parts.find((row) => row.part === "total");
    if (!total) return null;
    const board = (part: string) =>
      cOrder(
        parts.filter((row) => row.part === part),
        [{ field: "rao" }],
        ["address"],
      )
        .slice(0, limit)
        .map((row) => ({
          address: row.address,
          volume_tao: row.volume_tao,
          transfer_count: row.transfer_count,
        }));
    return {
      totals: [
        {
          transfer_count: total.transfer_count,
          total_volume_tao: total.volume_tao,
          newest_observed: total.newest_observed,
        },
      ],
      senderCount: [{ unique_senders: total.unique_senders }],
      receiverCount: [{ unique_receivers: total.unique_receivers }],
      senders: board("sender"),
      receivers: board("receiver"),
    };
  } catch {
    return null;
  }
}

/** /chain/transfer-pairs' three answers for one window, each as its
 * statement in chainTransferPairsWindowSql returns it, or null where the
 * spans cannot answer. */
export interface ChainCoreTransferPairsWindow {
  totals: Row[];
  volume: Row[];
  count: Row[];
}

export async function loadChainCoreTransferPairs(
  env: unknown,
  network: ChainNetworkId,
  cutoff: number,
  limit: number,
): Promise<ChainCoreTransferPairsWindow | null> {
  if (!Number.isSafeInteger(cutoff) || cutoff < 0) return null;
  const store = chainViewsStore(env);
  if (!store) return null;
  const core = chainCoreNetwork(network);
  try {
    const params = await windowParams(store, core, cutoff);
    if (!params) return null;
    const parts = await store.query<Row>(TRANSFER_PAIRS_SQL, [
      ...params,
      limit,
      limit,
      limit,
      limit,
      core,
      core,
      limit,
    ]);
    const total = parts.find((row) => row.part === "total");
    if (!total) return null;
    const rao = { field: "rao" };
    const count = { field: "transfer_count" };
    const board = (part: string, keys: Key[]) =>
      cOrder(
        parts.filter((row) => row.part === part),
        keys,
        ["from_address", "to_address"],
      )
        .slice(0, limit)
        .map((row) => ({
          from_address: row.from_address,
          to_address: row.to_address,
          volume_tao: row.volume_tao,
          transfer_count: row.transfer_count,
          last_block: row.last_block,
          last_observed_at: row.newest_observed,
        }));
    return {
      totals: [
        {
          transfer_count: total.total_count,
          total_volume_tao: total.volume_tao,
          unique_pairs: total.unique_pairs,
          top_pair_volume_tao: total.top_pair_volume_tao,
          newest_observed: total.newest_observed,
        },
      ],
      volume: board("volume", [rao, count]),
      count: board("count", [count, rao]),
    };
  } catch {
    return null;
  }
}
