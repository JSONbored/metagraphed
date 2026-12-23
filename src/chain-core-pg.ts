import { decodeSs58 } from "./ss58.ts";
import { summarizeBlockEconomics } from "./block-economics.ts";
import {
  CHAIN_DETAIL_SYNC_MAX_BODY_BYTES,
  CHAIN_DETAIL_SYNC_MAX_ROWS,
} from "./sync-batch-limits.ts";
import {
  CHAIN_CORE_RECEIPT_BATCH,
  CHAIN_CORE_RECEIPT_ROWS,
  type ChainCoreReceipt,
  type ChainCoreReceiptRepair,
  type ChainCoreReceiptsPending,
} from "./chain-core-evm-receipts.ts";
import { weightSetNetuidSql } from "./weight-set-netuid.ts";
import type { ChainDetailSyncRows } from "./chain-detail-sync-payload.ts";
import {
  CHAIN_CORE_HEADER_BATCH,
  type ChainCoreHeader,
  type ChainCoreHeaderRepair,
  type ChainCoreHeadersPending,
} from "./chain-core-headers.ts";

/**
 * The chain core's writer (ADR 0029, phase 1; migration 0057).
 *
 * One chain-detail batch becomes typed rows in one transaction: accounts are
 * resolved to their surrogate id, calls and event kinds to their dimension
 * id, hashes to bytes and TAO and alpha amounts to integer rao. A re-sent
 * block changes nothing, and a block whose hash disagrees with the one
 * already held refuses the whole batch -- only finalized blocks are written,
 * so a disagreement is a defect, never a reorg to repair.
 *
 * Every value crosses as text and is cast in SQL. Rao amounts exceed
 * JavaScript's safe integers (21M TAO is 2.1e16 rao), and hex text decodes to
 * bytea the same way on every driver.
 *
 * Batches are written concurrently (the backfill's posts and the head's), and
 * each statement takes its row locks in key order, in the same sequence of
 * tables, as do the insert triggers (migration 0106): a batch that meets
 * another's uncommitted key waits for it to commit, and two batches never
 * wait on each other. A batch that makes a new chunk takes the catalogue
 * tables' locks first (chain.ensure_partitions).
 */

type Row = Record<string, unknown>;

export interface ChainCoreTransaction {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

export interface ChainCoreDatabase {
  transaction<T>(
    callback: (tx: ChainCoreTransaction) => Promise<T>,
  ): Promise<T>;
}

export interface ChainCoreWriteOutcome {
  blocks: number;
  extrinsics: number;
  events: number;
  accountEvents: number;
  accounts: number;
  coverage: { from: number; through: number } | null;
  /** Every block of the batch lay below the window the core held when the
   * batch began: history the backfill writes downward. */
  below: boolean;
}

/** The four families of one chain-detail batch, and the EVM receipts its
 * blocks carry, if any. */
export type ChainCoreRows = Pick<
  ChainDetailSyncRows,
  | "blockRows"
  | "extrinsicRows"
  | "chainEventRows"
  | "accountEventRows"
  | "evmReceiptRows"
>;

export interface ChainCoreStore {
  write(network: string, rows: ChainCoreRows): Promise<ChainCoreWriteOutcome>;
  /** Held blocks that lack an author, newest first (migration 0067). */
  headersPending?(
    network: string,
    below: number | null,
    limit: number,
  ): Promise<ChainCoreHeadersPending>;
  /** Fill held blocks' missing header fields from their re-read headers. */
  repairHeaders?(
    network: string,
    headers: readonly ChainCoreHeader[],
  ): Promise<ChainCoreHeaderRepair>;
  /** Held blocks with an EVM transaction that lacks its receipt, newest first
   * (migration 0150). */
  receiptsPending?(
    network: string,
    below: number | null,
    limit: number,
  ): Promise<ChainCoreReceiptsPending>;
  /** Fill held EVM transactions' missing receipts. */
  repairReceipts?(
    network: string,
    receipts: readonly ChainCoreReceipt[],
  ): Promise<ChainCoreReceiptRepair>;
}

/** The families a batch writes together; their coverage moves together. */
export const CHAIN_CORE_FAMILIES = Object.freeze([
  "blocks",
  "extrinsics",
  "events",
  "account_events",
] as const);

const PHASES: Readonly<Record<string, number>> = Object.freeze({
  Initialization: 0,
  ApplyExtrinsic: 1,
  Finalization: 2,
});

/** A pallet-derived account's fee and emission bookkeeping is not indexed. */
const PALLET_BOOKKEEPING = new Set(["Deposit", "Withdraw"]);
const PALLET_PREFIX = [0x6d, 0x6f, 0x64, 0x6c]; // "modl"

const RAO_DECIMAL = /^(-?)(\d+)(?:\.(\d{1,9}))?$/;

/** An exact decimal TAO (or alpha) string as integer rao text; null stays null. */
export function decimalToRao(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new TypeError("amount must be a string");
  const match = RAO_DECIMAL.exec(value);
  if (!match) throw new RangeError(`amount is not exact to the rao: ${value}`);
  const [, sign, whole, fraction = ""] = match;
  const rao = BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, "0"));
  return (sign && rao !== 0n ? -rao : rao).toString();
}

function hexBytes(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value))
    throw new TypeError("hash must be 0x + 64 hex");
  return value.slice(2).toLowerCase();
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The block's own time, from its Timestamp.set inherent, as epoch ms text. */
export function producedAtMs(extrinsics: readonly Row[]): string | null {
  const inherent = extrinsics.find(
    (row) => row.call_module === "Timestamp" && row.call_function === "set",
  );
  if (!inherent || typeof inherent.call_args !== "string") return null;
  let args: unknown;
  try {
    args = JSON.parse(inherent.call_args);
  } catch {
    return null;
  }
  if (!Array.isArray(args)) return null;
  const now = args.find(
    (arg) => arg && typeof arg === "object" && (arg as Row).name === "now",
  ) as Row | undefined;
  const value = now?.value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
    return String(value);
  if (typeof value === "string" && /^[1-9]\d{0,15}$/.test(value)) return value;
  return null;
}

interface Contiguous {
  from: number;
  through: number;
}

/**
 * Merge a batch's blocks into a family's coverage: a run that touches the
 * record extends it on either side, a run past a gap replaces it (the record
 * is the newest complete range, so it never claims across a gap), and an
 * older disconnected run leaves it alone.
 */
export function mergeCoverage(
  existing: Contiguous | null,
  blocks: readonly number[],
): Contiguous | null {
  const sorted = [...new Set(blocks)].sort((a, b) => a - b);
  let record = existing ? { ...existing } : null;
  let index = 0;
  while (index < sorted.length) {
    const start = sorted[index];
    let end = start;
    while (index + 1 < sorted.length && sorted[index + 1] === end + 1) {
      index += 1;
      end = sorted[index];
    }
    index += 1;
    if (!record) record = { from: start, through: end };
    else if (start <= record.through + 1 && end >= record.from - 1)
      record = {
        from: Math.min(record.from, start),
        through: Math.max(record.through, end),
      };
    else if (start > record.through + 1) record = { from: start, through: end };
  }
  return record;
}

/** Account ss58 -> { hex public key, pallet } for every address a batch names. */
function resolveAddresses(rows: ChainCoreRows) {
  const addresses = new Map<string, { key: string; pallet: boolean }>();
  const add = (value: unknown) => {
    if (value === null || value === undefined) return;
    if (typeof value !== "string") throw new TypeError("address must be text");
    if (addresses.has(value)) return;
    const decoded = decodeSs58(value);
    if (!decoded || decoded.publicKey.length !== 32)
      throw new TypeError(`not an SS58 account address: ${value}`);
    addresses.set(value, {
      key: hex(decoded.publicKey),
      pallet: PALLET_PREFIX.every((b, i) => decoded.publicKey[i] === b),
    });
  };
  for (const row of rows.blockRows) add(row.author);
  for (const row of rows.extrinsicRows) add(row.signer);
  for (const row of rows.accountEventRows) {
    add(row.coldkey);
    add(row.hotkey);
  }
  return addresses;
}

/**
 * Every address `addresses` names as its `chain.accounts` id, inserting the
 * ones never seen, each first seen at the lowest block that names it.
 *
 * New keys are inserted in public-key order. Two writers that insert some of
 * the same new keys each wait on the other's uncommitted row for any key they
 * share, so in batch order (A inserts x then y, B inserts y then x) they can
 * deadlock and fail both requests. In one global order the second writer only
 * waits for the first to commit. Concurrent backfill posts and the head writer
 * meet here. The conflict names no constraint, so both of an account's unique
 * keys (its public key and its ss58) are arbiters: a key two writers insert at
 * once is a skip after the wait, never a duplicate-key error on the ss58.
 */
async function accountIds(
  tx: ChainCoreTransaction,
  network: string,
  addresses: Map<string, { key: string; pallet: boolean }>,
  firstSeen: Map<string, number>,
): Promise<Map<string, number>> {
  const ss58 = [...addresses.keys()];
  const accounts = new Map<string, number>();
  if (ss58.length === 0) return accounts;
  await tx.query(
    `INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
     SELECT decode(k, 'hex'), s, ?, b FROM unnest(?::text[], ?::text[], ?::bigint[]) AS t(k, s, b)
     WHERE NOT EXISTS (SELECT FROM chain.accounts a WHERE a.ss58 = t.s)
     ORDER BY 1
     ON CONFLICT DO NOTHING`,
    [
      network,
      ss58.map((s) => addresses.get(s)!.key),
      ss58,
      ss58.map((s) => String(firstSeen.get(s))),
    ],
  );
  const held = await tx.query<{ account: string | number; ss58: string }>(
    "SELECT account, ss58 FROM chain.accounts WHERE ss58 = ANY(?::text[])",
    [ss58],
  );
  for (const row of held) accounts.set(row.ss58, Number(row.account));
  return accounts;
}

