// MCP tool `get_subnet_timeline`. Mirrors GET
// /api/v1/subnets/{netuid}/timeline.
//
// The output schema IS the route's ArtifactSchema, so a field rename is a
// compile error here rather than silent drift between the two surfaces.
import { z } from "zod";
import { netuidSchema } from "./shared.ts";
import { SubnetTimelineArtifactSchema } from "../routes/subnet-timeline.ts";

export const GetSubnetTimelineInputSchema = z
  .object({
    netuid: netuidSchema(),
  })
  .strict();

export const GetSubnetTimelineOutputSchema = SubnetTimelineArtifactSchema;
