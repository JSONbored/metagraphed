import { z } from "zod";
import { AccountAutostakeArtifactSchema } from "../routes/account-autostake.ts";
import { ss58Schema } from "./shared.ts";

export const GetAccountAutostakeInputSchema = z
  .object({
    ss58: ss58Schema(),
  })
  .strict();

export const GetAccountAutostakeOutputSchema = AccountAutostakeArtifactSchema;