/**
 * The first block among `numbers` whose stored parent hash is not the held
 * previous block's hash, or null. Only finalized blocks are written, so a
 * link that disagrees is a defect, never a fork: the batch is refused whole.
 */
async function brokenLink(
  tx: ChainCoreTransaction,
  network: string,
  numbers: readonly number[],
): Promise<number | null> {
  const [row] = await tx.query<{ block_number: string | number }>(
    `SELECT c.block_number FROM chain.blocks c
     JOIN chain.blocks p ON p.network_id = c.network_id AND p.block_number = c.block_number - 1
     WHERE c.network_id = ? AND c.block_number = ANY(?::bigint[]) AND c.parent_hash <> p.block_hash
     ORDER BY c.block_number LIMIT 1`,
    [network, [...new Set(numbers)].map(String)],
  );
  return row ? Number(row.block_number) : null;
}

/** A block held before this batch: the extrinsics and events its row
 * declares, and those the core holds of it. */
interface HeldCounts {
  block: number;
  complete: boolean;
  declared: { extrinsics: number; events: number };
  stored: { extrinsics: number; events: number };
}

/**
 * The declared and stored counts of `numbers`, blocks held before this
 * batch. Each family is counted for those blocks alone: the range bounds the
 * chunks a read opens (TimescaleDB excludes chunks only on a constant range),
 * and the list bounds the rows it counts, so a batch whose blocks lie far
 * apart reads their rows and nothing between them.
 */
async function heldCounts(
  tx: ChainCoreTransaction,
  network: string,
  numbers: readonly number[],
): Promise<HeldCounts[]> {
  if (numbers.length === 0) return [];
  const low = String(Math.min(...numbers));
  const high = String(Math.max(...numbers));
  const held = numbers.map(String);
  const rows = await tx.query<{
    block_number: string | number;
    dx: string | number;
    de: string | number;
    complete: boolean;
    x: string | number;
    e: string | number;
  }>(
    `SELECT b.block_number, b.extrinsic_count AS dx, b.event_count AS de,
       b.economics_complete IS TRUE AS complete, COALESCE(x.c, 0) AS x, COALESCE(e.c, 0) AS e
     FROM chain.blocks b
     LEFT JOIN (SELECT block_number, count(*) AS c FROM chain.extrinsics
       WHERE network_id = ? AND block_number BETWEEN ? AND ? AND block_number = ANY(?::bigint[])
       GROUP BY 1) x ON x.block_number = b.block_number
     LEFT JOIN (SELECT block_number, count(*) AS c FROM chain.events
       WHERE network_id = ? AND block_number BETWEEN ? AND ? AND block_number = ANY(?::bigint[])
       GROUP BY 1) e ON e.block_number = b.block_number
     WHERE b.network_id = ? AND b.block_number = ANY(?::bigint[])
     ORDER BY b.block_number`,
    [network, low, high, held, network, low, high, held, network, held],
  );
  return rows.map((row) => ({
    block: Number(row.block_number),
    complete: row.complete,
    declared: { extrinsics: Number(row.dx), events: Number(row.de) },
    stored: { extrinsics: Number(row.x), events: Number(row.e) },
  }));
}

// Only a whole replay of an incomplete block takes this path. The account
// index deliberately omits keyless events (including Issued) and pallet
// bookkeeping. Reconcile the full decode before projecting that index.
async function repairEconomics(
  tx: ChainCoreTransaction,
  network: string,
  header: Row,
  extrinsics: Row[],
  events: Row[],
  accounts: Row[],
) {
  const block = String(header.block_number);
  const raw = new Map(events.map((e) => [e.event_index, e]));
  const decoded = new Map(accounts.map((a) => [a.event_index, a]));
  const xs = new Set(extrinsics.map((x) => x.extrinsic_index));
  if (
    header.extrinsic_count !== extrinsics.length ||
    header.chain_event_count !== events.length ||
    header.account_event_count !== accounts.length ||
    xs.size !== extrinsics.length ||
    raw.size !== events.length ||
    decoded.size !== accounts.length ||
    extrinsics.some((_, i) => !xs.has(i)) ||
    events.some((_, i) => !raw.has(i)) ||
    accounts.some(
      (a) =>
        raw.get(a.event_index)?.method !== a.event_kind ||
        raw.get(a.event_index)!.extrinsic_index !== a.extrinsic_index,
    ) ||
    events.some(
      (e) =>
        !decoded.has(e.event_index) &&
        ((e.pallet === "Balances" &&
          (e.method === "Transfer" || e.method === "Issued")) ||
          (e.pallet === "SubtensorModule" &&
            (e.method === "StakeAdded" || e.method === "StakeRemoved"))),
    )
  )
    throw new Error(`block ${block} has an incomplete economics replay`);

  const summary = summarizeBlockEconomics(extrinsics, accounts);
  // Match identities and arguments at every index, plus any indexed
  // contributions already held. Never replace a measured category, a
  // completed summary, fees, tips or the original observation timestamps.
  const repaired = await tx.query(
    `WITH replay AS (
       SELECT ?::text AS network, ?::bigint AS n, ?::integer AS spec, ?::integer AS ac,
         ?::bigint AS nt, ?::bigint AS sf, ?::bigint AS iss, ?::integer[] AS ids
     ), calls AS (
       SELECT * FROM unnest(?::integer[], ?::text[], ?::text[]) AS t(i, h, args)
     ), events AS (
       SELECT * FROM unnest(?::integer[], ?::text[], ?::text[], ?::text[], ?::integer[]) AS t(i, p, m, args, x)
     ), decoded AS (
       SELECT * FROM unnest(?::integer[], ?::integer[], ?::bigint[]) AS t(i, netuid, amount)
     )
     UPDATE chain.blocks b SET economics_complete = true,
       account_event_count = r.ac, native_transfer_rao = r.nt, stake_flow_rao = r.sf,
       issuance_rao = r.iss, subnet_ids = r.ids
     FROM replay r
     WHERE b.network_id = r.network AND b.block_number = r.n AND b.spec_version = r.spec
       AND b.economics_complete IS NOT TRUE
       AND (b.account_event_count IS NULL OR b.account_event_count = r.ac)
       AND (b.native_transfer_rao IS NULL OR b.native_transfer_rao = r.nt)
       AND (b.stake_flow_rao IS NULL OR b.stake_flow_rao = r.sf)
       AND (b.issuance_rao IS NULL OR b.issuance_rao = r.iss)
       AND (b.subnet_ids IS NULL OR b.subnet_ids = r.ids)
       AND NOT EXISTS (
         SELECT FROM calls c LEFT JOIN chain.extrinsics x
           ON x.network_id = r.network AND x.block_number = ? AND x.extrinsic_index = c.i
         WHERE x.extrinsic_index IS NULL OR x.extrinsic_hash IS DISTINCT FROM decode(c.h, 'hex')
           OR x.args IS DISTINCT FROM c.args::jsonb)
       AND NOT EXISTS (
         SELECT FROM events t LEFT JOIN chain.events e
           ON e.network_id = r.network AND e.block_number = ? AND e.event_index = t.i
         LEFT JOIN chain.event_kinds k ON k.kind = e.kind
         WHERE k.pallet IS DISTINCT FROM t.p OR k.name IS DISTINCT FROM t.m
           OR e.args IS DISTINCT FROM t.args::jsonb OR e.extrinsic_index IS DISTINCT FROM t.x)
       AND NOT EXISTS (
         SELECT FROM chain.account_events a LEFT JOIN decoded d ON d.i = a.event_index
         WHERE a.network_id = r.network AND a.block_number = ?
           AND (d.i IS NULL OR a.netuid IS DISTINCT FROM d.netuid OR a.amount_rao IS DISTINCT FROM d.amount))
     RETURNING b.block_number`,
    [
      network,
      block,
      String(header.spec_version),
      String(accounts.length),
      decimalToRao(summary.native_transfer_tao),
      decimalToRao(summary.stake_flow_tao),
      decimalToRao(summary.issuance_tao),
      summary.subnet_ids.map(String),
      extrinsics.map((x) => String(x.extrinsic_index)),
      extrinsics.map((x) => hexBytes(x.extrinsic_hash)),
      extrinsics.map((x) => jsonText(x.call_args)),
      events.map((e) => String(e.event_index)),
      events.map((e) => String(e.pallet)),
      events.map((e) => String(e.method)),
      events.map((e) => jsonText(e.args)),
      events.map((e) => text(e.extrinsic_index)),
      accounts.map((a) => String(a.event_index)),
      accounts.map((a) => text(a.netuid)),
      accounts.map((a) => decimalToRao(a.amount_tao)),
      block,
      block,
      block,
    ],
  );
  if (!repaired.length)
    throw new Error(`block ${block} economics replay disagrees with held data`);
}

