import { z } from "zod";
import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { SubnetPoolArtifactSchema } from "../routes/market-economics.ts";
import { netuidSchema } from "./shared.ts";

export const GetSubnetPoolInputSchema = z
  .object({
    netuid: netuidSchema(),
    window: ROUTE_QUERY_SCHEMAS["/api/v1/subnets/{netuid}/pool"].shape.window,
  })
  .strict();

export const GetSubnetPoolOutputSchema = SubnetPoolArtifactSchema;
