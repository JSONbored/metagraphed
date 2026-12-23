// #10933: how a surface is allowed to talk about a subnet's treasury allocation.
//
// Sibling of schemas-src/attribution.ts, and for the same reason: the claim
// "this team quietly takes a cut of miner emission" is not retractable once an
// agent has quoted it, so the shape has to make the unsupportable version
// unserialisable rather than merely discouraged.
//
// THE FRAMING THIS FILE ENFORCES. A treasury allocation written into a public
// repo is a DISCLOSED BUSINESS MODEL, not a discovery. Most subnets take none,
// and for most of the rest the declared share will match what the chain shows.
// The publishable signal is `declared_matches_observed`, and agreement is the
// normal, expected, prominently-published answer.
//
// THREE STATES THAT MUST NOT COLLAPSE INTO TWO:
//
//   nobody has read this repo          -> no record at all
//   read at a commit, found nothing    -> a record with `found: false`
//   read at a commit, found a cut      -> a record with the finding
//
// The middle one is evidence. The first is silence. A surface that renders both
// as "no treasury cut" is making a claim about every subnet nobody got to.
import { z } from "zod";

/** What the allocation is taken out of. Narrow on purpose: each value names a
 * place in a codebase a reviewer can go and look at. */
export const TREASURY_APPLIES_TO_VALUES = [
  "miner-emission",
  "validator-emission",
  "validator-weight",
  "payout",
  "fee",
] as const;
export const TreasuryAppliesToSchema = z.enum(TREASURY_APPLIES_TO_VALUES);

/**
 * How far a reading has got through the human gate.
 *
 * DELIBERATELY NOT the registry's community-submitted/maintainer-reviewed/
 * rejected vocabulary. That axis is about a contribution somebody offered; this
 * one is about a machine reading nobody offered, promoted by a maintainer from
 * a private lane. Sharing the words would imply a shared workflow and invite a
 * contributor to think they can submit one.
 */
export const TREASURY_REVIEW_STATES = [
  "candidate",
  "reviewed",
  "rejected",
] as const;
export const TreasuryReviewStateSchema = z.enum(TREASURY_REVIEW_STATES);

/**
 * Why a source that was read supports no policy. A statement about the source
 * and the read, never about the subnet: none of these says that a treasury
 * share exists, or that one does not.
 */
export const TREASURY_UNSUPPORTED_REASONS = [
  "no-fixed-share",
  "recipient-not-pinned",
  "earlier-registration",
  "mutable-condition",
] as const;
export const TreasuryUnsupportedReasonSchema = z
  .enum(TREASURY_UNSUPPORTED_REASONS)
  .describe(
    "Why the source that was read cannot support a share, which stays unknown. `no-fixed-share`: it routes only what no work earned, or a remainder, and sets no share of all miner weight. `recipient-not-pinned`: its recipient is named only somewhere that can change without a commit. `earlier-registration`: it describes a previous registration of the netuid. `mutable-condition`: it applies only while a setting outside the repository is on. None of these says whether the subnet has a treasury.",
  );

const alphaRaw = z.string().regex(/^(0|[1-9][0-9]{0,28})$/);

/** One account a policy pays, bound to its UID's own registration. */
export const TreasuryRecipientSchema = z
  .object({
    uid: z.int().min(0).max(65535),
    hotkey: z.string().min(1),
    coldkey: z.string().min(1),
    uid_registered_at_block: z.int().nonnegative(),
    alpha_raw: alphaRaw,
    share: z.number().min(0).max(1),
  })
  .strict()
  .describe(
    "One recipient the source names, matched on chain by hotkey, with its part of the miner incentive in the listed epochs.",
  );

/** Where the observed share moved to a new level. */
export const TreasuryObservedChangeSchema = z
  .object({
    block_number: z.int().nonnegative(),
    share: z.number().min(0).max(1),
  })
  .strict()
  .describe(
    "The first epoch read at a new level of the recipients' share. Found by sampling finalized epochs, so an earlier brief change can be missed.",
  );

export const TreasuryWeightPolicySchema = z
  .object({
    recipient_uid: z
      .int()
      .min(0)
      .max(65535)
      .optional()
      .describe("Absent when the policy names several; see `recipients`."),
    fallback_share: z.number().min(0).max(1),
    unallocated_weight_returns_to_treasury: z.boolean(),
    policy_path: z.string().min(1),
    fallback_path: z.string().min(1),
  })
  .strict();

export const TreasuryMinerPayoutsSchema = z
  .object({
    recipient_uid: z
      .int()
      .min(0)
      .max(65535)
      .optional()
      .describe("Absent when the policy names several; see `recipients`."),
    recipient_alpha_raw: alphaRaw.describe("Every recipient's, summed."),
    total_miner_alpha_raw: alphaRaw,
    share: z.number().min(0).max(1),
    epochs: z
      .array(
        z
          .object({
            block_number: z.int().nonnegative(),
            block_hash: z.string().regex(/^0x[0-9a-f]{64}$/),
            event_index: z.int().nonnegative(),
          })
          .strict(),
      )
      .min(1)
      .max(32),
  })
  .strict()
  .describe(
    "Finalized SubtensorModule.IncentiveAlphaEmittedToMiners observations. The denominator is all miner incentive alpha in the listed epochs.",
  );

/**
 * The citation. `read_at_sha` is required and that is the whole point: a branch
 * moves under a claim, so the evidence for a finding is the commit that was
 * HEAD when it was read. A reading without one cannot be constructed.
 */
export const TreasuryEvidenceSchema = z
  .object({
    source_url: z.string().meta({
      description:
        "The public repository surface that was read. Points at a branch, correctly — a human clicks this and wants the current code. The pinned half is `read_at_sha`.",
    }),
    read_at_sha: z.string().min(7).meta({
      description:
        "The commit that was HEAD when this repo was read. THE CITATION: it is what makes the finding re-derivable by someone who does not trust us, and what a re-read diffs against to know the repo moved.",
    }),
    evidence_path: z.string().nullable().optional().meta({
      description:
        "Where in the repo, so a reviewer opens the right file rather than the whole project.",
    }),
    observed_at: z.string().meta({
      description:
        "When this reading was taken. A citation without a date cannot be aged out, and a repo that has moved since is exactly what re-reading exists to catch.",
    }),
  })
  .strict();

// The WRITE-side schema (a reading as an extractor produces it) deliberately
// does not live here. The extractor runs in metagraphed-infra against
// DATABASE_URL with no route in front of it, so a Zod schema in this repo could
// not gate it -- the enforcement that actually fires is the CHECK constraints
// on `app.treasury_readings` in migrations/postgres/0012_economic_history.sql,
// which refuse a finding with
// nothing found and a non-finding carrying a share. A copy here would be a
// second statement of the same rules that nothing validates against.
