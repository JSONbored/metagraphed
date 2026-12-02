import { z } from "zod";
import { SubnetPoolArtifactSchema } from "../routes/market-economics.ts";
import { netuidSchema } from "./shared.ts";

export const GetSubnetPoolInputSchema = z
  .object({
    netuid: netuidSchema(),
  })
  .strict();

export const GetSubnetPoolOutputSchema = SubnetPoolArtifactSchema;
