// MCP tools `get_subnet_alpha_pools`, `get_alpha_pool_holders` and
// `get_alpha_pool_history`. Mirror GET /api/v1/subnets/{netuid}/alpha-pools,
// .../alpha-pools/{hotkey} and .../alpha-pools/{hotkey}/history.
//
// Each output schema IS the route's ArtifactSchema, so a field rename is a
// compile error here rather than silent drift between the two surfaces.
import { z } from "zod";
import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { accountKeySchema, netuidSchema } from "./shared.ts";
import {
  AlphaPoolHistoryArtifactSchema,
  AlphaPoolHoldersArtifactSchema,
  SubnetAlphaPoolsArtifactSchema,
} from "../routes/subnet-alpha-pools.ts";

export const GetSubnetAlphaPoolsInputSchema = z
  .object({
    netuid: netuidSchema(),
  })
  .strict();

export const GetSubnetAlphaPoolsOutputSchema = SubnetAlphaPoolsArtifactSchema;

export const GetAlphaPoolHoldersInputSchema = z
  .object({
    netuid: netuidSchema(),
    hotkey: accountKeySchema("hotkey"),
  })
  .strict();

export const GetAlphaPoolHoldersOutputSchema = AlphaPoolHoldersArtifactSchema;

export const GetAlphaPoolHistoryInputSchema = z
  .object({
    netuid: netuidSchema(),
    hotkey: accountKeySchema("hotkey"),
    ...ROUTE_QUERY_SCHEMAS[
      "/api/v1/subnets/{netuid}/alpha-pools/{hotkey}/history"
    ].shape,
  })
  .strict();

export const GetAlphaPoolHistoryOutputSchema = AlphaPoolHistoryArtifactSchema;
