import { z } from "zod";
import { AccountGammaArtifactSchema } from "../routes/account-gamma.ts";
import { ss58Schema } from "./shared.ts";

export const GetAccountGammaInputSchema = z
  .object({
    ss58: ss58Schema(),
  })
  .strict();

export const GetAccountGammaOutputSchema = AccountGammaArtifactSchema;
