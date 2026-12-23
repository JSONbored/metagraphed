// MCP tool `get_subnet_emission_recipients`. Mirrors GET
// /api/v1/subnets/{netuid}/emission-recipients, whose artifact schema is its
// output schema.
import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { SubnetEmissionRecipientsArtifactSchema } from "../routes/subnet-emission-recipients.ts";
import { netuidSchema } from "./shared.ts";

export const GetSubnetEmissionRecipientsInputSchema = ROUTE_QUERY_SCHEMAS[
  "/api/v1/subnets/{netuid}/emission-recipients"
]
  .extend({ netuid: netuidSchema() })
  .strict();

export const GetSubnetEmissionRecipientsOutputSchema =
  SubnetEmissionRecipientsArtifactSchema;
