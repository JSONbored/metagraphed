// The published source policies a maintainer has reviewed, and the sources that
// were read and wait for a review or cannot support a policy.
//
// THE FILE IS THE GATE. registry/treasury-reviewed.json holds what a
// maintainer has reviewed, each record with the date of that review, and is
// the only file a finding is published from. registry/treasury-candidates.json
// holds the rest. A candidate's finding is there for the reviewer to check:
// it is validated here and dropped, so no surface can be handed it. Promoting
// one is a maintainer moving it to the reviewed file with a review date.
import { z } from "zod";
import candidateSources from "../registry/treasury-candidates.json" with { type: "json" };
import reviewedSources from "../registry/treasury-reviewed.json" with { type: "json" };
import {
  TreasuryMinerPayoutsSchema,
  TreasuryObservedChangeSchema,
  TreasuryRecipientSchema,
  TreasuryUnsupportedReasonSchema,
  TreasuryWeightPolicySchema,
} from "../schemas-src/treasury.ts";
import { round9 } from "./lib/rao.ts";

/** Which source was read, at which commit, for which registration. */
const ReadSchema = z
  .object({
    netuid: z.int().min(0).max(65535),
    registered_at_block: z.int().nonnegative(),
    source_url: z.url().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/),
    read_at_sha: z.string().regex(/^[0-9a-f]{40}$/),
    observed_at: z.iso.datetime(),
  })
  .strict();

const FindingSchema = z
  .object({
    /** Null when the policy names several recipients. */
    treasury_address: z.string().min(1).nullable(),
    declared_share: z.number().min(0).max(1),
    weight_policy: TreasuryWeightPolicySchema,
    miner_payouts: TreasuryMinerPayoutsSchema.omit({ share: true }),
    source_label: z.string().min(1).optional(),
    recipients: z
      .array(TreasuryRecipientSchema.omit({ share: true }))
      .min(1)
      .optional(),
    scope_note: z.string().min(1).optional(),
    observed_changes: z.array(TreasuryObservedChangeSchema).min(1).optional(),
    /** The declared and the observed share have the same recipients and base. */
    comparable: z.boolean().optional(),
  })
  .strict();

const ReceiptSchema = ReadSchema.extend({
  ...FindingSchema.shape,
  reviewed_at: z.iso.datetime(),
}).strict();

const CandidateSchema = ReadSchema.extend({
  evidence_path: z.string().min(1),
  /** For the reviewer; never served. */
  note: z.string().min(1),
  unsupported_reason: TreasuryUnsupportedReasonSchema.nullable(),
  finding: FindingSchema.nullable(),
}).strict();

type Read = z.infer<typeof ReadSchema>;
type Finding = z.infer<typeof FindingSchema>;

const keyOf = (read: Pick<Read, "netuid" | "source_url">) =>
  `${read.netuid}:${read.source_url}`;

const rising = (blocks: { block_number: number }[]) =>
  blocks.every(
    ({ block_number }, index) =>
      index === 0 || block_number > blocks[index - 1]!.block_number,
  );

/** Whether the recipients are the ones the policy and the payouts name, each
 * registered under this registration before the first epoch, and add up. */
function recipientsAgree(read: Read, finding: Finding): boolean {
  const { recipients, weight_policy: policy, miner_payouts: payout } = finding;
  if (policy.recipient_uid !== payout.recipient_uid) return false;
  if (!recipients)
    return (
      policy.recipient_uid !== undefined && finding.treasury_address !== null
    );
  const single = recipients.length === 1 ? recipients[0]! : null;
  const total = recipients.reduce(
    (sum, recipient) => sum + BigInt(recipient.alpha_raw),
    0n,
  );
  return (
    policy.recipient_uid === single?.uid &&
    finding.treasury_address === (single?.hotkey ?? null) &&
    new Set(recipients.map((recipient) => recipient.uid)).size ===
      recipients.length &&
    total === BigInt(payout.recipient_alpha_raw) &&
    recipients.every(
      ({ uid_registered_at_block: registered }) =>
        registered >= read.registered_at_block &&
        registered <= payout.epochs[0]!.block_number,
    )
  );
}

function coherent(read: Read, finding: Finding): boolean {
  const payout = finding.miner_payouts;
  const denominator = BigInt(payout.total_miner_alpha_raw);
  return (
    payout.epochs[0]!.block_number >= read.registered_at_block &&
    rising(payout.epochs) &&
    finding.declared_share <= finding.weight_policy.fallback_share &&
    denominator > 0n &&
    BigInt(payout.recipient_alpha_raw) <= denominator &&
    recipientsAgree(read, finding) &&
    (finding.observed_changes ?? []).every(
      (change) => change.block_number >= read.registered_at_block,
    ) &&
    rising(finding.observed_changes ?? [])
  );
}

const shareOf = (part: string, whole: string) =>
  round9(Number(BigInt(part)) / Number(BigInt(whole)));

export function parseReviewedTreasurySources(input: unknown) {
  const seen = new Set<string>();
  return z
    .array(ReceiptSchema)
    .parse(input)
    .map((receipt) => {
      const key = keyOf(receipt);
      const payout = receipt.miner_payouts;
      const observed = Date.parse(receipt.observed_at);
      const reviewed = Date.parse(receipt.reviewed_at);
      if (seen.has(key) || observed > reviewed || !coherent(receipt, receipt))
        throw new Error(`Invalid reviewed treasury evidence for ${key}`);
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
          share: shareOf(
            payout.recipient_alpha_raw,
            payout.total_miner_alpha_raw,
          ),
        },
        ...(receipt.recipients
          ? {
              recipients: receipt.recipients.map((recipient) => ({
                ...recipient,
                share: shareOf(
                  recipient.alpha_raw,
                  payout.total_miner_alpha_raw,
                ),
              })),
            }
          : {}),
      };
    });
}

export type ReviewedTreasurySource = ReturnType<
  typeof parseReviewedTreasurySources
>[number];

/**
 * The sources read and not reviewed, as their read status alone. Each is
 * either supportable, with a finding for the reviewer, or not, with the
 * reason: never both, and never a source a maintainer has already reviewed
 * for the same registration.
 */
export function parseTreasuryCandidates(
  input: unknown,
  reviewed: readonly ReviewedTreasurySource[] = [],
) {
  const seen = new Set(
    reviewed.map((row) => `${keyOf(row)}:${row.registered_at_block}`),
  );
  return z
    .array(CandidateSchema)
    .parse(input)
    .map((candidate) => {
      const key = `${keyOf(candidate)}:${candidate.registered_at_block}`;
      if (
        seen.has(key) ||
        (candidate.finding === null) ===
          (candidate.unsupported_reason === null) ||
        (candidate.finding !== null && !coherent(candidate, candidate.finding))
      )
        throw new Error(`Invalid treasury candidate for ${key}`);
      seen.add(key);
      const observed = Date.parse(candidate.observed_at);
      return {
        netuid: candidate.netuid,
        registered_at_block: candidate.registered_at_block,
        source_url: candidate.source_url,
        read_at_sha: candidate.read_at_sha,
        evidence_path: candidate.evidence_path,
        review_state: "candidate",
        first_seen: observed,
        observed_at: observed,
        unsupported_reason: candidate.unsupported_reason,
      };
    });
}

export type TreasuryCandidate = ReturnType<
  typeof parseTreasuryCandidates
>[number];

export const REVIEWED_TREASURY_SOURCES =
  parseReviewedTreasurySources(reviewedSources);

export const TREASURY_CANDIDATES = parseTreasuryCandidates(
  candidateSources,
  REVIEWED_TREASURY_SOURCES,
);
