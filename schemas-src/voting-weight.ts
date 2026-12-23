import { z } from "zod";

/**
 * One membership's metagraph voting weight, under one name everywhere.
 *
 * The same quantity is `stake_tao` on the metagraph, validator and registration
 * rows and `stake_alpha` on the validator ones (#14231). Neither name says what
 * it is, and both stay for existing callers.
 */
export const votingWeightSchema = () =>
  z
    .number()
    .nullable()
    .optional()
    .describe(
      "This membership's metagraph voting weight in the subnet: alpha plus tao_weight times root, and TAO on root. The one name for the value other fields carry as stake_tao or stake_alpha. It is not a holding: do not price it or sum it across subnets.",
    );
