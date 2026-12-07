// MCP tool `get_chain_tokenomics`. Mirrors GET /api/v1/chain/tokenomics.
//
// The output schema IS the route's ArtifactSchema, so a field change is one
// edit that reaches both surfaces. No arguments: the route takes none, and the
// answer is one network-wide reading at one block.
import { z } from "zod";
import { ChainTokenomicsArtifactSchema } from "../routes/chain-tokenomics.ts";

export const GetChainTokenomicsInputSchema = z.object({}).strict();
export type GetChainTokenomicsInput = z.infer<
  typeof GetChainTokenomicsInputSchema
>;

export const GetChainTokenomicsOutputSchema = ChainTokenomicsArtifactSchema;
export type GetChainTokenomicsOutput = z.infer<
  typeof GetChainTokenomicsOutputSchema
>;
