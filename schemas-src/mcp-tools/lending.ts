// MCP tools `get_subnet_lending` and `get_account_lending`. Mirror
// GET /api/v1/subnets/{netuid}/lending and GET /api/v1/accounts/{ss58}/lending:
// each output schema is the route's own artifact schema.
import { z } from "zod";
import { netuidSchema, ss58Schema } from "./shared.ts";
import {
  AccountLendingRatesArtifactSchema,
  SubnetLendingArtifactSchema,
} from "../routes/lending.ts";

export const GetSubnetLendingInputSchema = z
  .object({ netuid: netuidSchema() })
  .strict();
export const GetSubnetLendingOutputSchema = SubnetLendingArtifactSchema;

export const GetAccountLendingInputSchema = z
  .object({ ss58: ss58Schema() })
  .strict();
export const GetAccountLendingOutputSchema = AccountLendingRatesArtifactSchema;
