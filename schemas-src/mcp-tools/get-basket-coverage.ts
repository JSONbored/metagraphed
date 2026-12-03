// MCP tool `get_basket_coverage`. Mirrors GET /api/v1/chain/baskets/coverage
// (#12020): the basket history's backfill report. The output schema IS the
// route's own artifact schema.
import { z } from "zod";
import { BasketCoverageArtifactSchema } from "../routes/validator-baskets.ts";

export const GetBasketCoverageInputSchema = z.object({}).strict();

export const GetBasketCoverageOutputSchema = BasketCoverageArtifactSchema;