function pairs(rows: readonly Row[], pallet: string, name: string) {
  const seen = new Map<string, [string, string]>();
  for (const row of rows) {
    const p = row[pallet];
    const n = row[name];
    if (typeof p === "string" && typeof n === "string")
      seen.set(`${p}.${n}`, [p, n]);
  }
  return [...seen.values()];
}

async function dimension(
  tx: ChainCoreTransaction,
  table: "calls" | "event_kinds",
  id: "call" | "kind",
  entries: readonly [string, string][],
): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  if (entries.length === 0) return ids;
  const pallets = entries.map(([p]) => p);
  const names = entries.map(([, n]) => n);
  await tx.query(
    // Only the missing ones: ON CONFLICT alone would draw an identity value
    // for every row it skips, and a smallint id would run out in hours. In
    // one order, so concurrent writers cannot deadlock (as accountIds).
    `INSERT INTO chain.${table} (pallet, name)
     SELECT p, n FROM unnest(?::text[], ?::text[]) AS t(p, n)
     WHERE NOT EXISTS (SELECT FROM chain.${table} d WHERE d.pallet = t.p AND d.name = t.n)
     ORDER BY 1, 2
     ON CONFLICT (pallet, name) DO NOTHING`,
    [pallets, names],
  );
  const held = await tx.query<{ id: number; pallet: string; name: string }>(
    `SELECT d.${id} AS id, d.pallet, d.name FROM chain.${table} d
     JOIN unnest(?::text[], ?::text[]) AS t(p, n) ON d.pallet = t.p AND d.name = t.n`,
    [pallets, names],
  );
  for (const row of held) ids.set(`${row.pallet}.${row.name}`, Number(row.id));
  return ids;
}

/** A nullable value as the text a SQL array element casts from. */
const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** A three-valued flag: an unknown outcome stays unknown. */
const flag = (value: unknown): boolean | null =>
  value === null || value === undefined ? null : Boolean(value);

/** Decoded arguments: the producer's JSON text, or none. */
const jsonText = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

function required<T>(map: Map<string, T>, key: string, what: string): T {
  const value = map.get(key);
  if (value === undefined) throw new Error(`unresolved ${what}: ${key}`);
  return value;
}

/**
 * The first block of the held run that ends just below `from`, or `from`
 * itself when the block below it is not held.
 *
 * Coverage is one run, so a batch past a gap replaces the record and forgets
 * every block held below the gap (mergeCoverage). Once the gap is filled, the
 * run below is found again here, so the backfill moves on from its true floor
 * instead of posting the held blocks again (on 2026-12-01 a 20-minute write
 * outage near the head moved the floor from 8,962,873 to 9,625,485, and the
 * backfill re-posted every block in between, into compressed chunks).
 *
 * A held block is a whole one: this writer is chain.blocks' only inserter, it
 * lands a block with its extrinsics, events and account events in one
 * transaction, and nothing deletes a family's rows since 0063 retired
 * retention. A family whose own window starts elsewhere is not extended. A
 * migration that drops a family's rows and clears coverage (as 0063 did)
 * deletes their blocks' rows too, or this would claim them.
 *
 * The walk reads one primary-key entry and probes the one below it per held
 * block, and only when the block below `from` is held: never on a batch at
 * the window's edge, once on the batch that closes a gap. It reaches at most
 * CHAIN_CORE_HELD_RUN_WALK blocks a batch (about a second of index reads, under
 * the coverage lock); a longer run joins over the batches after it.
 */
const CHAIN_CORE_HELD_RUN_WALK = 1_000_000;

async function heldFloor(
  tx: ChainCoreTransaction,
  network: string,
  from: number,
): Promise<number> {
  if (from <= 0) return from;
  // Every block of [lowest, from) has its predecessor held unless one is
  // found, and the block below `from` is held, so the run reaches `lowest`.
  const lowest = String(Math.max(0, from - CHAIN_CORE_HELD_RUN_WALK));
  const [held] = await tx.query<{ bottom: string | number | null }>(
    `SELECT CASE WHEN NOT EXISTS (SELECT FROM chain.blocks WHERE network_id = ? AND block_number = ?) THEN NULL
       ELSE COALESCE((SELECT b.block_number FROM chain.blocks b
         WHERE b.network_id = ? AND b.block_number >= ? AND b.block_number < ?
           AND NOT EXISTS (SELECT FROM chain.blocks p
             WHERE p.network_id = b.network_id AND p.block_number = b.block_number - 1)
         ORDER BY b.block_number DESC LIMIT 1), ?) END AS bottom`,
    [network, String(from - 1), network, lowest, String(from), lowest],
  );
  return held?.bottom === null || held?.bottom === undefined
    ? from
    : Number(held.bottom);
}

/** The part a lone block row carries when its block came in parts (its shape
 * checked by src/chain-detail-sync-payload.ts), or null. */
function partOf(
  blocks: readonly Row[],
): { index: number; count: number } | null {
  const part = blocks.length === 1 ? blocks[0].part : undefined;
  return part ? (part as { index: number; count: number }) : null;
}

/**
 * A part cannot carry the whole decode. Once all the raw rows are present,
 * account for each decoded input exactly once. The account index omits
 * pallet bookkeeping and keyless events. Deposit and Withdraw do not
 * contribute to a category. Issued and WeightsSet do, so recover those
 * fields from their raw arguments. Never treat an unexplained difference
 * from the producer's account count as an empty category.
 */
async function completePartEconomics(
  tx: ChainCoreTransaction,
  network: string,
  block: string,
) {
  // The parser sets false on part zero. Claim that pending attempt once,
  // under the block lock, in this transaction. NULL remains unavailable on
  // every reader. A late index row cannot reopen a failed proof. Recovery
  // then requires the separately checked whole decode in repairEconomics.
  // A transaction error rolls back the claim along with the last part.
  const [attempt] = await tx.query<{ calls: number; bounded: boolean }>(
    `UPDATE chain.blocks SET economics_complete = NULL
     WHERE network_id = ? AND block_number = ? AND economics_complete IS FALSE
     RETURNING extrinsic_count AS calls,
       event_count <= ? AND account_event_count + extrinsic_count::bigint <= ? AS bounded`,
    [
      network,
      block,
      2 * CHAIN_DETAIL_SYNC_MAX_ROWS,
      CHAIN_DETAIL_SYNC_MAX_ROWS,
    ],
  );
  if (!attempt) return true;
  if (!attempt.bounded) return false;

  // The final count already proved the exact number of raw events and
  // calls. Take at most one surplus account row so overflow fails the proof.
  const [proof] = await tx.query<{ ok: boolean }>(
    `WITH raw AS (
       SELECT e.event_index, e.extrinsic_index, e.kind, k.pallet, k.name
       FROM chain.events e JOIN chain.event_kinds k ON k.kind = e.kind
       WHERE e.network_id = ? AND e.block_number = ? LIMIT ?
     ), indexed AS (
       SELECT event_index, extrinsic_index, kind FROM chain.account_events
       WHERE network_id = ? AND block_number = ? LIMIT ?
     ), reconciled AS (
       SELECT count(*) FILTER (WHERE a.kind IS NOT NULL OR
         (e.pallet = 'Balances' AND e.name IN ('Deposit','Withdraw','Issued')) OR
         (e.pallet = 'SubtensorModule' AND e.name = 'WeightsSet')) AS inputs,
         count(*) FILTER (WHERE e.kind IS NULL OR
           (a.kind IS NOT NULL AND (a.kind <> e.kind OR
             a.extrinsic_index IS DISTINCT FROM e.extrinsic_index)) OR
           (a.kind IS NULL AND ((e.pallet = 'Balances' AND e.name = 'Transfer') OR
             (e.pallet = 'SubtensorModule' AND e.name IN ('StakeAdded','StakeRemoved'))))) AS missing
       FROM raw e FULL JOIN indexed a USING (event_index)
     )
     SELECT missing = 0 AND inputs = b.account_event_count AS ok
     FROM reconciled, chain.blocks b WHERE b.network_id = ? AND b.block_number = ?`,
    [
      network,
      block,
      2 * CHAIN_DETAIL_SYNC_MAX_ROWS,
      network,
      block,
      CHAIN_DETAIL_SYNC_MAX_ROWS + 1,
      network,
      block,
    ],
  );
  if (!proof.ok) return false;

  // Skip the potentially very large tail of non-contributing raw events.
  // Cast in PostgreSQL so large rao never pass through a JS number.
  const contributions = await tx.query<Row>(
    `SELECT k.name AS event_kind, a.netuid, chain.tao_text(a.amount_rao) AS amount_tao
     FROM chain.account_events a JOIN chain.event_kinds k ON k.kind = a.kind
     WHERE a.network_id = ? AND a.block_number = ?
       AND (a.netuid IS NOT NULL OR k.name IN ('Transfer','StakeAdded','StakeRemoved','Issued'))
     UNION ALL
     SELECT k.name, CASE WHEN k.name = 'WeightsSet' AND arg ~ '^[0-9]{1,5}$'
              THEN CASE WHEN arg::int <= 65535 THEN ${weightSetNetuidSql("arg::int")} END END,
            CASE WHEN k.name = 'Issued' AND arg ~ '^[0-9]{1,19}$'
              THEN CASE WHEN arg::numeric <= 9223372036854775807 THEN chain.tao_text(arg::bigint) END END
     FROM chain.events e JOIN chain.event_kinds k ON k.kind = e.kind
     CROSS JOIN LATERAL (SELECT COALESCE(e.args->'amount', e.args->'netuid', e.args->0) AS v) field
     CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(v) = 'array' THEN v->>0 ELSE v #>> '{}' END AS arg) value
     WHERE e.network_id = ? AND e.block_number = ?
       AND ((k.pallet = 'Balances' AND k.name = 'Issued') OR
            (k.pallet = 'SubtensorModule' AND k.name = 'WeightsSet'))
       AND NOT EXISTS (SELECT FROM chain.account_events a
         WHERE a.network_id = e.network_id AND a.block_number = ? AND a.event_index = e.event_index)
     LIMIT ?`,
    [network, block, network, block, block, CHAIN_DETAIL_SYNC_MAX_ROWS],
  );
  // Fees and tips use the existing SQL aggregate. Only return call arguments
  // when their combined wire size fits a single request.
  const calls = await tx.query<Row>(
    `SELECT args::text AS call_args FROM chain.extrinsics
     WHERE network_id = ? AND block_number = ?
       AND (SELECT COALESCE(sum(octet_length(args::text)), 0)
            FROM chain.extrinsics WHERE network_id = ? AND block_number = ?) <= ?
     LIMIT ?`,
    [
      network,
      block,
      network,
      block,
      CHAIN_DETAIL_SYNC_MAX_BODY_BYTES,
      attempt.calls,
    ],
  );
  if (calls.length !== Number(attempt.calls)) return false;
  const summary = summarizeBlockEconomics(calls, contributions);
  const repaired = await tx.query(
    `UPDATE chain.blocks b SET economics_complete = true,
       native_transfer_rao = v.nt, stake_flow_rao = v.sf, issuance_rao = v.iss, subnet_ids = v.ids
     FROM (SELECT ?::bigint AS nt, ?::bigint AS sf, ?::bigint AS iss, ?::integer[] AS ids) v
     WHERE b.network_id = ? AND b.block_number = ? AND b.economics_complete IS NULL
       AND (b.native_transfer_rao IS NULL OR b.native_transfer_rao = v.nt)
       AND (b.stake_flow_rao IS NULL OR b.stake_flow_rao = v.sf)
       AND (b.issuance_rao IS NULL OR b.issuance_rao = v.iss)
       AND (b.subnet_ids IS NULL OR b.subnet_ids = v.ids)
     RETURNING b.block_number`,
    [
      decimalToRao(summary.native_transfer_tao),
      decimalToRao(summary.stake_flow_tao),
      decimalToRao(summary.issuance_tao),
      summary.subnet_ids.map(String),
      network,
      block,
    ],
  );
  return repaired.length === 1;
}

