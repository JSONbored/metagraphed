import { z } from "zod";
import { SubnetWeightSimilarityArtifactSchema } from "../routes/subnet-weight-similarity.ts";
import { netuidSchema } from "./shared.ts";

export const GetSubnetWeightSimilarityInputSchema = z
  .object({
    netuid: netuidSchema(),
  })
  .strict();

export const GetSubnetWeightSimilarityOutputSchema =
  SubnetWeightSimilarityArtifactSchema;
