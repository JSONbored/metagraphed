// Parsing + validation for one chain-detail sync batch (#9208).
//
// Kept out of workers/data-api.ts on purpose: the handler there owns auth, body
// size and the response, and every other sync route's validator is a pile of
// predicates wedged between the two. This payload is four nested row shapes
// with real nullability rules, so it gets its own module -- and, being pure,
// it is testable without a Request, an Env or a database.
//
// TRUST POSTURE, same as every sync route in this family: the token proves WHO
// is posting, never WHAT. The producer is our own poller lane, but a payload
// that reaches the store unchecked is a payload that can put an unqueryable
// string in `phase`, a float in an INTEGER column, or a pallet-qualified
// `event_kind`
// that silently breaks `?kind=` parity with the lakehouse. So every field is
// checked, and a batch with ONE bad row is rejected whole rather than partially
// applied -- a half-written block is exactly the ambiguous state
// `chain_detail_blocks` exists to make impossible.
//
// NULLABILITY IS NOT LENIENCY. `signer: null` means an inherent or unsigned
// extrinsic, `success: null` means no System.ExtrinsicSuccess/Failed correlated
// to that index, `extrinsic_index: null` on an event means the Finalization or
// Initialization phase. Each is a real, distinct fact -- so the validator
// accepts null for exactly those fields and rejects it everywhere else, rather
// than accepting null anywhere and letting the read path guess.

import { summarizeBlockEconomics } from "./block-economics.ts";
import {
  CHAIN_DETAIL_SYNC_MAX_BLOCKS,
  CHAIN_DETAIL_SYNC_MAX_ROWS,
} from "./sync-batch-limits.ts";
export {
  CHAIN_DETAIL_SYNC_MAX_BODY_BYTES,
  CHAIN_DETAIL_SYNC_MAX_BLOCKS,
  CHAIN_DETAIL_SYNC_MAX_ROWS,
} from "./sync-batch-limits.ts";

type Row = Record<string, unknown>;

/**
 * The three Substrate event phases, and the only values `phase` may take.
 *
 * Lives here rather than with the write path because this is the only thing
 * that reads it: the phase vocabulary is a fact about the CHAIN, not about
 * whichever store the rows land in, and it followed the validator when the D1
 * writer that used to host it was deleted (#10179).
 */
export const CHAIN_EVENT_PHASES = new Set([
  "ApplyExtrinsic",
  "Finalization",
  "Initialization",
]);

/** 0x + 64 hex, the only block-hash shape finney produces. */
const BLOCK_HASH = /^0x[0-9a-f]{64}$/i;
/** An exact decimal, as a string. No exponent form: the producer emits plain
 * decimal, and accepting `1e21` here would store a value that Number() reads
 * back at a different precision than the string implies. */