/**
 * The EVM receipts of one batch into chain.evm_transactions (migration 0118):
 * each transaction's gas_used and logs_bloom, by its hash. The row is the
 * insert trigger's or the fill's, and a hash neither has reached yet (a block
 * in the fill's range) is inserted here with the position the parser checked
 * against its Executed event, which the fill then keeps. Ordered by the key,
 * as the trigger's insert is, so the two never wait on each other in a cycle.
 *
 * A core without 0118 takes no receipts rather than failing the batch, so the
 * lane may post them before the migration lands.
 */
export async function writeEvmReceipts(
  tx: ChainCoreTransaction,
  network: string,
  receipts: readonly Row[],
): Promise<number> {
  if (receipts.length === 0) return 0;
  const [table] = await tx.query<{ present: boolean }>(
    "SELECT to_regclass('chain.evm_transactions') IS NOT NULL AS present",
  );
  if (!table?.present) return 0;
  await tx.query(
    `INSERT INTO chain.evm_transactions AS x (network_id, tx_hash, block_number, event_index, gas_used, logs_bloom)
     SELECT ?, decode(h, 'hex'), n, i, g, decode(b, 'hex')
     FROM unnest(?::text[], ?::bigint[], ?::integer[], ?::bigint[], ?::text[]) AS t(h, n, i, g, b)
     ORDER BY 2
     ON CONFLICT (network_id, tx_hash) DO UPDATE
       SET gas_used = EXCLUDED.gas_used, logs_bloom = EXCLUDED.logs_bloom
       WHERE x.gas_used IS DISTINCT FROM EXCLUDED.gas_used
         OR x.logs_bloom IS DISTINCT FROM EXCLUDED.logs_bloom`,
    [
      network,
      receipts.map((row) => hexBytes(row.transaction_hash)),
      receipts.map((row) => String(row.block_number)),
      receipts.map((row) => String(row.event_index)),
      receipts.map((row) => String(row.gas_used)),
      receipts.map((row) => {
        const bloom = String(row.logs_bloom);
        if (!/^0x[0-9a-fA-F]{512}$/.test(bloom))
          throw new TypeError("logs_bloom must be 0x + 512 hex");
        return bloom.slice(2).toLowerCase();
      }),
    ],
  );
  return receipts.length;
}

