// MCP tool `get_account_funding`. Mirrors GET
// /api/v1/accounts/{ss58}/funding.
//
// The output schema IS the route's ArtifactSchema, so a field rename is a
// compile error here rather than silent drift between the two surfaces.
import { z } from "zod";
import { ss58Schema } from "./shared.ts";
import { AccountFundingArtifactSchema } from "../routes/account-funding.ts";

export const GetAccountFundingInputSchema = z
  .object({
    ss58: ss58Schema(),
  })
  .strict();

export const GetAccountFundingOutputSchema = AccountFundingArtifactSchema;
