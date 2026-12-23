// GET /api/v1/chain/subnet-screener: every active non-root subnet's measured
// figures under shared filters. The metric columns come from the one list in
// src/subnet-screen.ts, so a metric cannot be served without its definition.
import { z } from "zod";
import {
  RETURN_WINDOWS,
  type ReturnWindow,
} from "../../src/delegation-returns.ts";
import { SCREEN_SORTS } from "../../src/subnet-screen-limits.ts";
import { SCREEN_METRICS } from "../../src/subnet-screen.ts";

const block = (what: string) => z.int().min(0).nullable().describe(what);
const moment = (what: string) => z.string().nullable().describe(what);

export const ScreenComparisonSchema = z
  .object({
    window: z.enum(RETURN_WINDOWS as [ReturnWindow, ...ReturnWindow[]]),
    price_return_tao: z.number().nullable(),
    delegation_alpha_return: z.number().nullable(),
    delegation_tao_return: z.number().nullable(),
  })
  .strict()
  .describe(
    "One subnet's price and delegation returns over one window, as fractions. Null when the window is not covered.",
  );

export const ScreenMissingSchema = z
  .object({ reason: z.string(), metrics: z.array(z.string()) })
  .strict()
  .describe("Why a subnet's metrics are null, one entry per reason.");

export const ScreenedSubnetSchema = z
  .object({
    netuid: z.int().min(1),
    name: z.string().nullable(),
    symbol: z.string().nullable(),
    registered_at_block: z
      .int()
      .min(0)
      .describe(
        "Block of the netuid's current registration. A netuid can be reused, and figures never cross into an earlier one.",
      ),
    owner_coldkey: z.string(),
    sampled_from_block: block(
      "Pool sample the window's market figures start at.",
    ),
    sampled_from: z.string().nullable(),
    delegation_from_block: block("Epoch the delegation returns start at."),
    delegation_to_block: block("Epoch the delegation returns end at."),
    delegation_start_early_hours: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "How many hours before the asked start the delegation returns begin. Under 8, or under 24 for a subnet whose epochs are up to a day apart.",
      ),
    metagraph_block: block(
      "Metagraph behind owner_emission_share: the last block it changed at.",
    ),
    last_push_at: moment("Last push to the source repository, from GitHub."),
    endpoints_checked_at: moment("When the subnet's endpoints were probed."),
    ...(Object.fromEntries(
      SCREEN_METRICS.map(({ key, description }) => [
        key,
        z.number().nullable().describe(description),
      ]),
    ) as Record<string, z.ZodNullable<z.ZodNumber>>),
    comparison: z.array(ScreenComparisonSchema),
    missing: z.array(ScreenMissingSchema),
  })
  .strict()
  .describe(
    "One active registration's figures. A null has its reason in missing and is never a zero.",
  );

export const ScreenFilterSchema = z
  .object({
    metric: z.string(),
    op: z.enum(["gt", "gte", "lt", "lte"]),
    value: z.number(),
    matched: z.int().min(0),
    unmeasured: z
      .int()
      .min(0)
      .describe("Subnets this filter excludes because the metric is null."),
  })
  .strict()
  .describe("One applied filter and what it alone matches.");

export const SubnetScreenerArtifactSchema = z
  .object({
    schema_version: z.int(),
    window: z.enum(RETURN_WINDOWS as [ReturnWindow, ...ReturnWindow[]]),
    window_days: z.int().positive(),
    exit_tao: z.number().positive(),
    observed_block: block(
      "Newest pool sample. Null when the read is unavailable.",
    ),
    captured_at: z.string().nullable(),
    flow_from: moment("Start of the whole hours net_flow_tao sums."),
    flow_until: moment("End of the whole hours net_flow_tao sums."),
    deregistration_block: block(
      "Block the deregistration order and immunity were read at.",
    ),
    registry_generated_at: moment(
      "When the registry rows behind names and repository activity were built.",
    ),
    health_observed_at: moment("When the last endpoint probe finished."),
    sort: z.enum(SCREEN_SORTS),
    order: z.enum(["asc", "desc"]),
    limit: z.int().positive(),
    filters: z.array(ScreenFilterSchema),
    network_count: z
      .int()
      .min(0)
      .nullable()
      .describe("Every active non-root registration, before any filter."),
    total: z
      .int()
      .min(0)
      .nullable()
      .describe("Subnets matching every filter, across all pages."),
    count: z.int().min(0).nullable().describe("Subnets on this page."),
    next_cursor: z.string().nullable(),
    subnets: z.array(ScreenedSubnetSchema),
  })
  .strict()
  .describe(
    "Active Finney subnets matching the filters. A null metric matches no filter and sorts last in both directions. Ties are in netuid order.",
  );