export async function writeChainCoreBatch(
  tx: ChainCoreTransaction,
  network: string,
  rows: ChainCoreRows,
  log: (line: string) => void = console.log,
): Promise<ChainCoreWriteOutcome> {
  // An archive replay can still supply the executing spec for the 509
  // upgrade block. Preserve its verified post-state on a fresh import too
  // (migration 0141). Never change how the block's calls or events decode.
  const blocks = rows.blockRows.map<Row>((row) =>
    network === "finney" &&
    row.block_number === 9_750_433 &&
    row.spec_version === 508 &&
    hexBytes(row.block_hash) ===
      "bd9bc2228e256eec5071be3a1dc571fde49c36a173bfb426ed7c6421a68766bc"
      ? { ...row, spec_version: 509 }
      : row,
  );
  if (blocks.length === 0)
    return {
      blocks: 0,
      extrinsics: 0,
      events: 0,
      accountEvents: 0,
      accounts: 0,
      coverage: null,
      below: false,
    };
  const numbers = blocks.map((row) => Number(row.block_number));
  const first = Math.min(...numbers);
  const last = Math.max(...numbers);
  await tx.query("SELECT chain.ensure_partitions(?, ?, ?)", [
    network,
    String(first),
    String(last),
  ]);

  // A batch wholly below the window is the backfill's: it commits without
  // waiting for its WAL to reach the volume. The production volume is
  // replicated network block storage whose writes take about 40 ms, so a
  // synchronous commit is most of a small batch's time. A crash can lose such a commit, and the batch's coverage
  // with it in the same transaction, so the window never claims a block it
  // lost and the producer posts it again from the window's floor.
  const [window] = await tx.query<{ complete_from: string | number }>(
    "SELECT complete_from FROM chain.coverage WHERE network_id = ? AND family = 'blocks'",
    [network],
  );
  const below = window !== undefined && last < Number(window.complete_from);
  if (below) await tx.query("SET LOCAL synchronous_commit = off");

  // A block in parts lands its row with part 0 (extrinsic 0 among its rows,
  // so the block's time); a later part adds rows to a block already held.
  const part = partOf(blocks);
  if (part) {
    const [held] = await tx.query<{ same: boolean }>(
      `SELECT extrinsic_count = ? AND event_count = ? AND account_event_count = ?
         AND spec_version = ? AS same
       FROM chain.blocks WHERE network_id = ? AND block_number = ?`,
      [
        blocks[0].extrinsic_count,
        blocks[0].chain_event_count,
        blocks[0].account_event_count,
        blocks[0].spec_version,
        network,
        String(first),
      ],
    );
    if (!held && part.index > 0)
      throw new Error(
        `block ${first}'s part ${part.index} arrived before its part 0`,
      );
    if (held && !held.same)
      throw new Error(`block ${first}'s part declarations disagree`);
  }

  // Accounts, each first seen at the lowest block that names it.
  const addresses = resolveAddresses(rows);
  const firstSeen = new Map<string, number>();
  const see = (value: unknown, block: unknown) => {
    if (typeof value !== "string") return;
    const at = Number(block);
    firstSeen.set(value, Math.min(at, firstSeen.get(value) ?? at));
  };
  for (const row of blocks) see(row.author, row.block_number);
  for (const row of rows.extrinsicRows) see(row.signer, row.block_number);
  for (const row of rows.accountEventRows) {
    see(row.coldkey, row.block_number);
    see(row.hotkey, row.block_number);
  }
  const ss58 = [...addresses.keys()];
  const accounts = await accountIds(tx, network, addresses, firstSeen);
  const account = (value: unknown) =>
    typeof value === "string" ? required(accounts, value, "account") : null;

  // Dimensions.
  const calls = await dimension(
    tx,
    "calls",
    "call",
    pairs(rows.extrinsicRows, "call_module", "call_function"),
  );
  const kinds = await dimension(
    tx,
    "event_kinds",
    "kind",
    pairs(rows.chainEventRows, "pallet", "method"),
  );
  const callOf = (row: Row) =>
    typeof row.call_module === "string" && typeof row.call_function === "string"
      ? required(calls, `${row.call_module}.${row.call_function}`, "call")
      : null;

  // Blocks, with the per-block facts the rows below total to.
  const extrinsicsByBlock = new Map<number, Row[]>();
  for (const row of rows.extrinsicRows) {
    const at = Number(row.block_number);
    extrinsicsByBlock.set(at, [...(extrinsicsByBlock.get(at) ?? []), row]);
  }
  const eventCount = new Map<number, number>();
  for (const row of rows.chainEventRows) {
    const at = Number(row.block_number);
    eventCount.set(at, (eventCount.get(at) ?? 0) + 1);
  }
  const total = (list: readonly Row[], key: string) =>
    list
      .reduce((sum, row) => sum + BigInt(decimalToRao(row[key]) ?? "0"), 0n)
      .toString();
  const blockHashes = blocks.map((row) => hexBytes(row.block_hash));
  const of = (row: Row) =>
    extrinsicsByBlock.get(Number(row.block_number)) ?? [];
  // A re-sent block keeps its row and can fill missing header fields or a
  // missing summary below. A block held under another hash keeps its row,
  // and the check below refuses the batch. DO NOTHING names no constraint, so
  // every unique key is its arbiter: a block two batches insert at once (its
  // number and its hash both unique) is a wait on the first, never a
  // duplicate-key error on the hash.
  const parentHashes = blocks.map((row) => hexBytes(row.parent_hash));
  const authors = blocks.map((row) => text(account(row.author)));
  const inserted = await tx.query<{ block_number: string | number }>(
    `INSERT INTO chain.blocks AS held (network_id, block_number, block_hash, spec_version, produced_at,
       extrinsic_count, event_count, fee_rao, tip_rao, observed_at, account_event_count,
       native_transfer_rao, stake_flow_rao, issuance_rao, subnet_ids, economics_complete, synced_at,
       parent_hash, author)
     SELECT ?, n, decode(h, 'hex'), v, to_timestamp(p::numeric / 1000), x, e, f, tp, to_timestamp(o::numeric / 1000),
       ae, nt, sf, iss, CASE WHEN s IS NULL THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(s::jsonb)::integer) END,
       ec, to_timestamp(sy::numeric / 1000), decode(ph, 'hex'), au
     FROM unnest(?::bigint[], ?::text[], ?::integer[], ?::bigint[], ?::integer[], ?::integer[],
       ?::bigint[], ?::bigint[], ?::bigint[], ?::integer[], ?::bigint[], ?::bigint[], ?::bigint[], ?::text[],
       ?::boolean[], ?::bigint[], ?::text[], ?::bigint[]) AS t(n, h, v, p, x, e, f, tp, o, ae, nt, sf, iss, s, ec, sy, ph, au)
     ORDER BY n
     ON CONFLICT DO NOTHING
     RETURNING block_number`,
    [
      network,
      numbers.map(String),
      blockHashes,
      blocks.map((row) => String(row.spec_version)),
      blocks.map((row) => producedAtMs(of(row))),
      blocks.map((row) => String(part ? row.extrinsic_count : of(row).length)),
      blocks.map((row) =>
        String(
          part
            ? row.chain_event_count
            : (eventCount.get(Number(row.block_number)) ?? 0),
        ),
      ),
      blocks.map((row) => total(of(row), "fee_tao")),
      blocks.map((row) => total(of(row), "tip_tao")),
      blocks.map((row) => String(row.observed_at)),
      // The economics the sync parser summarised from the whole batch
      // (block-economics.ts): null for a category it could not complete.
      blocks.map((row) => text(row.account_event_count)),
      blocks.map((row) => decimalToRao(row.native_transfer_tao)),
      blocks.map((row) => decimalToRao(row.stake_flow_tao)),
      blocks.map((row) => decimalToRao(row.issuance_tao)),
      blocks.map((row) => jsonText(row.subnet_ids)),
      blocks.map((row) => flag(row.economics_complete)),
      blocks.map((row) => text(row.synced_at)),
      parentHashes,
      authors,
    ],
  );
  // Each block as held: refused if under another hash, or if its hash is
  // held at another number (the insert skipped it, so it is not held).
  const unheld = await tx.query<{
    block_number: string | number;
    held: string | null;
  }>(
    `SELECT t.n AS block_number, encode(b.block_hash, 'hex') AS held
     FROM unnest(?::bigint[], ?::text[]) AS t(n, h)
     LEFT JOIN chain.blocks b ON b.network_id = ? AND b.block_number = t.n
     WHERE b.block_hash IS DISTINCT FROM decode(t.h, 'hex')
     ORDER BY t.n LIMIT 1`,
    [numbers.map(String), blockHashes, network],
  );
  if (unheld.length > 0)
    throw new Error(
      unheld[0].held === null
        ? `block ${unheld[0].block_number}'s hash is already held at another block`
        : `block ${unheld[0].block_number} is already held with a different hash`,
    );
  // A re-sent block's missing header fields, its row locked in block order.
  await tx.query(
    `UPDATE chain.blocks AS held
     SET parent_hash = COALESCE(held.parent_hash, t.ph), author = COALESCE(held.author, t.au)
     FROM (SELECT b.block_number, decode(x.ph, 'hex') AS ph, x.au
       FROM unnest(?::bigint[], ?::text[], ?::bigint[]) AS x(n, ph, au)
       JOIN chain.blocks b ON b.network_id = ? AND b.block_number = x.n
       WHERE (b.parent_hash IS NULL AND x.ph IS NOT NULL) OR (b.author IS NULL AND x.au IS NOT NULL)
       ORDER BY b.block_number
       FOR UPDATE OF b) t
     WHERE held.network_id = ? AND held.block_number = t.block_number`,
    [numbers.map(String), parentHashes, authors, network, network],
  );
  // Each block's link to the one before it, and the next block's to it.
  const broken = await brokenLink(tx, network, [
    ...numbers,
    ...numbers.map((n) => n + 1),
  ]);
  if (broken !== null)
    throw new Error(
      `block ${broken}'s parent hash is not block ${broken - 1}'s hash`,
    );

  // A block this batch did not insert was held before it. One held whole
  // takes none of its extrinsics or events again, and of its account events
  // only those the core lacks: re-posted held blocks (the chain-repost lane)
  // otherwise send every row back through ON CONFLICT, which on a compressed
  // chunk decompresses each batch it checks (4.5-11 s chain.events writes on
  // 2026-12-03, one a re-posted block).
  //
  // Whole means the core holds every extrinsic and event the block's row
  // declares, and this batch carries exactly as many: a block's counts are a
  // chain fact, so a difference means the held copy or this decode is wrong,
  // and the writer picks neither. Such a block takes every row through
  // ON CONFLICT as before, and one line names it with both counts. A block
  // in parts carries a part of its rows, and always takes them so.
  const fresh = new Set(inserted.map((row) => Number(row.block_number)));
  const whole = new Set<number>();
  if (!part)
    for (const held of await heldCounts(
      tx,
      network,
      numbers.filter((n) => !fresh.has(n)),
    )) {
      const incoming = {
        extrinsics: extrinsicsByBlock.get(held.block)?.length ?? 0,
        events: eventCount.get(held.block) ?? 0,
      };
      const same = (a: typeof incoming, b: typeof incoming) =>
        a.extrinsics === b.extrinsics && a.events === b.events;
      if (same(held.stored, held.declared) && same(incoming, held.stored)) {
        whole.add(held.block);
        if (!held.complete) {
          const matches = (r: Row) => r.block_number === held.block;
          const header = blocks.find(matches)!;
          if (header.economics_complete === 1)
            await repairEconomics(
              tx,
              network,
              header,
              of(header),
              rows.chainEventRows.filter(matches),
              rows.accountEventRows.filter(matches),
            );
        }
      } else
        log(
          JSON.stringify({
            event: "chain-core-held-block-mismatch",
            network,
            block: held.block,
            declared: held.declared,
            stored: held.stored,
            incoming,
          }),
        );
    }
  const unwritten = (row: Row) => !whole.has(Number(row.block_number));

  // Extrinsics.
  const xt = rows.extrinsicRows.filter(unwritten);
  if (xt.length > 0)
    await tx.query(
      `INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index, extrinsic_hash, signer,
         call, success, fee_rao, tip_rao, args)
       SELECT ?, n, i, decode(h, 'hex'), s, c, ok, f, tp, a::jsonb
       FROM unnest(?::bigint[], ?::integer[], ?::text[], ?::bigint[], ?::smallint[], ?::boolean[],
         ?::bigint[], ?::bigint[], ?::text[]) AS t(n, i, h, s, c, ok, f, tp, a)
       ORDER BY n, i
       ON CONFLICT DO NOTHING`,
      [
        network,
        xt.map((row) => String(row.block_number)),
        xt.map((row) => String(row.extrinsic_index)),
        xt.map((row) => hexBytes(row.extrinsic_hash)),
        xt.map((row) => text(account(row.signer))),
        xt.map((row) => text(callOf(row))),
        xt.map((row) => flag(row.success)),
        xt.map((row) => decimalToRao(row.fee_tao)),
        xt.map((row) => decimalToRao(row.tip_tao)),
        xt.map((row) => jsonText(row.call_args)),
      ],
    );

  // A held extrinsic whose signer was stored null takes the signer a re-post
  // carries. A post-quantum account signs with a MultiAddress::Raw address
  // (a hashed-account authorization led by its AccountId32), which the
  // producer read as no signer until it read the authorization, so those
  // extrinsics were written unsigned. The insert above keeps a held row
  // (DO NOTHING) and passes a whole block by, so the fill is its own
  // statement, over rows a re-post sends for blocks it did not insert. It
  // keeps every derivation of a signer whole, as an insert's triggers would:
  // the signer index (0064), and the day's signed count and distinct signers
  // (0119) where the day fill has already folded the block; a block that
  // fill has still to reach is counted from the table when it does, and its
  // record is held so no slice passes the block between the two. A stored
  // signer is never replaced: a different one is logged.
  const refill = rows.extrinsicRows.filter(
    (row) =>
      !fresh.has(Number(row.block_number)) && typeof row.signer === "string",
  );
  if (refill.length > 0) {
    const span = refill.map((row) => Number(row.block_number));
    const low = String(Math.min(...span));
    const high = String(Math.max(...span));
    const incoming = new Map(
      refill.map((row) => [
        `${Number(row.block_number)}:${Number(row.extrinsic_index)}`,
        String(account(row.signer)),
      ]),
    );
    const held = await tx.query<{
      block_number: string | number;
      extrinsic_index: string | number;
      signer: string | number | null;
    }>(
      `SELECT x.block_number, x.extrinsic_index, x.signer FROM chain.extrinsics x
       JOIN unnest(?::bigint[], ?::integer[]) AS t(n, i) ON x.block_number = t.n AND x.extrinsic_index = t.i
       WHERE x.network_id = ? AND x.block_number BETWEEN ? AND ?`,
      [
        refill.map((row) => String(row.block_number)),
        refill.map((row) => String(row.extrinsic_index)),
        network,
        low,
        high,
      ],
    );
    const unsigned: [number, number, string][] = [];
    let differing = 0;
    for (const row of held) {
      const key = `${Number(row.block_number)}:${Number(row.extrinsic_index)}`;
      const signer = incoming.get(key)!;
      if (row.signer === null)
        unsigned.push([
          Number(row.block_number),
          Number(row.extrinsic_index),
          signer,
        ]);
      else if (String(row.signer) !== signer) differing += 1;
    }
    if (unsigned.length > 0) {
      await tx.query(
        `SELECT FROM chain.extrinsic_day_fill
         WHERE network_id = ? AND pending_through >= first_block FOR SHARE`,
        [network],
      );
      await tx.query(
        `WITH incoming AS (
           SELECT n, i, s FROM unnest(?::bigint[], ?::integer[], ?::bigint[]) AS t(n, i, s)
         ), filled AS (
           UPDATE chain.extrinsics x SET signer = incoming.s FROM incoming
           WHERE x.network_id = ? AND x.block_number BETWEEN ? AND ?
             AND x.block_number = incoming.n AND x.extrinsic_index = incoming.i AND x.signer IS NULL
           RETURNING x.network_id, x.block_number, x.extrinsic_index, x.signer
         ), keyed AS (
           INSERT INTO chain.extrinsic_signers (network_id, signer, block_number, extrinsic_index)
           SELECT network_id, signer, block_number, extrinsic_index FROM filled
           ORDER BY 1, 2, 3, 4
           ON CONFLICT DO NOTHING
         ), counted AS (
           SELECT f.network_id, f.signer,
             (chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) / 86400000)::integer AS day
           FROM filled f
           JOIN chain.blocks b ON b.network_id = f.network_id AND b.block_number = f.block_number
           WHERE NOT EXISTS (SELECT FROM chain.extrinsic_day_fill d
             WHERE d.network_id = f.network_id AND d.pending_through >= d.first_block
               AND f.block_number BETWEEN d.first_block AND d.pending_through)
         ), signer_days AS (
           INSERT INTO chain.extrinsic_signer_days (network_id, day, signer)
           SELECT DISTINCT network_id, day, signer FROM counted
           ORDER BY 1, 2, 3
           ON CONFLICT DO NOTHING
         )
         UPDATE chain.extrinsic_days t SET signed = t.signed + c.n
         FROM (SELECT network_id, day, count(*) AS n FROM counted GROUP BY 1, 2) c
         WHERE t.network_id = c.network_id AND t.day = c.day`,
        [
          unsigned.map(([n]) => String(n)),
          unsigned.map(([, i]) => String(i)),
          unsigned.map(([, , signer]) => signer),
          network,
          low,
          high,
        ],
      );
    }
    if (unsigned.length > 0 || differing > 0)
      log(
        JSON.stringify({
          event: "chain-core-held-signers",
          network,
          from: Number(low),
          through: Number(high),
          filled: unsigned.length,
          differing,
        }),
      );
  }

  // Events, and the kind each account event inherits from its own event
  // (a held block's too: its account events are written below).
  const ev = rows.chainEventRows.filter(unwritten);
  const eventKind = new Map<string, number>();
  for (const row of rows.chainEventRows)
    eventKind.set(
      `${row.block_number}:${row.event_index}`,
      required(kinds, `${row.pallet}.${row.method}`, "event kind"),
    );
  const phase = (value: unknown) => {
    const known = PHASES[String(value)];
    if (known === undefined)
      throw new TypeError(`unknown phase: ${String(value)}`);
    return String(known);
  };
  if (ev.length > 0)
    await tx.query(
      `INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args)
       SELECT ?, n, i, k, ph, x, a::jsonb
       FROM unnest(?::bigint[], ?::integer[], ?::smallint[], ?::smallint[], ?::integer[], ?::text[])
         AS t(n, i, k, ph, x, a)
       ORDER BY n, i
       ON CONFLICT DO NOTHING`,
      [
        network,
        ev.map((row) => String(row.block_number)),
        ev.map((row) => String(row.event_index)),
        ev.map((row) =>
          String(eventKind.get(`${row.block_number}:${row.event_index}`)),
        ),
        ev.map((row) => phase(row.phase)),
        ev.map((row) => text(row.extrinsic_index)),
        ev.map((row) => jsonText(row.args)),
      ],
    );

  // After the events, whose insert trigger has indexed this batch's hashes.
  // A held block's too: the chain-repost lane is how a block written before
  // its receipts were read gets them.
  await writeEvmReceipts(tx, network, rows.evmReceiptRows ?? []);

  // The account index: rows that name an account, without pallet accounts'
  // fee and emission bookkeeping.
  const indexed = rows.accountEventRows.filter((row) => {
    const keys = [row.coldkey, row.hotkey].filter(
      (value): value is string => typeof value === "string",
    );
    if (keys.length === 0) return false;
    return !(
      PALLET_BOOKKEEPING.has(String(row.event_kind)) &&
      keys.every((value) => addresses.get(value)!.pallet)
    );
  });
  // A whole block's account events the core already holds.
  const heldKeys = new Set<string>();
  if (whole.size > 0) {
    const held = [...whole];
    for (const row of await tx.query<{
      block_number: string | number;
      event_index: string | number;
    }>(
      `SELECT block_number, event_index FROM chain.account_events
       WHERE network_id = ? AND block_number BETWEEN ? AND ? AND block_number = ANY(?::bigint[])`,
      [
        network,
        String(Math.min(...held)),
        String(Math.max(...held)),
        held.map(String),
      ],
    ))
      heldKeys.add(`${Number(row.block_number)}:${Number(row.event_index)}`);
  }
  const lacking = indexed.filter(
    (row) =>
      !heldKeys.has(`${Number(row.block_number)}:${Number(row.event_index)}`),
  );
  if (lacking.length > 0)
    await tx.query(
      `INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
         coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
       SELECT ?, n, i, x, k, c, h, s, u, a, al
       FROM unnest(?::bigint[], ?::integer[], ?::integer[], ?::smallint[], ?::bigint[], ?::bigint[],
         ?::integer[], ?::integer[], ?::bigint[], ?::bigint[]) AS t(n, i, x, k, c, h, s, u, a, al)
       ORDER BY n, i
       ON CONFLICT DO NOTHING`,
      [
        network,
        lacking.map((row) => String(row.block_number)),
        lacking.map((row) => String(row.event_index)),
        lacking.map((row) => text(row.extrinsic_index)),
        lacking.map((row) =>
          String(
            required(
              eventKind,
              `${row.block_number}:${row.event_index}`,
              "account event's chain event",
            ),
          ),
        ),
        lacking.map((row) => text(account(row.coldkey))),
        lacking.map((row) => text(account(row.hotkey))),
        lacking.map((row) => text(row.netuid)),
        lacking.map((row) => text(row.uid)),
        lacking.map((row) => decimalToRao(row.amount_tao)),
        lacking.map((row) => decimalToRao(row.alpha_amount)),
      ],
    );

  // A block in parts is claimed by its last part, once every extrinsic and
  // event the parts declared is held; until then it stays below the window,
  // where no read answers from the core.
  if (part && part.index < part.count - 1)
    return {
      blocks: blocks.length,
      extrinsics: rows.extrinsicRows.length,
      events: rows.chainEventRows.length,
      accountEvents: indexed.length,
      accounts: ss58.length,
      coverage: null,
      below,
    };
  if (part) {
    const [held] = await tx.query<{
      extrinsics: string | number;
      events: string | number;
      x: string | number;
      e: string | number;
      complete: boolean;
      dense: boolean;
    }>(
      `SELECT x.n AS extrinsics, e.n AS events,
         x.n = x.last_index + 1 AND e.n = e.last_index + 1 AS dense,
         b.extrinsic_count AS x, b.event_count AS e, b.economics_complete IS TRUE AS complete
       FROM chain.blocks b
       CROSS JOIN (SELECT count(*) AS n, COALESCE(max(extrinsic_index), -1) AS last_index
         FROM chain.extrinsics WHERE network_id = ? AND block_number = ?) x
       CROSS JOIN (SELECT count(*) AS n, COALESCE(max(event_index), -1) AS last_index
         FROM chain.events WHERE network_id = ? AND block_number = ?) e
       WHERE b.network_id = ? AND b.block_number = ?`,
      [network, String(first), network, String(first), network, String(first)],
    );
    // The block's row is held: this batch upserted it above.
    const { extrinsics, events, x, e } = held!;
    if (
      Number(extrinsics) !== Number(x) ||
      Number(events) !== Number(e) ||
      !held.dense
    )
      throw new Error(
        `block ${first} holds ${extrinsics} of ${x} extrinsics and ${events} of ${e} events: its parts are sent again from part 0`,
      );
    if (
      !held.complete &&
      !(await completePartEconomics(tx, network, String(first)))
    )
      log(
        JSON.stringify({
          event: "chain-core-incomplete-part-economics",
          network,
          block: first,
        }),
      );
    // Its fees and tips, totalled as a whole batch's are, from every part.
    await tx.query(
      `UPDATE chain.blocks b SET fee_rao = t.f, tip_rao = t.tp
       FROM (SELECT COALESCE(sum(fee_rao), 0) AS f, COALESCE(sum(tip_rao), 0) AS tp
         FROM chain.extrinsics WHERE network_id = ? AND block_number = ?) t
       WHERE b.network_id = ? AND b.block_number = ?`,
      [network, String(first), network, String(first)],
    );
  }

  // Coverage: the newest contiguous range each family holds completely.
  const held = await tx.query<{
    family: string;
    complete_from: string | number;
    complete_through: string | number;
  }>(
    `SELECT family, complete_from, complete_through FROM chain.coverage
     WHERE network_id = ? ORDER BY family FOR UPDATE`,
    [network],
  );
  const existing = new Map(
    held.map((row) => [
      row.family,
      {
        from: Number(row.complete_from),
        through: Number(row.complete_through),
      },
    ]),
  );
  const merge = mergeCoverage(existing.get("blocks") ?? null, numbers)!;
  // The run held below a gap this batch closed joins the window.
  const coverage = {
    from: await heldFloor(tx, network, merge.from),
    through: merge.through,
  };
  for (const family of CHAIN_CORE_FAMILIES) {
    // Retention moves a family's start on its own; a batch extends each, and
    // a family whose window starts where the blocks' did reaches as far down.
    const own =
      family === "blocks"
        ? merge
        : mergeCoverage(existing.get(family) ?? null, numbers)!;
    const merged =
      own.from === merge.from ? { ...own, from: coverage.from } : own;
    await tx.query(
      `INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (network_id, family) DO UPDATE
       SET complete_from = excluded.complete_from, complete_through = excluded.complete_through,
         updated_at = transaction_timestamp()`,
      [network, family, String(merged.from), String(merged.through)],
    );
  }

  return {
    blocks: blocks.length,
    extrinsics: rows.extrinsicRows.length,
    events: rows.chainEventRows.length,
    accountEvents: indexed.length,
    accounts: ss58.length,
    coverage,
    below,
  };
}

