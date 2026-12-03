// MCP tool `get_subnet_baskets`. Mirrors GET /api/v1/subnets/{netuid}/baskets
// (#12021); the output schema IS the route's own artifact schema.
import { z } from "zod";
import { netuidSchema } from "./shared.ts";
import { SubnetBasketsArtifactSchema } from "../routes/subnet-baskets.ts";

export const GetSubnetBasketsInputSchema = z
  .object({ netuid: netuidSchema() })
  .strict();

export const GetSubnetBasketsOutputSchema = SubnetBasketsArtifactSchema;
