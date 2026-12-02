import { z } from "zod";
import { ChainEconomicsArtifactSchema } from "../routes/market-economics.ts";

export const GetChainEconomicsInputSchema = z.object({}).strict();

export const GetChainEconomicsOutputSchema = ChainEconomicsArtifactSchema;
