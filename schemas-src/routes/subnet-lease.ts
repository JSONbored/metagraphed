// GET /api/v1/subnets/{netuid}/lease + .../lease/history (types-epic B
// batch 2, #8056). Live-RPC+KV-cache (lease) / account_events-tier
// (lease/history) -- no static file. Modeled from src/subnet-lease.ts's
// loadSubnetLease()/decodeSubnetLease() and src/subnet-lease-history.ts's
// buildSubnetLeaseHistory(), cross-checked against the hand-edited
// SubnetLeaseArtifact/SubnetLease/SubnetLeaseHistoryArtifact/
// SubnetLeaseEvent components they replace. Neither route takes query
// params (verified: handleSubnetLease doesn't even accept a `url` argument;
// the lease/history DATA_API route reads only the netuid path segment).
import { z } from "zod";
import { EventStreamDegradedSchema } from "./event-stream-honesty.ts";
import { FieldSourcesSchema } from "../shared.ts";

const SubnetLeaseSchema = z
  .object({
    lease_id: z.int().min(0),
    beneficiary: z.string(),
    coldkey: z.string(),
    hotkey: z.string(),
    emissions_share_percent: z.int().min(0).max(100).optional(),
    end_block: z.int().min(0).nullable().optional(),
    netuid: z.int().min(0).max(65535),
    cost_tao: z.number().optional(),
    accumulated_dividends_alpha: z.number().nullable().optional(),
    contributors: z
      .array(
        z
          .object({
            account: z.string(),
            share: z
              .number()
              .min(0)
              .describe(
                "The contributor's fraction of the lease's dividends (SubtensorModule.SubnetLeaseShares, a U64F64).",
              ),
          })
          .strict(),
      )
      .nullable()
      .optional()
      .describe(
        "Every contributor holding a share of the lease, in key order (at most 1,000). Null when the read failed.",
      ),
    unpaid_dividends: z
      .array(
        z
          .object({
            account: z.string(),
            alpha: z
              .number()
              .min(0)
              .describe(
                "Alpha owed to the contributor that a distribution could not transfer yet; the chain retries it at the next distribution (SubtensorModule.SubnetLeaseUnpaidDividends).",
              ),
          })
          .strict(),
      )
      .nullable()
      .optional()
      .describe(
        "Each contributor's dividend slices still waiting to be paid. Empty when none are owed; null when the read failed.",
      ),
  })
  .strict();

export const SubnetLeaseArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535),
    leased: z.boolean().nullable(),
    lease: SubnetLeaseSchema.nullable().optional(),
    next_subnet_lease_id: z
      .int()
      .min(0)
      .nullable()
      .optional()
      .describe(
        "Chain-wide: the id the next lease takes, so the number of leases ever opened (SubtensorModule.NextSubnetLeaseId; absent reads its default 0). Null when the read failed.",
      ),
    queried_at: z.iso.datetime().nullable().optional(),
    // #9108. Required: attached outside the KV cache on every read, so no
    // response shape legitimately lacks it.
    field_sources: FieldSourcesSchema,
  })
  .strict()
  .describe(
    "Live subnet-lease state -- whether a subnet is currently under a lease and, if so, its terms (beneficiary, coldkey, hotkey, emissions_share_percent, end_block, cost_tao), accumulated-but-undistributed alpha dividends, each contributor's share and any dividends still owed to one, beside the chain-wide count of leases ever opened. leased is null (not false) on RPC failure, distinct from a confirmed no-lease (leased:false). Mirrors GET /api/v1/subnets/{netuid}/lease.",
  );
export type SubnetLeaseArtifact = z.infer<typeof SubnetLeaseArtifactSchema>;

// objectItems-equivalent looseness: no field required at the item level,
// matching the hand-written original exactly.
const SubnetLeaseEventSchema = z
  .object({
    event_kind: z.string().optional(),
    beneficiary: z.string().nullable().optional(),
    block_number: z.int().nullable().optional(),
    observed_at: z.iso.datetime().nullable().optional(),
  })
  .strict();

// Real finding (bucket b): the hand-written schema left event_pallet/
// event_kinds out of its required set even though buildSubnetLeaseHistory()
// (src/subnet-lease-history.ts) always sets both unconditionally --
// EVENT_PALLET is a module constant and event_kinds is the fixed 2-element
// literal array, neither ever varies by input. Modeled here as required,
// matching real behavior.
export const SubnetLeaseHistoryArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535),
    event_pallet: z.string(),
    event_kinds: z.array(z.string()),
    count: z.int().min(0),
    lease_events: z.array(SubnetLeaseEventSchema),
    degraded: EventStreamDegradedSchema.nullable()
      .optional()
      .describe(
        "Present ONLY when the tier could not answer. All three surfaces publish the SAME marked empty for this route (#11423); an empty result WITHOUT it is a measurement.",
      ),
  })
  .strict()
  .describe(
    "Every SubnetLeaseCreated/SubnetLeaseTerminated event one subnet has had, decoded from the account_events stream. Mirrors GET /api/v1/subnets/{netuid}/lease/history.",
  );
export type SubnetLeaseHistoryArtifact = z.infer<
  typeof SubnetLeaseHistoryArtifactSchema
>;
