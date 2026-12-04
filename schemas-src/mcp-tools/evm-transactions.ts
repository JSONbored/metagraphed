// MCP tools `list_evm_transactions` and `get_evm_transaction`.
// Mirror GET /api/v1/evm/transactions and /api/v1/evm/transactions/{hash};
// each output schema IS the route's artifact schema.
import { z } from "zod";
import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import {
  EvmTransactionArtifactSchema,
  EvmTransactionsArtifactSchema,
} from "../routes/evm-transactions.ts";

const RouteQuery_evm_transactions =
  ROUTE_QUERY_SCHEMAS["/api/v1/evm/transactions"];

export const ListEvmTransactionsInputSchema = z
  .object({
    cursor: RouteQuery_evm_transactions.shape.cursor,
    limit: RouteQuery_evm_transactions.shape.limit,
  })
  .strict();
export type ListEvmTransactionsInput = z.infer<
  typeof ListEvmTransactionsInputSchema
>;

export const ListEvmTransactionsOutputSchema = EvmTransactionsArtifactSchema;

export const GetEvmTransactionInputSchema = z
  .object({
    hash: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/)
      .describe("The Ethereum transaction hash: 0x and 64 hex characters.")
      .meta({
        examples: [
          "0x072e35a2d178b5ad4b090ae0505f3f70c3f794ccc2d42cca2d026963d49275c8",
        ],
      }),
  })
  .strict();
export type GetEvmTransactionInput = z.infer<
  typeof GetEvmTransactionInputSchema
>;

export const GetEvmTransactionOutputSchema = EvmTransactionArtifactSchema;
