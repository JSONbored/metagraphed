// MCP tool `get_subnet_insider_signals`. Mirrors GET
// /api/v1/subnets/{netuid}/insider-signals.
//
// The output schema IS the route's ArtifactSchema, so a field rename is a
// compile error here rather than silent drift between the two surfaces.
import { z } from "zod";
import { netuidSchema } from "./shared.ts";
import { SubnetInsiderSignalsArtifactSchema } from "../routes/subnet-insider-signals.ts";

export const GetSubnetInsiderSignalsInputSchema = z
  .object({
    netuid: netuidSchema(),
  })
  .strict();

export const GetSubnetInsiderSignalsOutputSchema =
  SubnetInsiderSignalsArtifactSchema;
