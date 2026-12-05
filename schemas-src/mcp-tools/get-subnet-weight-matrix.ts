import { z } from "zod";
import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { SubnetWeightMatrixArtifactSchema } from "../routes/subnet-weight-matrix.ts";
import { netuidSchema } from "./shared.ts";

const RouteQuery_subnets_netuid_weight_matrix =
  ROUTE_QUERY_SCHEMAS["/api/v1/subnets/{netuid}/weight-matrix"];

export const GetSubnetWeightMatrixInputSchema = z
  .object({
    netuid: netuidSchema(),
    // The route's own parameter, so the tool cannot publish another bound.
    setter: RouteQuery_subnets_netuid_weight_matrix.shape.setter,
  })
  .strict();

export const GetSubnetWeightMatrixOutputSchema =
  SubnetWeightMatrixArtifactSchema;
