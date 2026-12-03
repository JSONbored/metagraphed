// MCP tool `get_validator_basket_history`. Mirrors GET
// /api/v1/validators/{hotkey}/basket/history (#12020); the output schema IS
// the route's own artifact schema, and the custom window's arguments are the
// route's own query parameters.
import { z } from "zod";
import { accountKeySchema } from "./shared.ts";
import { ValidatorBasketHistoryArtifactSchema } from "../routes/validator-baskets.ts";
import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";

const query = ROUTE_QUERY_SCHEMAS["/api/v1/validators/{hotkey}/basket/history"];

export const GetValidatorBasketHistoryInputSchema = z
  .object({
    hotkey: accountKeySchema("hotkey"),
    block_start: query.shape.block_start,
    block_end: query.shape.block_end,
  })
  .strict();

export const GetValidatorBasketHistoryOutputSchema =
  ValidatorBasketHistoryArtifactSchema;