/** The most blocks one pending read walks: a page's cost is bounded by this
 * many index entries whatever the share of them already repaired. */
export const CHAIN_CORE_HEADER_SCAN_BLOCKS = 50_000;

/**
 * A page of held blocks without an author, newest first, from blocks below
 * `below` (the newest held block when null) down at most
 * CHAIN_CORE_HEADER_SCAN_BLOCKS. Genesis has no Aura slot and is never
 * pending. `next` continues below this page, and is null once the walk has
 * passed the lowest block the core holds.
 */
export async function chainCoreHeadersPending(
  tx: ChainCoreTransaction,
  network: string,
  below: number | null,
  limit: number,
): Promise<ChainCoreHeadersPending> {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > CHAIN_CORE_HEADER_BATCH
  )
    throw new RangeError("header page size out of range");
  const [held] = await tx.query<{ low: unknown; high: unknown }>(
    `SELECT (SELECT min(block_number) FROM chain.blocks WHERE network_id = ?) AS low,
       (SELECT max(block_number) FROM chain.blocks WHERE network_id = ?) AS high`,
    [network, network],
  );
  if (held?.low == null || held.high == null) return { blocks: [], next: null };
  const low = Number(held.low);
  const top = Math.min(below ?? Number(held.high) + 1, Number(held.high) + 1);
  const floor = Math.max(low, top - CHAIN_CORE_HEADER_SCAN_BLOCKS, 1);
  if (top <= floor) return { blocks: [], next: null };
  const rows = await tx.query<{ block_number: unknown; block_hash: string }>(
    `SELECT block_number, '0x' || encode(block_hash, 'hex') AS block_hash FROM chain.blocks
     WHERE network_id = ? AND block_number >= ? AND block_number < ? AND author IS NULL
     ORDER BY block_number DESC LIMIT ?`,
    [network, floor, top, limit],
  );
  const blocks = rows.map((row) => ({
    block_number: Number(row.block_number),
    block_hash: row.block_hash,
  }));
  const next =
    blocks.length === limit ? blocks[blocks.length - 1]!.block_number : floor;
  return { blocks, next: next > Math.max(low, 1) ? next : null };
}

