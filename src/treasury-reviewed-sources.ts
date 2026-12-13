import { z } from "zod";
import reviewedSources from "../registry/treasury-reviewed.json" with { type: "json" };
import {
  TreasuryMinerPayoutsSchema,
  TreasuryWeightPolicySchema,
} from "../schemas-src/treasury.ts";
import { round9 } from "./lib/rao.ts";

const ReceiptSchema = z
  .object({
    netuid: z.int().min(0).max(65535),
    registered_at_block: z.int().nonnegative(),
    source_url: z.url().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/),
    read_at_sha: z.string().regex(/^[0-9a-f]{40}$/),
    observed_at: z.iso.datetime(),
    reviewed_at: z.iso.datetime(),
    treasury_address: z.string().min(1),
    declared_share: z.number().min(0).max(1),
    weight_policy: TreasuryWeightPolicySchema,
    miner_payouts: TreasuryMinerPayoutsSchema.omit({ share: true }),
  })
  .strict();

export function parseReviewedTreasurySources(input: unknown) {
  const seen = new Set<string>();
  return z
    .array(ReceiptSchema)
    .parse(input)
    .map((receipt) => {
      const key = `${receipt.netuid}:${receipt.source_url}`;
      const payout = receipt.miner_payouts;
      const denominator = BigInt(payout.total_miner_alpha_raw);
      const numerator = BigInt(payout.recipient_alpha_raw);
      const observed = Date.parse(receipt.observed_at);
      const reviewed = Date.parse(receipt.reviewed_at);
      if (
        seen.has(key) ||
        payout.epochs[0].block_number < receipt.registered_at_block ||
        observed > reviewed ||
        receipt.declared_share > receipt.weight_policy.fallback_share ||
        payout.recipient_uid !== receipt.weight_policy.recipient_uid ||
        denominator === 0n ||
        numerator > denominator ||
        payout.epochs.some(
          ({ block_number }, index, epochs) =>
            index > 0 && block_number <= epochs[index - 1].block_number,
        )
      ) {
        throw new Error(`Invalid reviewed treasury evidence for ${key}`);
      }
      seen.add(key);
      return {
        ...receipt,
        found: true,
        applies_to: "validator-weight",
        review_state: "reviewed",
        evidence_path: receipt.weight_policy.policy_path,
        first_seen: observed,
        observed_at: observed,
        reviewed_at: reviewed,
        miner_payouts: {
          ...payout,
          share: round9(Number(numerator) / Number(denominator)),
        },
      };
    });
}

export type ReviewedTreasurySource = ReturnType<
  typeof parseReviewedTreasurySources
>[number];

export const REVIEWED_TREASURY_SOURCES =
  parseReviewedTreasurySources(reviewedSources);
