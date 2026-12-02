import { z } from "zod";
import { GammaSpendsArtifactSchema } from "../routes/gamma-spends.ts";

export const GetGammaSpendsInputSchema = z.object({}).strict();

export const GetGammaSpendsOutputSchema = GammaSpendsArtifactSchema;