/**
 * Fill the missing parent hash and author of held blocks from their re-read
 * headers, in one transaction. A field already held is never rewritten. The
 * request is refused whole when a posted block is held under another hash,
 * when its parent hash disagrees with the one held or with the held previous
 * block's hash, or when its author disagrees with the one held: the core
 * holds finalized blocks only, so each is a defect to look at, never a fork.
 * A block the core does not hold is left for the writer.
 */
export async function repairChainCoreHeaders(
  tx: ChainCoreTransaction,
  network: string,
  headers: readonly ChainCoreHeader[],
): Promise<ChainCoreHeaderRepair> {
  if (headers.length === 0) return { repaired: 0, unheld: 0 };
  if (headers.length > CHAIN_CORE_HEADER_BATCH)
    throw new RangeError("too many headers in one repair");
  const addresses = resolveAddresses({
    blockRows: headers.map((header) => ({ ...header })),
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  });
  const firstSeen = new Map<string, number>();
  for (const header of headers)
    if (header.author !== null)
      firstSeen.set(
        header.author,
        Math.min(
          header.block_number,
          firstSeen.get(header.author) ?? header.block_number,
        ),
      );
  const accounts = await accountIds(tx, network, addresses, firstSeen);
  const numbers = headers.map((header) => String(header.block_number));
  const hashes = headers.map((header) => hexBytes(header.block_hash));
  const parents = headers.map((header) => hexBytes(header.parent_hash));
  const authors = headers.map((header) =>
    header.author === null
      ? null
      : String(required(accounts, header.author, "account")),
  );
  const [conflict] = await tx.query<{ block_number: unknown; reason: string }>(
    `SELECT t.n AS block_number,
       CASE WHEN b.block_hash <> decode(t.h, 'hex') THEN 'is held with a different hash'
         WHEN b.parent_hash <> decode(t.p, 'hex') THEN 'is held with a different parent hash'
         WHEN p.block_hash <> decode(t.p, 'hex') THEN 'names a parent other than the held previous block'
         ELSE 'is held with a different author' END AS reason
     FROM unnest(?::bigint[], ?::text[], ?::text[], ?::bigint[]) AS t(n, h, p, a)
     JOIN chain.blocks b ON b.network_id = ? AND b.block_number = t.n
     LEFT JOIN chain.blocks p ON p.network_id = b.network_id AND p.block_number = t.n - 1
     WHERE b.block_hash <> decode(t.h, 'hex') OR b.parent_hash <> decode(t.p, 'hex')
       OR p.block_hash <> decode(t.p, 'hex') OR b.author <> t.a
     ORDER BY t.n LIMIT 1`,
    [numbers, hashes, parents, authors, network],
  );
  if (conflict)
    throw new Error(
      `block ${String(conflict.block_number)} ${conflict.reason}`,
    );
  const repaired = await tx.query<{ block_number: unknown }>(
    `UPDATE chain.blocks b
     SET parent_hash = COALESCE(b.parent_hash, decode(t.p, 'hex')), author = COALESCE(b.author, t.a)
     FROM unnest(?::bigint[], ?::text[], ?::text[], ?::bigint[]) AS t(n, h, p, a)
     WHERE b.network_id = ? AND b.block_number = t.n AND b.block_hash = decode(t.h, 'hex')
       AND (b.parent_hash IS NULL OR (b.author IS NULL AND t.a IS NOT NULL))
     RETURNING b.block_number`,
    [numbers, hashes, parents, authors, network],
  );
  const [held] = await tx.query<{ n: unknown }>(
    "SELECT count(*)::integer AS n FROM chain.blocks WHERE network_id = ? AND block_number = ANY(?::bigint[])",
    [network, numbers],
  );
  return {
    repaired: repaired.length,
    unheld: new Set(numbers).size - Number(held!.n),
  };
}

/**
 * A page of held blocks with an EVM transaction whose receipt is unread,
 * newest first, from blocks below `below` (every held block when null). Each
 * block names all of its EVM transactions in event order, since its receipts
 * pair with them by position. `next` continues below this page, and is null
 * once no older block lacks a receipt. The page reads migration 0150's index
 * of the unread rows alone, so it stays as short as what is left to fill.
 */
