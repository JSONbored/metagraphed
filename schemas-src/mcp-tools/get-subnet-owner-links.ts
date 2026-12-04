// MCP tool `get_subnet_owner_links`. Mirrors GET
// /api/v1/subnets/{netuid}/owner-links.
//
// The output schema IS the route's ArtifactSchema, so a field rename is a
// compile error here rather than silent drift between the two surfaces.
import { z } from "zod";
import { netuidSchema } from "./shared.ts";
import { SubnetOwnerLinksArtifactSchema } from "../routes/subnet-owner-links.ts";

export const GetSubnetOwnerLinksInputSchema = z
  .object({
    netuid: netuidSchema(),
  })
  .strict();

export const GetSubnetOwnerLinksOutputSchema = SubnetOwnerLinksArtifactSchema;
