import { z } from "zod";
import { SubnetWeightDelegatesArtifactSchema } from "../routes/market-economics.ts";
import { netuidSchema } from "./shared.ts";

export const GetSubnetWeightDelegatesInputSchema = z
  .object({
    netuid: netuidSchema(),
  })
  .strict();

export const GetSubnetWeightDelegatesOutputSchema =
  SubnetWeightDelegatesArtifactSchema;
