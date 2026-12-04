// The EVM transaction explorer: /evm/transactions and /evm/transactions/{hash}.
//
// Everything here is read from what the chain core already holds. An
// Ethereum transaction on subtensor is one Ethereum.transact extrinsic, and
// running it deposits, in order, an EVM.Log event per log and one
// Ethereum.Executed event carrying the transaction's hash, sender, recipient
// (the new contract's address on a create) and exit reason. So:
//
//   the feed     the newest Ethereum.Executed events, through chain.events'
//                kind index, newest first;
//   one hash     its Executed event's position from chain.evm_transactions
//                (migration 0118, the hash index chain.events cannot be),
//                then that block's events -- the Executed event and the logs
//                its extrinsic deposited before it -- and the transact
//                extrinsic, whose decoded call holds the signed transaction.
//
// What no event carries is the receipt: gas_used and logs_bloom are in
// Ethereum.CurrentReceipts at the block, which the chain-core lane posts into
// the same table. Until it has, both are null, never 0.
//
// A hash the table lacks is a measured absence only once 0118's fill has
// indexed every block held before it; until then it is a pending answer, and
// the routes say so rather than 404.
import { bytesToHex, unwrapByteArray } from "./bytes.ts";
import {
  chainDetailCoverage,
  type ChainEventApi,
  formatChainEvent,
  loadBlockChainEventsHotTier,
  loadChainEventsHeadHotTier,
  loadEvmTransactionKeyHotTier,
  loadExtrinsicHotTier,
} from "./chain-core-detail.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { isEnumTreeNode } from "./scale-normalize.ts";

type Row = Record<string, unknown>;

export const EVM_TRANSACTION_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;

/** How an EVM transaction ended: Ethereum.Executed's ExitReason variant. */
export type EvmTransactionStatus = "success" | "reverted" | "error" | "fatal";

const EXIT_STATUS: Record<string, EvmTransactionStatus> = {
  Succeed: "success",
  Revert: "reverted",
  Error: "error",
  Fatal: "fatal",
};

export interface EvmTransactionSummary {
  hash: string;
  block_number: number;
  event_index: number;
  extrinsic_index: number | null;
  observed_at: number | null;
  from: string | null;
  to: string | null;
  status: EvmTransactionStatus | null;
  exit_reason: string | null;
}

export interface EvmLog {
  /** Position among this transaction's logs, from 0. */
  index: number;
  event_index: number;
  address: string | null;
  topics: string[];
  data: string | null;
}

export interface EvmTransactionDetail extends EvmTransactionSummary {
  schema_version: 1;
  type: string | null;
  action: "call" | "create" | null;
  contract_address: string | null;
  chain_id: string | null;
  nonce: string | null;
  value: string | null;
  gas_limit: string | null;
  gas_price: string | null;
  max_fee_per_gas: string | null;
  max_priority_fee_per_gas: string | null;
  input: string | null;
  gas_used: number | null;
  logs_bloom: string | null;
  log_count: number;
  logs: EvmLog[];
}

export interface EvmTransactionFeed {
  schema_version: 1;
  count: number;
  next_cursor: string | null;
  transactions: EvmTransactionSummary[];
}

const HEX_ADDRESS = /^0x[0-9a-f]{40}$/;
const HEX_WORD = /^0x[0-9a-f]{64}$/;

function address(value: unknown): string | null {
  return typeof value === "string" && HEX_ADDRESS.test(value.toLowerCase())
    ? value.toLowerCase()
    : null;
}

/** A hex blob, from either the hex string decoded args carry or raw bytes. */
function hexBlob(value: unknown): string | null {
  if (typeof value === "string")
    return /^0x(?:[0-9a-fA-F]{2})*$/.test(value) ? value.toLowerCase() : null;
  const bytes = unwrapByteArray(value);
  return bytes ? bytesToHex(bytes) : null;
}

