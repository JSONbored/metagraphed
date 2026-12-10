// The two decisions that determine whether an "Enrich SN<n>" issue gets filed
// (#8676). Split out of scripts/enrichment-issues.ts so they can be tested:
// that file is a top-level-await CLI, so importing it runs it.
//
// Both decisions exist because the generator produced an unbreakable loop. The
// identical "Enrich SN51 lium.io — add SSE stream" was filed four times
// (#5179, #6653, #7615, #8662): the weekly cron saw no OPEN issue for SN51 and
// made another one, every Wednesday, forever.

export type Row = Record<string, unknown>;

/** One past issue: its title, and when known its creation time and body. */
export interface AskedIssue {
  title: string;
  createdAt?: string;
  body?: string;
}

/** A netuid's current registration: its block and when it began. */
export interface Registration {
  block: number;
  ms: number;
}

/** The line an issue carries naming the registration it asked about. */
export const registrationMarker = (block: number) =>
  `<!-- metagraphed-registration: ${block} -->`;
const REGISTRATION_MARKER = /<!-- metagraphed-registration: (\d+) -->/;

/** Whether an issue asked the netuid's current registration. A netuid is
 * reused: when it is re-registered the new team has answered nothing yet, so
 * a question put to the previous team must not stand for it. An issue naming
 * its registration answers by that; an older one by whether it was filed once
 * the registration had begun. When either side cannot say, the issue counts:
 * asking a team twice is the failure this dedup exists to prevent (#8676). */
function askedThisRegistration(
  issue: AskedIssue,
  registration: Registration | null,
): boolean {
  if (registration === null) return true;
  const marked = REGISTRATION_MARKER.exec(issue.body ?? "");
  if (marked) return Number(marked[1]) === registration.block;
  const filed = Date.parse(issue.createdAt ?? "");
  return Number.isNaN(filed) || filed >= registration.ms;
}

/**
 * Parse `(netuid, kind)` pairs out of existing issues.
 *
 * Keyed by pair rather than by netuid: closing "SN51 — add SSE stream" must not
 * also suppress a future "SN51 — add OpenAPI spec" if an OpenAPI candidate
 * later appears. One answered question stays answered; a genuinely new one can
 * still be asked. Only issues that asked the netuid's current registration
 * count (`registrationOf`, see askedThisRegistration).
 */
export function parseAskedPairs(
  issues: readonly (string | AskedIssue)[],
  kindLabels: Record<string, string>,
  registrationOf: (netuid: number) => Registration | null = () => null,
): Set<string> {
  const asked = new Set<string>();
  for (const entry of issues) {
    const issue = typeof entry === "string" ? { title: entry } : entry;
    const match = /Enrich SN(\d+)\b/.exec(issue.title);
    if (!match) continue;
    if (!askedThisRegistration(issue, registrationOf(Number(match[1]))))
      continue;
    for (const [kind, label] of Object.entries(kindLabels)) {
      if (issue.title.includes(label)) asked.add(`${match[1]}:${kind}`);
    }
  }
  return asked;
}

/** The netuids an issue title names. */
export function askedNetuids(
  issues: readonly (string | AskedIssue)[],
): Set<number> {
  const netuids = new Set<number>();
  for (const entry of issues) {
    const title = typeof entry === "string" ? entry : entry.title;
    const match = /Enrich SN(\d+)\b/.exec(title);
    if (match) netuids.add(Number(match[1]));
  }
  return netuids;
}

/**
 * Which kinds this subnet should actually be asked about.
 *
 * `missing_kinds` only means "the manifest has no surface of that kind" -- it
 * says nothing about whether one exists to find. 124 of 129 subnets are
 * "missing" sse because most Bittensor subnets do not publish an event stream,
 * so that gap is permanently true and the queue could never drain.
 *
 * The queue already carries the evidence, so we gate on it. That cuts the
 * eligible set from 125 subnets to 42 and takes sse to zero on its own, rather
 * than by hardcoding an exclusion -- no subnet has an sse candidate, which is
 * exactly why nobody could ever close those issues.
 */
export function plannedKindsFor(
  entry: Row,
  inScopeKinds: string[],
  asked: Set<string>,
  valuePriority: string[],
): string[] {
  const netuid = entry.netuid as number;
  const evidence = new Set([
    ...(((entry.candidate_evidence_summary as Row | undefined)
      ?.kinds_with_candidates as string[] | undefined) || []),
    ...((entry.direct_submission_kinds as string[] | undefined) || []),
  ]);
  return ((entry.missing_kinds as string[] | undefined) || [])
    .filter((kind) => inScopeKinds.includes(kind))
    .filter((kind) => evidence.has(kind))
    .filter((kind) => !asked.has(`${netuid}:${kind}`))
    .sort((a, b) => valuePriority.indexOf(a) - valuePriority.indexOf(b));
}
