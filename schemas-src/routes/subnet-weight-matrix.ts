// GET /api/v1/subnets/{netuid}/weight-matrix. Every validator's current
// mechanism-0 weights as shares, and what each miner receives across them,
// computed per request from state.weights through the same native store seam
// the similarity card reads. Until the producer has observed the weights
// family this route serves the schema-stable decline below, never a
// fabricated reading.
import { z } from "zod";

const share = z.number().min(0).max(1);

export const WeightMatrixShareSchema = z
  .object({
    uid: z.int().min(0).describe("The target UID."),
    share: share.describe(
      "The setter's weight on this UID over its whole weight, self-weight included.",
    ),
  })
  .strict()
  .describe("One target and the share of a setter's weight it holds.");

export const WeightMatrixSetterSchema = z
  .object({
    uid: z.int().min(0).describe("The setter's UID."),
    hotkey: z
      .string()
      .nullable()
      .describe(
        "The UID's current hotkey (SS58), or null when its registration is not held.",
      ),
    target_count: z
      .int()
      .min(0)
      .describe(
        "How many UIDs other than its own this setter puts a positive weight on; 0 when its weights sum to zero.",
      ),
    self_share: share
      .nullable()
      .describe(
        "The share of its weight on its own UID; null when it puts none there.",
      ),
    max_share: share
      .nullable()
      .describe("Its largest share on another UID; null when it has none."),
    entropy: share
      .nullable()
      .describe(
        "Normalized Shannon entropy of its shares on other UIDs, from 0 (one target dominates) to 1 (spread evenly); null with fewer than two such targets.",
      ),
    top_targets: z
      .array(WeightMatrixShareSchema)
      .max(10)
      .describe(
        "Its 10 largest shares on other UIDs, largest first, ties by UID ascending.",
      ),
  })
  .strict()
  .describe("One validator's current weights, summarized as shares.");

export const WeightMatrixReceivedSchema = z
  .object({
    uid: z.int().min(0).describe("The receiving UID."),
    setter_count: z
      .int()
      .min(1)
      .describe("How many setters other than itself give it a positive share."),
    share_sum: z
      .number()
      .min(0)
      .describe("The sum of every setter's share on this UID."),
    mean_share: share.describe(
      "share_sum over setter_count of the whole matrix, so a UID one setter weights reads lower than a UID all of them weight.",
    ),
    max_share: share.describe("The largest share any one setter gives it."),
  })
  .strict()
  .describe(
    "One UID and what the subnet's setters give it, self-weights excluded.",
  );

export const WeightMatrixVectorTargetSchema = z
  .object({
    uid: z.int().min(0).describe("The target UID."),
    weight: z.int().min(0).describe("The raw u16 weight the setter put on it."),
    share: share.describe(
      "weight over the setter's whole weight, self-weight included.",
    ),
    self: z.boolean().describe("True on the entry for the setter's own UID."),
  })
  .strict()
  .describe("One entry of a setter's weight vector.");

export const WeightMatrixVectorSchema = z
  .object({
    setter_uid: z.int().min(0).describe("The requested setter's UID."),
    hotkey: z
      .string()
      .nullable()
      .describe(
        "The setter's current hotkey (SS58), or null when its registration is not held.",
      ),
    targets: z
      .array(WeightMatrixVectorTargetSchema)
      .describe(
        "Every positive entry of its vector, its self-weight included, ordered by UID.",
      ),
  })
  .strict()
  .describe("One setter's whole current weight vector.");

export const SubnetWeightMatrixArtifactSchema = z
  .object({
    schema_version: z.int().describe("The artifact's schema version."),
    netuid: z.int().min(0).describe("The subnet."),
    mechanism: z
      .int()
      .min(0)
      .describe(
        "The mechanism whose weights are read; mechanism 0's storage index is the netuid.",
      ),
    observed_at: z
      .string()
      .nullable()
      .describe(
        "When the producer last observed the weights family whole; null on the decline.",
      ),
    /**
     * NULL IS THE DECLINE. 0 is a measurement: the weights family was
     * observed and no validator on this subnet holds a weight row.
     */
    setter_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Setters read -- the subnet's well-formed current weight rows. NULL when no store answered or the weights family has not been observed.",
      ),
    target_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Distinct UIDs any setter puts a positive weight on, self-weights excluded; null on the decline.",
      ),
    truncated: z
      .boolean()
      .describe(
        "True when the subnet held more weight rows than the 256 one reading takes; the lowest UIDs are read.",
      ),
    setters: z
      .array(WeightMatrixSetterSchema)
      .describe("Every setter read, ordered by UID."),
    received: z
      .array(WeightMatrixReceivedSchema)
      .describe(
        "Every UID some setter weights, largest share_sum first, ties by UID ascending.",
      ),
    vector: WeightMatrixVectorSchema.nullable().describe(
      "The ?setter= UID's whole vector; null when no setter was asked for or that UID holds no weight row read.",
    ),
  })
  .strict()
  .describe(
    "A subnet's weight matrix: every validator's current mechanism-0 weights as shares, and what each UID receives across them. Mirrors GET /api/v1/subnets/{netuid}/weight-matrix.",
  );
