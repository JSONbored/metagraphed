// MCP tool `get_subnet_insider_score`. Mirrors GET
// /api/v1/subnets/{netuid}/insider-score.
//
// The output schema IS the route's ArtifactSchema, so a field rename is a
// compile error here rather than silent drift between the two surfaces.
import { z } from "zod";
import { netuidSchema } from "./shared.ts";
import { SubnetInsiderScoreArtifactSchema } from "../routes/subnet-insider-score.ts";

export const GetSubnetInsiderScoreInputSchema = z
  .object({
    netuid: netuidSchema(),
  })
  .strict();

export const GetSubnetInsiderScoreOutputSchema =
  SubnetInsiderScoreArtifactSchema;