export async function chainCoreReceiptsPending(
  tx: ChainCoreTransaction,
  network: string,
  below: number | null,
  limit: number,
): Promise<ChainCoreReceiptsPending> {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > CHAIN_CORE_RECEIPT_BATCH
  )
    throw new RangeError("receipt page size out of range");
  const pending = await tx.query<{ block_number: unknown }>(
    `SELECT DISTINCT x.block_number FROM chain.evm_transactions x
     WHERE x.network_id = ? AND x.gas_used IS NULL AND x.block_number < ?
     ORDER BY x.block_number DESC LIMIT ?`,
    [network, String(below ?? Number.MAX_SAFE_INTEGER), limit],
  );
  if (pending.length === 0) return { blocks: [], next: null };
  const numbers = pending.map((row) => String(row.block_number));
  const oldest = numbers.at(-1)!;
  const newest = numbers[0]!;
  // A block's transactions are its Executed events: read from the events, by
  // kind within the page's own range, so one whose hash no index row holds
  // still counts toward the pairing.
  const rows = await tx.query<{
    block_number: unknown;
    block_hash: string;
    event_index: unknown;
    transaction_hash: string | null;
  }>(
    `SELECT e.block_number, '0x' || encode(b.block_hash, 'hex') AS block_hash, e.event_index,
       '0x' || encode(chain.evm_transaction_hash(e.args), 'hex') AS transaction_hash
     FROM chain.events e
     JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
     WHERE e.network_id = ? AND e.block_number BETWEEN ? AND ?
       AND e.block_number = ANY(?::bigint[]) AND e.kind = chain.evm_executed_kind()
     ORDER BY e.block_number DESC, e.event_index`,
    [network, oldest, newest, numbers],
  );
  const blocks: ChainCoreReceiptsPending["blocks"] = [];
  const unread = new Set<number>();
  for (const row of rows) {
    const block_number = Number(row.block_number);
    if (blocks.at(-1)?.block_number !== block_number)
      blocks.push({
        block_number,
        block_hash: row.block_hash,
        transactions: [],
      });
    if (row.transaction_hash === null) unread.add(block_number);
    else
      blocks.at(-1)!.transactions.push({
        event_index: Number(row.event_index),
        transaction_hash: row.transaction_hash,
      });
  }
  return {
    // A block with a transaction whose hash no decode reads cannot be paired.
    blocks: blocks.filter((block) => !unread.has(block.block_number)),
    next: pending.length === limit ? Number(oldest) : null,
  };
}

/**
 * Fill the missing receipts of held EVM transactions, in one transaction. A
 * receipt already held is never rewritten. The request is refused whole when
 * a posted block is not held under its hash, when a transaction is not held
 * at the posted position, or when a held receipt differs from the posted one:
 * the core holds finalized blocks only, so each is a defect to look at.
 */
export async function repairChainCoreReceipts(
  tx: ChainCoreTransaction,
  network: string,
  receipts: readonly ChainCoreReceipt[],
): Promise<ChainCoreReceiptRepair> {
  if (receipts.length === 0) return { repaired: 0 };
  if (receipts.length > CHAIN_CORE_RECEIPT_ROWS)
    throw new RangeError("too many receipts in one repair");
  const values = [
    receipts.map((row) => String(row.block_number)),
    receipts.map((row) => hexBytes(row.block_hash)),
    receipts.map((row) => String(row.event_index)),
    receipts.map((row) => hexBytes(row.transaction_hash)),
    receipts.map((row) => String(row.gas_used)),
    receipts.map((row) => row.logs_bloom.slice(2)),
  ];
  const posted =
    "unnest(?::bigint[], ?::text[], ?::integer[], ?::text[], ?::bigint[], ?::text[]) AS t(n, bh, i, h, g, bloom)";
  const [conflict] = await tx.query<{ block_number: unknown; reason: string }>(
    `SELECT t.n AS block_number,
       CASE WHEN b.block_hash IS NULL THEN 'is not held'
         WHEN b.block_hash <> decode(t.bh, 'hex') THEN 'is held with a different hash'
         WHEN x.tx_hash IS NULL THEN 'holds no such EVM transaction'
         WHEN x.block_number <> t.n OR x.event_index <> t.i THEN 'holds the EVM transaction at another position'
         ELSE 'holds a different receipt' END AS reason
     FROM ${posted}
     LEFT JOIN chain.blocks b ON b.network_id = ? AND b.block_number = t.n
     LEFT JOIN chain.evm_transactions x ON x.network_id = ? AND x.tx_hash = decode(t.h, 'hex')
     WHERE b.block_hash IS DISTINCT FROM decode(t.bh, 'hex') OR x.tx_hash IS NULL
       OR x.block_number <> t.n OR x.event_index <> t.i
       OR x.gas_used <> t.g OR x.logs_bloom <> decode(t.bloom, 'hex')
     ORDER BY t.n, t.i LIMIT 1`,
    [...values, network, network],
  );
  if (conflict)
    throw new Error(
      `block ${String(conflict.block_number)} ${conflict.reason}`,
    );
  const repaired = await tx.query<{ event_index: unknown }>(
    // Locked by hash first, the order writeEvmReceipts takes them in.
    `UPDATE chain.evm_transactions x SET gas_used = r.g, logs_bloom = decode(r.bloom, 'hex')
     FROM (SELECT u.tx_hash, t.g, t.bloom
       FROM ${posted}
       JOIN chain.evm_transactions u ON u.network_id = ? AND u.tx_hash = decode(t.h, 'hex')
       WHERE u.gas_used IS NULL OR u.logs_bloom IS NULL
       ORDER BY u.tx_hash
       FOR UPDATE OF u) r
     WHERE x.network_id = ? AND x.tx_hash = r.tx_hash
     RETURNING x.event_index`,
    [...values, network, network],
  );
  return { repaired: repaired.length };
}

/**
 * The label a write's statement is timed under: the table an insert or update
 * writes (its statement triggers, and the fill slices they run, included),
 * the function a bare select calls, the first table any other select reads,
 * or the statement's first two words.
 */
export function statementLabel(text: string): string {
  const written = /^\s*(?:INSERT\s+INTO|UPDATE)\s+([\w.]+)/i.exec(text);
  if (written) return written[1]!;
  const called = /^\s*SELECT\s+([\w.]+)\(/i.exec(text);
  if (called) return `select ${called[1]}`;
  const read = /\bFROM\s+([\w.]+)/i.exec(text);
  if (read) return `select ${read[1]}`;
  return text.trim().split(/\s+/, 2).join(" ").toLowerCase();
}

/** Milliseconds to a tenth. */
const tenths = (ms: number) => Math.round(ms * 10) / 10;

/**
 * Where one batch's write spent its time: each statement label's total, and
 * `commit` for the rest of the transaction (a connection, BEGIN and COMMIT).
 * Logged beside the chain-core-write line, so a slow write names the
 * statement it waited in, which the producer's POST time alone cannot.
 */
export function chainCoreWriteTiming(
  outcome: ChainCoreWriteOutcome,
  totalMs: number,
  statements: ReadonlyMap<string, number>,
) {
  let spent = 0;
  const statementsMs: Record<string, number> = {};
  for (const [label, ms] of [...statements].sort((a, b) => b[1] - a[1])) {
    statementsMs[label] = tenths(ms);
    spent += ms;
  }
  statementsMs.commit = tenths(Math.max(0, totalMs - spent));
  return {
    event: "chain-core-write-timing",
    blocks: outcome.blocks,
    below: outcome.below,
    total_ms: tenths(totalMs),
    statements_ms: statementsMs,
  };
}

/** The chain core over a database with transactions (the chain source). */
export function createPgChainCore(
  database: ChainCoreDatabase,
  log: (line: string) => void = console.log,
): ChainCoreStore {
  return Object.freeze({
    write: async (network: string, rows: ChainCoreRows) => {
      const statements = new Map<string, number>();
      const timed = (tx: ChainCoreTransaction): ChainCoreTransaction => ({
        async query<T = Record<string, unknown>>(
          text: string,
          values?: unknown[],
        ): Promise<T[]> {
          const started = performance.now();
          try {
            return await tx.query<T>(text, values);
          } finally {
            const label = statementLabel(text);
            statements.set(
              label,
              (statements.get(label) ?? 0) + performance.now() - started,
            );
          }
        },
      });
      const started = performance.now();
      const outcome = await database.transaction((tx) =>
        writeChainCoreBatch(timed(tx), network, rows, log),
      );
      const totalMs = performance.now() - started;
      if (outcome.blocks > 0)
        log(JSON.stringify(chainCoreWriteTiming(outcome, totalMs, statements)));
      return outcome;
    },
    headersPending: (network: string, below: number | null, limit: number) =>
      database.transaction((tx) =>
        chainCoreHeadersPending(tx, network, below, limit),
      ),
    repairHeaders: (network: string, headers: readonly ChainCoreHeader[]) =>
      database.transaction((tx) =>
        repairChainCoreHeaders(tx, network, headers),
      ),
    receiptsPending: (network: string, below: number | null, limit: number) =>
      database.transaction((tx) =>
        chainCoreReceiptsPending(tx, network, below, limit),
      ),
    repairReceipts: (network: string, receipts: readonly ChainCoreReceipt[]) =>
      database.transaction((tx) =>
        repairChainCoreReceipts(tx, network, receipts),
      ),
  });
}
