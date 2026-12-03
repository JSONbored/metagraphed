// MCP tool `get_basket_returns`. Mirrors GET /api/v1/chain/baskets/returns
// (#12020): every fund's return over one shared period. The arguments are
// the route's own query parameters and the output schema IS its artifact.
import { z } from "zod";
import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { BasketReturnsArtifactSchema } from "../routes/validator-baskets.ts";

const query = ROUTE_QUERY_SCHEMAS["/api/v1/chain/baskets/returns"];

export const GetBasketReturnsInputSchema = z
  .object({
    window: query.shape.window,
    block_start: query.shape.block_start,
    block_end: query.shape.block_end,
    rank_by: query.shape.rank_by,
  })
  .strict();

export const GetBasketReturnsOutputSchema = BasketReturnsArtifactSchema;
