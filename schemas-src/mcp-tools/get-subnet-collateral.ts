import { z } from "zod";
import { SubnetCollateralArtifactSchema } from "../routes/subnet-collateral.ts";
import { netuidSchema } from "./shared.ts";

export const GetSubnetCollateralInputSchema = z
  .object({
    netuid: netuidSchema(),
  })
  .strict();

export const GetSubnetCollateralOutputSchema = SubnetCollateralArtifactSchema;