const DECIMAL = /^-?\d+(\.\d+)?$/;
/** A pallet/method/variant identifier. Deliberately excludes `.` so a
 * pallet-qualified `event_kind` ("SubtensorModule.StakeAdded") is rejected: the
 * lakehouse column holds the bare variant, and a qualified value here would
 * make `?kind=StakeAdded` match on one tier and miss on the other. */
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function isIndex(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function isEpochMs(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
}

function isOptionalIndex(value: unknown): boolean {
  return value === null || isIndex(value);
}

function isOptionalText(value: unknown): boolean {
  return value === null || (typeof value === "string" && value.length <= 512);
}

function isOptionalDecimal(value: unknown): boolean {
  return value === null || (typeof value === "string" && DECIMAL.test(value));
}

/** call_args / args: a JSON-ENCODED STRING, never an object. The contract says
 * so, and it matters -- the column is TEXT and the formatters JSON.parse it, so
 * an object here would be stored as "[object Object]" by the store's binding. */
function isOptionalJsonText(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isPlainObject(value: unknown): value is Row {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** An SS58 account address: the generic-prefix rendering the producer emits.
 * The chain core resolves it to its key, which is where a malformed one is
 * refused whole; this bounds what reaches that decode. */
const SS58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{46,48}$/;

/**
 * A block's header fields (migration 0067), each optional so a producer that
 * does not send them yet is unchanged: the parent hash, and the author, the
 * Aura authority the header's slot names. `null` is a real answer for the
 * author (a header with no slot, as genesis has) and is kept; an absent key
 * adds nothing to the row, so the writer leaves the stored field as it is.
 */
function parseHeaderFields(block: Row): Row | string {
  const fields: Row = {};
  const parent = block.parent_hash;
  if (parent !== undefined) {
    if (parent === null) fields.parent_hash = null;
    else if (typeof parent === "string" && BLOCK_HASH.test(parent))
      fields.parent_hash = parent.toLowerCase();
    else return "parent_hash must be 0x + 64 hex, or null";
  }
  const author = block.author;
  if (author !== undefined) {
    if (author === null) fields.author = null;
    else if (typeof author === "string" && SS58_ADDRESS.test(author))
      fields.author = author;
    else return "author must be an SS58 address, or null";
  }
  return fields;
}

/**
 * One part of a block too large for one request (a block's rows past
 * CHAIN_DETAIL_SYNC_MAX_ROWS or its JSON past the body bound: #3,014,340
 * holds 144,163 events). The producer posts the parts in order, alone, each
 * with the block's header and a share of its extrinsics and events, each event
 * with its account events, and part 0 with extrinsic 0 (the block's
 * timestamp). Each part declares the whole block's counts; the chain core
 * claims the block only on the last part, and only when it holds every
 * extrinsic and event the parts declared.
 */
interface ChainDetailBlockPart {
  index: number;
  count: number;
  extrinsic_count: number;
  chain_event_count: number;
  account_event_count: number;
}

function parsePart(raw: unknown): ChainDetailBlockPart | string | null {
  if (raw === undefined) return null;
  if (!isPlainObject(raw)) return "part must be an object";
  const { index, count, extrinsic_count, chain_event_count } = raw;
  const accountEventCount = raw.account_event_count;
  if (
    !isIndex(index) ||
    !isIndex(count) ||
    count < 2 ||
    index >= count ||
    !isIndex(extrinsic_count) ||
    !isIndex(chain_event_count) ||
    !isIndex(accountEventCount)
  )
    return "part needs index < count (count at least 2) and the block's extrinsic, chain event and account event counts";
  return {
    index,
    count,
    extrinsic_count,
    chain_event_count,
    account_event_count: accountEventCount,
  };
}

/** The 0/1 D1 stored for a three-valued boolean; null stays null. */
function toFlag(value: unknown): number | null {
  return value === null ? null : value ? 1 : 0;
}

export interface ChainDetailSyncRows {
  blockRows: Row[];
  extrinsicRows: Row[];
  chainEventRows: Row[];
  accountEventRows: Row[];
  /** Each EVM transaction's receipt the batch carries (migration 0118);
   * the parser always sets it, a batch built elsewhere may leave it out. */
  evmReceiptRows?: Row[];
  /** Highest block_number in the batch -- what the ack reports. */
  head: number;
}

export type ChainDetailSyncParse =
  | { ok: true; rows: ChainDetailSyncRows }
  | { ok: false; error: string; status: 400 | 413 };

/**
 * Later wins, on the natural key. A batch that repeats a key is not an error
 * (the producer prefers re-sending over skipping, and a catch-up burst can
 * overlap itself), but two rows with the same key inside ONE multi-row upsert
 * is a shape worth not depending on SQLite's statement-internal conflict
 * ordering for. Resolving it here makes the statement deterministic.
 */
function dedupe(rows: Row[], keys: string[]): Row[] {
  const byKey = new Map<string, Row>();
  for (const row of rows) byKey.set(keys.map((k) => row[k]).join(":"), row);
  return [...byKey.values()];
}

function parseExtrinsic(raw: unknown, blockNumber: number): Row | string {
  if (!isPlainObject(raw)) return "extrinsics[] entries must be objects";
  if (raw.block_number !== blockNumber)
    return `an extrinsic's block_number must equal its block's (${blockNumber})`;
  if (!isIndex(raw.extrinsic_index)) return "extrinsic_index must be an index";
  if (!(
    raw.extrinsic_hash === null ||
    (typeof raw.extrinsic_hash === "string" &&
      BLOCK_HASH.test(raw.extrinsic_hash))
  ))
    return "extrinsic_hash must be 0x + 64 hex, or null";
  if (!isOptionalText(raw.signer)) return "signer must be a string or null";
  if (!isOptionalText(raw.call_module) || !isOptionalText(raw.call_function))
    return "call_module/call_function must be strings or null";
  if (!(raw.success === null || typeof raw.success === "boolean"))
    return "success must be a boolean or null";
  if (!isOptionalDecimal(raw.fee_tao) || !isOptionalDecimal(raw.tip_tao))
    return "fee_tao/tip_tao must be exact decimal strings, or null";
  if (!isOptionalJsonText(raw.call_args))
    return "call_args must be a JSON-encoded string, or null";
  if (!isEpochMs(raw.observed_at))
    return "an extrinsic's observed_at must be epoch ms";
  return {
    block_number: blockNumber,
    extrinsic_index: raw.extrinsic_index,
    extrinsic_hash: raw.extrinsic_hash,
    signer: raw.signer,
    call_module: raw.call_module,
    call_function: raw.call_function,
    success: toFlag(raw.success),
    fee_tao: raw.fee_tao,
    tip_tao: raw.tip_tao,
    call_args: raw.call_args,
    observed_at: raw.observed_at,
  };
}

function parseChainEvent(raw: unknown, blockNumber: number): Row | string {
  if (!isPlainObject(raw)) return "chain_events[] entries must be objects";
  if (raw.block_number !== blockNumber)
    return `a chain event's block_number must equal its block's (${blockNumber})`;
  if (!isIndex(raw.event_index)) return "event_index must be an index";
  if (typeof raw.pallet !== "string" || !IDENTIFIER.test(raw.pallet))
    return "pallet must be an identifier";
  if (typeof raw.method !== "string" || !IDENTIFIER.test(raw.method))
    return "method must be an identifier";
  if (!isOptionalJsonText(raw.args))
    return "args must be a JSON-encoded string, or null";
  if (typeof raw.phase !== "string" || !CHAIN_EVENT_PHASES.has(raw.phase))
    return `phase must be one of ${[...CHAIN_EVENT_PHASES].join(", ")}`;
  if (!isOptionalIndex(raw.extrinsic_index))
    return "a chain event's extrinsic_index must be an index or null";
  if (!isEpochMs(raw.observed_at))
    return "a chain event's observed_at must be epoch ms";
  return {
    block_number: blockNumber,
    event_index: raw.event_index,
    pallet: raw.pallet,
    method: raw.method,
    args: raw.args,
    phase: raw.phase,
    extrinsic_index: raw.extrinsic_index,
    observed_at: raw.observed_at,
  };
}

function parseAccountEvent(raw: unknown, blockNumber: number): Row | string {
  if (!isPlainObject(raw)) return "account_events[] entries must be objects";
  if (raw.block_number !== blockNumber)
    return `an account event's block_number must equal its block's (${blockNumber})`;
  if (!isIndex(raw.event_index)) return "event_index must be an index";
  if (!isOptionalIndex(raw.extrinsic_index))
    return "an account event's extrinsic_index must be an index or null";
  if (typeof raw.event_kind !== "string" || !IDENTIFIER.test(raw.event_kind))
    return "event_kind must be a bare variant name, not pallet-qualified";
  if (!isOptionalText(raw.hotkey) || !isOptionalText(raw.coldkey))
    return "hotkey/coldkey must be strings or null";
  if (!isOptionalIndex(raw.netuid) || !isOptionalIndex(raw.uid))
    return "netuid/uid must be indexes or null";
  if (
    !isOptionalDecimal(raw.amount_tao) ||
    !isOptionalDecimal(raw.alpha_amount)
  )
    return "amount_tao/alpha_amount must be exact decimal strings, or null";
  if (!isEpochMs(raw.observed_at))
    return "an account event's observed_at must be epoch ms";
  return {
    block_number: blockNumber,
    event_index: raw.event_index,
    extrinsic_index: raw.extrinsic_index,
    event_kind: raw.event_kind,
    hotkey: raw.hotkey,
    coldkey: raw.coldkey,
    netuid: raw.netuid,
    uid: raw.uid,
    amount_tao: raw.amount_tao,
    alpha_amount: raw.alpha_amount,
    observed_at: raw.observed_at,
  };
}

/** A 2048-bit logs bloom, 0x + 512 hex. */
const LOGS_BLOOM = /^0x[0-9a-f]{512}$/i;

/** 32 bytes as a JSON array of integers, as hex, or null. */
function bytes32Hex(value: unknown): string | null {
  if (
    !Array.isArray(value) ||
    value.length !== 32 ||
    !value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
  )
    return null;
  return value.map((b: number) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * An Ethereum.Executed event's transaction hash, lowercased 0x hex, read as
 * migration 0118's chain.evm_transaction_hash reads it: a 0x string, or 32
 * bytes bare or as the one field of a newtype. Null for any other event or
 * shape.
 */
function executedHash(row: Row): string | null {
  if (row.pallet !== "Ethereum" || row.method !== "Executed") return null;
  if (typeof row.args !== "string") return null;
  let args: unknown;
  try {
    args = JSON.parse(row.args);
  } catch {
    return null;
  }
  const hash = isPlainObject(args) ? args.transaction_hash : undefined;
  if (typeof hash === "string")
    return BLOCK_HASH.test(hash) ? hash.toLowerCase() : null;
  const hex =
    Array.isArray(hash) && hash.length === 1 && Array.isArray(hash[0])
      ? bytes32Hex(hash[0])
      : bytes32Hex(hash);
  return hex === null ? null : `0x${hex}`;
}

/**
 * One EVM transaction's receipt (migration 0118): the gas it used and its
 * logs bloom, read by the chain-core lane from Ethereum.CurrentReceipts at
 * the block. It names its Ethereum.Executed event, which must be in the same
 * block entry (so a part carries the receipts of its own events) with the
 * same transaction hash: a receipt is only ever written against the
 * transaction the posted events say ran there.
 */
function parseEvmReceipt(
  raw: unknown,
  blockNumber: number,
  executed: ReadonlyMap<number, string>,
): Row | string {
  if (!isPlainObject(raw)) return "evm_receipts[] entries must be objects";
  if (!isIndex(raw.event_index))
    return "an evm receipt's event_index must be an index";
  if (
    typeof raw.transaction_hash !== "string" ||
    !BLOCK_HASH.test(raw.transaction_hash)
  )
    return "an evm receipt's transaction_hash must be 0x + 64 hex";
  if (!Number.isSafeInteger(raw.gas_used) || (raw.gas_used as number) < 0)
    return "an evm receipt's gas_used must be a non-negative integer";
  if (typeof raw.logs_bloom !== "string" || !LOGS_BLOOM.test(raw.logs_bloom))
    return "an evm receipt's logs_bloom must be 0x + 512 hex";
  const hash = raw.transaction_hash.toLowerCase();
  if (executed.get(raw.event_index) !== hash)
    return `an evm receipt must name its block's Ethereum.Executed event of the same transaction_hash (block ${blockNumber}, event ${raw.event_index})`;
  return {
    block_number: blockNumber,
    event_index: raw.event_index,
    transaction_hash: hash,
    gas_used: raw.gas_used,
    logs_bloom: raw.logs_bloom.toLowerCase(),
  };
}

/**
 * One parsed, validated batch, already shaped into the column sets the chain
 * core's write reads (src/chain-core-pg.ts).
 *
 * `syncedAt` is passed in rather than read from Date.now() here so the whole
 * module stays a pure function of its input -- the handler owns the clock.
 */
export function parseChainDetailSync(
  body: unknown,
  syncedAt: number,
): ChainDetailSyncParse {
  const blocks = isPlainObject(body) ? body.blocks : null;
  if (!Array.isArray(blocks) || blocks.length === 0)
    return {
      ok: false,
      error: "body must be {blocks:[...]} with at least one block",
      status: 400,
    };
  if (blocks.length > CHAIN_DETAIL_SYNC_MAX_BLOCKS)
    return {
      ok: false,
      error: `at most ${CHAIN_DETAIL_SYNC_MAX_BLOCKS} blocks per request`,
      status: 413,
    };

  const blockRows: Row[] = [];
  let extrinsicRows: Row[] = [];
  let chainEventRows: Row[] = [];
  let accountEventRows: Row[] = [];
  let evmReceiptRows: Row[] = [];
  let head = -1;

  for (const block of blocks) {
    if (!isPlainObject(block))
      return {
        ok: false,
        error: "blocks[] entries must be objects",
        status: 400,
      };
    const blockNumber = block.block_number;
    if (!isIndex(blockNumber))
      return { ok: false, error: "block_number must be an index", status: 400 };
    if (
      typeof block.block_hash !== "string" ||
      !BLOCK_HASH.test(block.block_hash)
    )
      return {
        ok: false,
        error: "block_hash must be 0x + 64 hex",
        status: 400,
      };
    if (!isEpochMs(block.observed_at))
      return { ok: false, error: "observed_at must be epoch ms", status: 400 };
    if (!isIndex(block.spec_version))
      return {
        ok: false,
        error: "spec_version must be a non-negative integer",
        status: 400,
      };
    const header = parseHeaderFields(block);
    if (typeof header === "string")
      return { ok: false, error: header, status: 400 };
    const part = parsePart(block.part);
    if (typeof part === "string")
      return { ok: false, error: part, status: 400 };
    if (part && blocks.length !== 1)
      return {
        ok: false,
        error: "a block part is posted alone",
        status: 400,
      };

    const { extrinsics, chain_events, account_events } = block;
    if (
      !Array.isArray(extrinsics) ||
      !Array.isArray(chain_events) ||
      !Array.isArray(account_events)
    )
      return {
        ok: false,
        error:
          "each block needs extrinsics[], chain_events[] and account_events[]",
        status: 400,
      };

    const blockExtrinsicRows: Row[] = [];
    const blockAccountEventRows: Row[] = [];
    for (const raw of extrinsics) {
      const row = parseExtrinsic(raw, blockNumber);
      if (typeof row === "string")
        return { ok: false, error: row, status: 400 };
      blockExtrinsicRows.push(row);
      extrinsicRows.push(row);
    }
    const executed = new Map<number, string>();
    for (const raw of chain_events) {
      const row = parseChainEvent(raw, blockNumber);
      if (typeof row === "string")
        return { ok: false, error: row, status: 400 };
      chainEventRows.push(row);
      const hash = executedHash(row);
      if (hash !== null) executed.set(row.event_index as number, hash);
    }
    for (const raw of account_events) {
      const row = parseAccountEvent(raw, blockNumber);
      if (typeof row === "string")
        return { ok: false, error: row, status: 400 };
      blockAccountEventRows.push(row);
      accountEventRows.push(row);
    }

    // Optional: a producer that reads no receipts sends none, and the
    // transactions' gas_used stays null.
    const receipts = block.evm_receipts;
    if (receipts !== undefined) {
      if (!Array.isArray(receipts))
        return {
          ok: false,
          error: "evm_receipts must be an array",
          status: 400,
        };
      for (const raw of receipts) {
        const row = parseEvmReceipt(raw, blockNumber, executed);
        if (typeof row === "string")
          return { ok: false, error: row, status: 400 };
        evmReceiptRows.push(row);
      }
    }

    const economics = summarizeBlockEconomics(
      blockExtrinsicRows,
      blockAccountEventRows,
    );

    // The counts are the LANE's assertion of what the block held, recorded
    // alongside the rows so a later short read is detectable against them.
    // A part declares the whole block's. Its rows are a share of the
    // block's, so the totals they feed (transfers, stake flow, issuance,
    // subnets) are unknown and stored as such; the chain core totals fees and
    // tips from the stored extrinsics once the last part lands.
    blockRows.push({
      block_number: blockNumber,
      block_hash: block.block_hash,
      spec_version: block.spec_version,
      extrinsic_count: part ? part.extrinsic_count : extrinsics.length,
      chain_event_count: part ? part.chain_event_count : chain_events.length,
      account_event_count: part
        ? part.account_event_count
        : account_events.length,
      observed_at: block.observed_at,
      synced_at: syncedAt,
      ...economics,
      ...(part
        ? {
            native_transfer_tao: null,
            stake_flow_tao: null,
            economic_activity_tao: null,
            issuance_tao: null,
            subnet_ids: null,
            economics_complete: 0,
            part: { index: part.index, count: part.count },
          }
        : {
            // node-postgres treats a JS array as a Postgres array literal.
            // Bind JSON text instead so the jsonb column receives `[1,19]`,
            // not `{1,19}`.
            subnet_ids: JSON.stringify(economics.subnet_ids),
          }),
      ...header,
    });
    if (blockNumber > head) head = blockNumber;
  }

  const total =
    extrinsicRows.length + chainEventRows.length + accountEventRows.length;
  if (total > CHAIN_DETAIL_SYNC_MAX_ROWS)
    return {
      ok: false,
      error: `at most ${CHAIN_DETAIL_SYNC_MAX_ROWS} detail rows per request`,
      status: 413,
    };

  extrinsicRows = dedupe(extrinsicRows, ["block_number", "extrinsic_index"]);
  chainEventRows = dedupe(chainEventRows, ["block_number", "event_index"]);
  accountEventRows = dedupe(accountEventRows, ["block_number", "event_index"]);
  // At most one per Executed event already counted above, so they take no
  // share of the row bound.
  evmReceiptRows = dedupe(evmReceiptRows, ["transaction_hash"]);

  return {
    ok: true,
    rows: {
      blockRows: dedupe(blockRows, ["block_number"]),
      extrinsicRows,
      chainEventRows,
      accountEventRows,
      evmReceiptRows,
      head,
    },
  };
}
