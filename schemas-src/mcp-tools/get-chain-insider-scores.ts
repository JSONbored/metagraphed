// MCP tool `get_chain_insider_scores`. Mirrors GET
// /api/v1/chain/insider-scores; the output schema is the route's own.
import { z } from "zod";
import { ChainInsiderScoresArtifactSchema } from "../routes/chain-insider-scores.ts";

export const GetChainInsiderScoresInputSchema = z.object({}).strict();

export const GetChainInsiderScoresOutputSchema =
  ChainInsiderScoresArtifactSchema;
