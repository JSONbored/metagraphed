// GET /api/v1/subnets/{netuid}/insider-signals: measured shares of what a
// subnet pays or records -- validator stake, weight, dividends, miner
// incentive, registrations -- held by its owner-linked set (the owner's keys
// and the accounts the owner-links route lists). Modeled from
// src/insider-signals.ts's builder.
//
// `signal_count` is NULLABLE for one reason: before the producer has
// observed the families a read rests on the route declines rather than
// answers, and a decline carries an empty list with the count null -- so a
// signal's 0 is a MEASURED zero. A single signal whose input is missing is
// null with its reason in `missing`.
import { z } from "zod";

const block = z.int().min(0);
const share = z.number().min(0);

/** The five groups an insider signal belongs to. */
export const INSIDER_SIGNAL_GROUPS = [
  "control",
  "self-dealing",
  "exit",
  "levers",
  "ownership",
] as const;

export const InsiderSignalEvidenceSchema = z
  .object({
    coldkey: z.string(),
    hotkey: z.string().nullable(),
    uid: z.int().min(0).nullable(),
    share: share.describe(
      "The account's part of the signal, a share of the whole.",
    ),
  })
  .strict()
  .describe("One account behind a signal's value.");

export const InsiderSignalFigureSchema = z
  .object({
    key: z.string(),
    value: z
      .number()
      .nullable()
      .describe("Signed where it is a net figure; null when unmeasured."),
    unit: z.enum(["share", "alpha", "tao", "count", "block"]),
  })
  .strict()
  .describe("One supporting measurement beside a signal's value.");

export const InsiderSignalSchema = z
  .object({
    id: z
      .string()
      .regex(/^[A-Z][0-9]$/)
      .describe("The signal's id in the published method: C1, D2, ..."),
    group: z.enum(INSIDER_SIGNAL_GROUPS),
    label: z.string(),
    value: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "A share in [0, 1], a capped ratio for a `lift`, a count of events, or TAO; null when the input is missing.",
      ),
    unit: z.enum(["share", "lift", "count", "tao"]),
    display_only: z
      .boolean()
      .describe("True for a signal the method shows but never scores."),
    current: share
      .nullable()
      .describe(
        "The newest epoch's figure when the value is a window's; else null.",
      ),
    window_days: z
      .int()
      .min(0)
      .nullable()
      .describe("The days the value is read over; null for a current reading."),
    basis: z.string().describe("What the value divides by what."),
    missing: z
      .string()
      .nullable()
      .describe("Why the value is null; null when it is measured."),
    evidence: z
      .array(InsiderSignalEvidenceSchema)
      .describe(
        "The accounts behind the value at the newest epoch, the largest part first; at most 20. Owner-linked, except for D4, D5 and D6, whose accounts need no link to the owner.",
      ),
    figures: z
      .array(InsiderSignalFigureSchema)
      .describe("Supporting measurements, each with its unit."),
    detail: z
      .string()
      .nullable()
      .describe(
        "The measured facts behind the value in one sentence, where the signal states them; else null.",
      ),
  })
  .strict()
  .describe("One measured insider signal.");

export const InsiderSignalsCoverageSchema = z
  .object({
    days: z.int().min(0).describe("How many days' last epochs were read."),
    first_day: z.string().nullable(),
    last_day: z.string().nullable(),
    weights_observed: z.boolean(),
    registrants_capped: z
      .boolean()
      .describe("True when the registrant read reached its cap of 5,000."),
    funders_from: block
      .nullable()
      .describe(
        "The lowest block the first-funder read is complete from; null when the chain core's account events are not covered.",
      ),
    stake_days_from: z
      .string()
      .nullable()
      .describe(
        "The first UTC day the account rollups hold whole; null while they cannot answer.",
      ),
    outflows_capped: z
      .boolean()
      .describe("True when the outflow read listed its cap of 200 recipients."),
  })
  .strict()
  .describe("What the signal reads covered.");

export const SubnetInsiderSignalsArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    observed_block: block.nullable().describe("The newest epoch read."),
    captured_at: z.string().nullable(),
    owner_coldkey: z.string().nullable(),
    linked_coldkey_count: z
      .int()
      .min(1)
      .nullable()
      .describe(
        "The owner account and every account the owner-links read lists; null on the decline.",
      ),
    subnet_age_days: z
      .int()
      .min(0)
      .nullable()
      .describe("Whole days since the subnet's current registration."),
    signal_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "How many signals are listed. Null until the producer has observed the families the reads rest on.",
      ),
    signals: z.array(InsiderSignalSchema),
    coverage: InsiderSignalsCoverageSchema.nullable(),
    cannot_see: z
      .array(z.string())
      .describe("What the reads behind this route do not reach."),
  })
  .strict()
  .describe(
    "Measured shares of a subnet's validation, pay and registrations held by its owner-linked set.",
  );
