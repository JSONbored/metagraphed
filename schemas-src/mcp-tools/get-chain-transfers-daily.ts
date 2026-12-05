// MCP tool `get_chain_transfers_daily`. Mirrors GET
// /api/v1/chain/transfers/daily.
//
// The input is the route's own query schema and the output schema IS the
// route's ArtifactSchema, so a bound or field change is one edit that reaches
// both surfaces rather than silent drift between them.
import { z } from "zod";
import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { ChainTransfersDailyArtifactSchema } from "../routes/chain-transfers-daily.ts";

const RouteQuery_chain_transfers_daily =
  ROUTE_QUERY_SCHEMAS["/api/v1/chain/transfers/daily"];

export const GetChainTransfersDailyInputSchema = z
  .object({
    days: RouteQuery_chain_transfers_daily.shape.days,
  })
  .strict();

export const GetChainTransfersDailyOutputSchema =
  ChainTransfersDailyArtifactSchema;
