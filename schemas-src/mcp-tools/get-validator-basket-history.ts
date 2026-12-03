// MCP tool `get_validator_basket_history`. Mirrors GET
// /api/v1/validators/{hotkey}/basket/history (#12020); the output schema IS
// the route's own artifact schema.
import { z } from "zod";
import { accountKeySchema } from "./shared.ts";
import { ValidatorBasketHistoryArtifactSchema } from "../routes/validator-baskets.ts";

export const GetValidatorBasketHistoryInputSchema = z
  .object({ hotkey: accountKeySchema("hotkey") })
  .strict();

export const GetValidatorBasketHistoryOutputSchema =
  ValidatorBasketHistoryArtifactSchema;
