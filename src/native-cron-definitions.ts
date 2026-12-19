import { API_HANDLED_CRONS, cronLabel } from "../workers/api.ts";
import { DATA_API_CRON_LANES } from "../workers/data-api.ts";
import { SELF_HEALTH_PROBE_CRON } from "../workers/config.ts";
import type { NativeCronDefinition } from "./pg-cron.ts";

/** Uses the same exact strings as each existing Worker dispatcher. */
export const NATIVE_CRON_DEFINITIONS: readonly NativeCronDefinition[] = [
  ...API_HANDLED_CRONS.map((cron) => ({ owner: "api" as const, cron })),
  ...Object.keys(DATA_API_CRON_LANES).map((cron) => ({
    owner: "data" as const,
    cron,
  })),
  { owner: "registry", cron: SELF_HEALTH_PROBE_CRON },
];

// A lane name as an analytics label: lowercase, hyphenated, nothing else.
// The inputs are this repo's own closed lane-name constants, so the output
// vocabulary is bounded by construction.
function slugLaneName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The closed-set analytics label for one native cron definition (#14205) --
 * the job half of the scheduler events' job/run correlation. api-owned crons
 * reuse the Worker's own `cronLabel` table so a lane reports under the same
 * name whichever runtime ran it; data-owned crons slug that Worker's declared
 * lane names; the registry owner has exactly one declared lane. An expression
 * no table knows is named as unknown rather than filed under a lane that is
 * working fine (the same failure `cronLabel`'s `unknown-cron` exists to
 * prevent).
 */
export function nativeCronJobLabel(definition: NativeCronDefinition): string {
  if (definition.owner === "api") return cronLabel(definition.cron);
  if (definition.owner === "data") {
    const lane = DATA_API_CRON_LANES[definition.cron];
    return lane === undefined ? "unknown-cron" : slugLaneName(lane);
  }
  return definition.cron === SELF_HEALTH_PROBE_CRON
    ? "self-health-probe"
    : "unknown-cron";
}