/** An exact decimal: the decoder's U256 strings, or a safe integer. */
function decimal(value: unknown): string | null {
  if (typeof value === "string" && /^\d+$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return String(value);
  return null;
}

function exit(value: unknown): {
  status: EvmTransactionStatus | null;
  reason: string | null;
} {
  if (!isEnumTreeNode(value)) return { status: null, reason: null };
  const status = EXIT_STATUS[value.name] ?? null;
  const inner = value.values[0];
  const reason =
    typeof inner === "string"
      ? inner
      : isEnumTreeNode(inner)
        ? inner.name
        : inner && typeof inner === "object" && !Array.isArray(inner)
          ? (Object.keys(inner)[0] ?? null)
          : null;
  return { status, reason };
}

function isExecuted(event: ChainEventApi): boolean {
  return event.pallet === "Ethereum" && event.method === "Executed";
}

/** One Ethereum.Executed event as a transaction summary, or null when it
 * carries no usable hash or position. */
export function summarizeExecuted(
  event: ChainEventApi,
): EvmTransactionSummary | null {
  if (!isExecuted(event)) return null;
  const args = (event.args ?? {}) as Row;
  const hash =
    typeof args.transaction_hash === "string" &&
    HEX_WORD.test(args.transaction_hash.toLowerCase())
      ? args.transaction_hash.toLowerCase()
      : null;
  if (
    hash === null ||
    event.block_number === null ||
    event.event_index === null
  )
    return null;
  const { status, reason } = exit(args.exit_reason);
  return {
    hash,
    block_number: event.block_number,
    event_index: event.event_index,
    extrinsic_index: event.extrinsic_index,
    observed_at: event.observed_at,
    from: address(args.from),
    to: address(args.to),
    status,
    exit_reason: reason,
  };
}

/** The logs one transaction deposited: the EVM.Log events of its extrinsic
 * before its Executed event, in order. */
export function transactionLogs(
  events: readonly ChainEventApi[],
  executed: EvmTransactionSummary,
): EvmLog[] {
  if (executed.extrinsic_index === null) return [];
  const logs: EvmLog[] = [];
  for (const event of events) {
    if (
      event.pallet !== "EVM" ||
      event.method !== "Log" ||
      event.extrinsic_index !== executed.extrinsic_index ||
      event.event_index === null ||
      event.event_index >= executed.event_index
    )
      continue;
    const log = ((event.args ?? {}) as Row).log as Row | undefined;
    const topics = Array.isArray(log?.topics)
      ? log.topics.map(hexBlob).filter((t): t is string => t !== null)
      : [];
    logs.push({
      index: logs.length,
      event_index: event.event_index,
      address: address(log?.address),
      topics,
      data: hexBlob(log?.data),
    });
  }
  return logs;
}

/** The signed transaction from Ethereum.transact's decoded call: its
 * TransactionV3 variant and that variant's fields. */
export function transactionFields(extrinsic: unknown): {
  type: string | null;
  fields: Row | null;
} {
  const row = (extrinsic ?? {}) as Row;
  if (row.call_module !== "Ethereum" || row.call_function !== "transact")
    return { type: null, fields: null };
  const args = row.call_args;
  const descriptor = Array.isArray(args)
    ? (args.find(
        (d) => d && typeof d === "object" && (d as Row).name === "transaction",
      ) as Row | undefined)
    : undefined;
  const transaction = (
    descriptor ? descriptor.value : (args as Row | null)?.transaction
  ) as Row | null | undefined;
  if (!transaction || typeof transaction !== "object") {
    return { type: null, fields: null };
  }
  const variants = Object.keys(transaction);
  if (variants.length !== 1) return { type: null, fields: null };
  const fields = transaction[variants[0]!];
  return fields && typeof fields === "object" && !Array.isArray(fields)
    ? { type: variants[0]!.toLowerCase(), fields: fields as Row }
    : { type: null, fields: null };
}

function action(value: unknown): "call" | "create" | null {
  if (value === "Create") return "create";
  if (isEnumTreeNode(value)) {
    if (value.name === "Create") return "create";
    if (value.name === "Call") return "call";
    return null;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if ("Call" in value) return "call";
    if ("Create" in value) return "create";
  }
  return null;
}

/** One transaction's detail from its Executed event, its block's events and
 * its transact extrinsic. */
export function buildEvmTransaction(
  executed: EvmTransactionSummary,
  blockEvents: readonly ChainEventApi[],
  extrinsic: unknown,
  receipt: { gas_used: number | null; logs_bloom: string | null },
): EvmTransactionDetail {
  const { type, fields } = transactionFields(extrinsic);
  const kind = action(fields?.action);
  const logs = transactionLogs(blockEvents, executed);
  return {
    schema_version: 1,
    ...executed,
    type,
    action: kind,
    contract_address: kind === "create" ? executed.to : null,
    chain_id: decimal(fields?.chain_id),
    nonce: decimal(fields?.nonce),
    value: decimal(fields?.value),
    gas_limit: decimal(fields?.gas_limit),
    gas_price: decimal(fields?.gas_price),
    max_fee_per_gas: decimal(fields?.max_fee_per_gas),
    max_priority_fee_per_gas: decimal(fields?.max_priority_fee_per_gas),
    input: hexBlob(fields?.input),
    gas_used: receipt.gas_used,
    logs_bloom: receipt.logs_bloom,
    log_count: logs.length,
    logs,
  };
}

export const EVM_TRANSACTIONS_CURSOR_ARITY = 2;

/** A feed page, or null when the chain core cannot answer. A malformed
 * cursor is the caller's to reject before this is called. */
export async function loadEvmTransactionFeed(
  env: unknown,
  options: { limit: number; cursor: string | null },
): Promise<EvmTransactionFeed | null> {
  const seek = options.cursor
    ? decodeCursor(options.cursor, EVM_TRANSACTIONS_CURSOR_ARITY)
    : null;
  if (options.cursor && !seek) return null;
  const rows = await loadChainEventsHeadHotTier(env, {
    limit: options.limit,
    ceiling: seek ? seek[0]! : null,
    cursorEventIndex: seek ? seek[1]! : null,
    pallet: "Ethereum",
    method: "Executed",
  });
  if (rows === null) return null;
  // The rows arrive in the feed's order; formatChainEvent decodes their args.
  const transactions = rows
    .map(formatChainEvent)
    .filter((event): event is ChainEventApi => Boolean(event))
    .map(summarizeExecuted)
    .filter((tx): tx is EvmTransactionSummary => tx !== null);
  const last = transactions.at(-1);
  // A full page may have more below it; a short one reached the chain core's
  // floor.
  const nextCursor =
    rows.length >= options.limit && last
      ? encodeCursor([last.block_number, last.event_index])
      : null;
  return {
    schema_version: 1,
    count: transactions.length,
    next_cursor: nextCursor,
    transactions,
  };
}

export type EvmTransactionAnswer =
  | { kind: "answer"; data: EvmTransactionDetail }
  /** Measured: no transaction with this hash in the chain core's blocks. */
  | { kind: "miss"; floor: number | null; head: number | null }
  /** The hash index has not reached every held block yet. */
  | { kind: "pending" }
  /** The chain core could not answer. */
  | { kind: "unavailable" };

/** One transaction by its 0x hash. The caller validates the hash first. */
export async function loadEvmTransaction(
  env: unknown,
  hash: string,
): Promise<EvmTransactionAnswer> {
  const hex = hash.slice(2).toLowerCase();
  const key = await loadEvmTransactionKeyHotTier(env, hex);
  if (key === null) return { kind: "unavailable" };
  if (key.position === null) {
    if (!key.indexed) return { kind: "pending" };
    const coverage = await chainDetailCoverage(env);
    return {
      kind: "miss",
      floor: coverage?.floor ?? null,
      head: coverage?.head ?? null,
    };
  }
  const { block_number, event_index } = key.position;
  const block = await loadBlockChainEventsHotTier(env, block_number);
  if (block === null) return { kind: "unavailable" };
  const event = block.events.find((e) => e.event_index === event_index);
  const executed = event ? summarizeExecuted(event) : null;
  if (!executed || executed.hash !== `0x${hex}`) return { kind: "unavailable" };
  const extrinsic =
    executed.extrinsic_index === null
      ? null
      : await loadExtrinsicHotTier(
          env,
          `${block_number}-${executed.extrinsic_index}`,
        );
  return {
    kind: "answer",
    data: buildEvmTransaction(executed, block.events, extrinsic?.extrinsic, {
      gas_used: key.position.gas_used,
      logs_bloom: key.position.logs_bloom,
    }),
  };
}
