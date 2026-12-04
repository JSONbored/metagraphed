// GET /api/v1/evm/transactions + /api/v1/evm/transactions/{hash}: the EVM
// transaction explorer, read from the chain core's Ethereum.Executed and
// EVM.Log events, its Ethereum.transact extrinsics and the hash index of
// migration 0118 (src/evm-transactions.ts). No static file.
import { z } from "zod";

const H160 = z.string().regex(/^0x[0-9a-f]{40}$/);
const H256 = z.string().regex(/^0x[0-9a-f]{64}$/);
const HEX = z.string().regex(/^0x(?:[0-9a-f]{2})*$/);
const DECIMAL = z.string().regex(/^\d+$/);

export const EvmTransactionSummarySchema = z
  .object({
    hash: H256.describe("The Ethereum transaction hash."),
    block_number: z.int().min(0).describe("The block the transaction ran in."),
    event_index: z
      .int()
      .min(0)
      .describe("The index of its Ethereum.Executed event in that block."),
    extrinsic_index: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The index of the Ethereum.transact extrinsic that carried it. Null when the event names none.",
      ),
    observed_at: z
      .int()
      .min(0)
      .nullable()
      .describe("The block's time, epoch milliseconds."),
    from: H160.nullable().describe("The sender's EVM address."),
    to: H160.nullable().describe(
      "The recipient's EVM address: the called contract or account, or the new contract's address on a create.",
    ),
    status: z
      .enum(["success", "reverted", "error", "fatal"])
      .nullable()
      .describe(
        "How the transaction ended: Ethereum.Executed's exit reason (Succeed, Revert, Error or Fatal). Null when the event's reason cannot be read.",
      ),
    exit_reason: z
      .string()
      .nullable()
      .describe(
        "The exit reason's detail, such as Stopped, Returned, Reverted or OutOfGas.",
      ),
  })
  .describe("One EVM transaction from its Ethereum.Executed event.");

export const EvmLogSchema = z
  .object({
    index: z
      .int()
      .min(0)
      .describe("The log's position among this transaction's logs, from 0."),
    event_index: z
      .int()
      .min(0)
      .describe("The index of its EVM.Log event in the block."),
    address: H160.nullable().describe("The contract that emitted the log."),
    topics: z.array(H256).describe("The log's topics, in order."),
    data: HEX.nullable().describe("The log's data, 0x hex."),
  })
  .describe("One log the transaction emitted (an EVM.Log event).");

export const EvmTransactionsArtifactSchema = z
  .object({
    schema_version: z.literal(1),
    count: z.int().min(0).describe("Transactions on this page."),
    next_cursor: z
      .string()
      .nullable()
      .describe(
        "Pass back as ?cursor= for the next, older page. Null when the page is short: it reached the oldest block the chain core holds.",
      ),
    transactions: z
      .array(EvmTransactionSummarySchema)
      .describe("The newest EVM transactions first."),
  })
  .describe(
    "The newest EVM transactions, from the chain core's Ethereum.Executed events.",
  );

export type EvmTransactionsArtifact = z.infer<
  typeof EvmTransactionsArtifactSchema
>;

export const EvmTransactionArtifactSchema = EvmTransactionSummarySchema.extend({
  schema_version: z.literal(1),
  type: z
    .string()
    .nullable()
    .describe(
      "The signed transaction's type, lowercased from its TransactionV3 variant: legacy, eip2930, eip1559 or a later one. Null when the transact extrinsic could not be read.",
    ),
  action: z
    .enum(["call", "create"])
    .nullable()
    .describe(
      "Whether the transaction called an address or created a contract.",
    ),
  contract_address: H160.nullable().describe(
    "The created contract's address on a create, else null.",
  ),
  chain_id: DECIMAL.nullable().describe(
    "The EIP-155 chain id the transaction signed for. Null on a legacy transaction.",
  ),
  nonce: DECIMAL.nullable().describe("The sender's nonce, exact decimal."),
  value: DECIMAL.nullable().describe("The value sent, in wei, exact decimal."),
  gas_limit: DECIMAL.nullable().describe("The gas limit, exact decimal."),
  gas_price: DECIMAL.nullable().describe(
    "The gas price in wei on a legacy or EIP-2930 transaction, else null.",
  ),
  max_fee_per_gas: DECIMAL.nullable().describe(
    "The EIP-1559 fee cap in wei, else null.",
  ),
  max_priority_fee_per_gas: DECIMAL.nullable().describe(
    "The EIP-1559 priority fee cap in wei, else null.",
  ),
  input: HEX.nullable().describe("The call data, 0x hex."),
  gas_used: z
    .int()
    .min(0)
    .nullable()
    .describe(
      "The gas the transaction used, from its receipt (Ethereum.CurrentReceipts at the block). Null until the chain-core lane has posted the block's receipts, never 0.",
    ),
  logs_bloom: z
    .string()
    .regex(/^0x[0-9a-f]{512}$/)
    .nullable()
    .describe("The receipt's 2048-bit logs bloom, null as gas_used is."),
  log_count: z.int().min(0).describe("How many logs it emitted."),
  logs: z.array(EvmLogSchema).describe("Its logs, in order."),
}).describe(
  "One EVM transaction by hash: its Ethereum.Executed event, the signed transaction from its Ethereum.transact extrinsic, its EVM.Log events and its receipt.",
);

export type EvmTransactionArtifact = z.infer<
  typeof EvmTransactionArtifactSchema
>;
