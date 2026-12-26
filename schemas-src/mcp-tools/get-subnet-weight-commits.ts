import { z } from "zod";
import { SubnetWeightCommitsArtifactSchema } from "../routes/subnet-weight-commits.ts";
import { netuidSchema } from "./shared.ts";

export const GetSubnetWeightCommitsInputSchema = z
  .object({
    netuid: netuidSchema(),
  })
  .strict();

export const GetSubnetWeightCommitsOutputSchema =
  SubnetWeightCommitsArtifactSchema;
