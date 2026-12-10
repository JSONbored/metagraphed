// enrichment-issues: generate "Enrich SN<n>" contributor tasks from the LIVE
// enrichment queue (issue #427), deduped against the open issues already on the
// tracker. This is the scalable home for the gittensor-farmer work surface —
// pull the live gaps, never hardcode (mirrors the #427 epic + CONTRIBUTING).
//
//   node scripts/enrichment-issues.ts --dry-run            # default: print plan
//   node scripts/enrichment-issues.ts --write --limit 20   # create up to 20
//   node scripts/enrichment-issues.ts --kinds openapi,subnet-api --limit 15
//
// --write shells out to `gh issue create` (needs gh auth). Each issue mirrors
// the established format: title "Enrich SN<n> <name> — add <kinds>", body links
// the surface:add command + CONTRIBUTING, labels gittensor:priority +
// good first issue + help wanted, and references the #427 tracker.
import { execFileSync } from "node:child_process";
import {
  type AskedIssue,
  askedNetuids,
  parseAskedPairs,
  plannedKindsFor,
  type Registration,
  registrationMarker,
} from "./enrichment-planner.ts";

type Row = Record<string, unknown>;

const args = new Set(process.argv.slice(2));
const write = args.has("--write");
const dryRun = !write;
const getOpt = (name: string, fallback: string): string => {
  const hit = [...args].find((a) => a.startsWith(`${name}=`));
  if (hit) return hit.slice(name.length + 1);
  const idx = process.argv.indexOf(name);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
};

const API_BASE =
  process.env.METAGRAPH_LIVE_BASE_URL || "https://api.metagraph.sh";
const TRACKER = 427;
const LABELS = ["gittensor:priority", "good first issue", "help wanted"];
const LIMIT = Number(getOpt("--limit", "20"));
// Operational gaps only — identity surfaces (source-repo/website) are
// machine-promoted automatically from SubnetIdentitiesV3 chain data and injected
// into every overlay via generateBaselineOverlaySet. Issuing contributor tasks for
// them produces farming PRs that add no signal; the native-chain probe already
// covers that surface kind for any subnet that has registered identity on-chain.
const KINDS = getOpt("--kinds", "openapi,subnet-api,data-artifact,sse")
  .split(",")
  .map((k) => k.trim())
  .filter(Boolean);

// Highest agent value first — a callable API + its spec beat artifacts/streams.
// source-repo and website are intentionally absent: those are machine-promoted
// from native-chain data; contributor submissions duplicate what the build already
// injects automatically (see validate:surface native-chain dedup gate).
const VALUE_PRIORITY = [
  "subnet-api",
  "openapi",
  "data-artifact",
  "sse",
  "docs",
  "sdk",
];

// Human phrasing + the surface:add --kind value for each gap kind.
const KIND_LABEL: Record<string, string> = {
  "source-repo": "source repository",
  website: "official website",
  docs: "documentation",
  openapi: "OpenAPI/Swagger spec",
  "subnet-api": "public API endpoint",
  "data-artifact": "public data artifact",
  sse: "SSE stream",
  sdk: "SDK",
};

function formatMarkdownValue(value: unknown): string {
  const markdownCharacters = new Set("\\&<>{}[]()#*_`|.!+-");
  let safeValue = "";

  for (const char of String(value ?? "")) {
    const codePoint = char.codePointAt(0) as number;
    if (char === "\r") {
      safeValue += "\\r";
    } else if (char === "\n") {
      safeValue += "\\n";
    } else if (char === "\t") {
      safeValue += "\\t";
    } else if (char === "@") {
      safeValue += "@​";
    } else if (codePoint < 0x20 || codePoint === 0x7f) {
      safeValue += `\\u${codePoint.toString(16).padStart(4, "0")}`;
    } else if (markdownCharacters.has(char)) {
      safeValue += `\\${char}`;
    } else {
      safeValue += char;
    }
  }

  return safeValue;
}

function formatTitleValue(
  value: unknown,
  { maxLength = 120 }: { maxLength?: number } = {},
): string {
  return formatMarkdownValue(value)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

async function fetchJson(path: string): Promise<Row> {
  const res = await fetch(`${API_BASE}${path}`);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

// (netuid, kind) pairs that have ALREADY been asked for -- in ANY state, open
// or closed (#8676).
//
// This used to read `--state open` only, which made closing an Enrich issue the
// trigger for recreating it. The identical "Enrich SN51 lium.io — add SSE
// stream" was filed four times (#5179, #6653, #7615, #8662): the weekly cron
// ran, saw no OPEN issue for SN51, and made another one. A maintainer closing
// an enrichment task is a DECISION -- usually "this subnet does not expose
// that, stop asking" -- and re-asking every Wednesday overrode it.
//
// Keyed by (netuid, kind) rather than by netuid alone, deliberately: closing
// "SN51 — add SSE stream" must not also suppress a future "SN51 — add OpenAPI
// spec" if an OpenAPI candidate later shows up. One answered question stays
// answered; a genuinely new one can still be asked.
//
// A closed issue whose work was actually DONE needs no special handling: the
// surface is in the manifest, so the kind is no longer missing and the queue
// never offers it again.
/** Every past "Enrich" issue, in any state, with when it was filed and its
 * body (which names the registration it asked, once it carries the marker). */
function pastIssues(): AskedIssue[] {
  try {
    const out = execFileSync(
      "gh",
      [
        "issue",
        "list",
        "--state",
        "all",
        // "Enrich in:title", not "Enrich SN in:title": GitHub's search drops
        // the bare "SN" token, and the two-word form silently matches NOTHING.
        // Verified against the live tracker -- "Enrich in:title" returns 288
        // titles, "Enrich SN in:title" returns 0. A dedup query that quietly
        // matches nothing is worse than no dedup, because it looks like it works.
        "--search",
        "Enrich in:title",
        "--limit",
        "1000",
        "--json",
        "title,createdAt,body",
      ],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    return JSON.parse(out) as AskedIssue[];
  } catch (error) {
    console.warn(
      `warning: could not read existing issues for dedup (${(error as Error).message}); proceeding WITHOUT dedup.`,
    );
    return [];
  }
}

/** A netuid's current registration from the public lifecycle route: its
 * newest registration's block and time, or null when the route cannot say. */
async function registrationOf(netuid: number): Promise<Registration | null> {
  try {
    const entries = (
      (await fetchJson(`/api/v1/subnets/${netuid}/lifecycle`)).data as
        Row | undefined
    )?.entries as Row[] | undefined;
    const newest = (entries ?? [])
      .filter((entry) => entry.event === "registered")
      .sort((a, b) => Number(b.block_number) - Number(a.block_number))[0];
    if (!newest) return null;
    const ms = Date.parse(String(newest.observed_at));
    return Number.isInteger(newest.block_number) && !Number.isNaN(ms)
      ? { block: newest.block_number as number, ms }
      : null;
  } catch {
    return null;
  }
}

function issueBody(
  netuid: number,
  name: unknown,
  kinds: string[],
  registration: Registration | null,
): string {
  const kindList = kinds.map((k) => KIND_LABEL[k] || k).join(", ");
  const primary = kinds[0];
  return `Part of #${TRACKER}.

**Subnet ${netuid} — ${formatMarkdownValue(name)}** is missing from the registry: **${kindList}**. Research whether the subnet exposes ${kinds.length > 1 ? "these" : "this"}, find the real public link(s), and submit them.

### Find it
Search for the subnet's official ${kindList} (project site / GitHub / docs / Bittensor). Confirm each link is real, public, no-auth, and genuinely SN${netuid}'s — cross-reference the subnet name + Bittensor. ⚠️ Many subnets simply don't expose a public API yet, and on-chain identity links are often **stale/dead** — verify each link actually resolves before submitting. If the subnet genuinely exposes no such public surface, comment here so a maintainer can close it.

### Submit — one subnet, one file
Surfaces live in **one file per subnet**: \`registry/subnets/<slug>.json\` → its \`surfaces[]\` array. First find the provider slug for the team/operator behind the surface (a wrong slug is the #1 validation failure): \`npm run providers:list\`. If the subnet has no manifest yet, scaffold it first with \`npm run subnet:new -- --netuid ${netuid} --write\`. Then append the surface to the subnet's file:
\`\`\`bash
npm run surface:add -- --netuid ${netuid} --kind ${primary} \\
  --url <real-public-url> --source-url <link-that-proves-it> \\
  --provider <slug> --submitted-by <your-login> --write
\`\`\`
\`surface:add\` writes it with \`authority: "community"\` and \`review.state: "community-submitted"\`.

Open a PR touching **exactly one** \`registry/subnets/<slug>.json\` file — append-only for an existing manifest, or a \`subnet:new\` scaffold plus surface for a missing manifest. The review gate validates + reviews it. (The per-candidate-file lane is retired: recreating \`registry/candidates/community/*.json\` is rejected by CI.)

**Rules:** a real \`url\` that resolves · a \`source_url\` that proves it's official · one file · no generated artifacts · \`public_safe: true\` · \`auth_required: false\`. Full guide: [CONTRIBUTING → Community submissions](https://github.com/JSONbored/metagraphed/blob/main/CONTRIBUTING.md#community-submissions).${registration ? `\n\n${registrationMarker(registration.block)}` : ""}`;
}

interface PlannedIssue {
  netuid: number;
  name: unknown;
  kinds: string[];
  title: string;
}

const queue =
  ((
    (await fetchJson(`/api/v1/review/enrichment-queue?limit=128`)).data as
      Row | undefined
  )?.queue as Row[] | undefined) || [];
const issues = pastIssues();
const queued = new Set(queue.map((entry) => entry.netuid as number));
const registrations = new Map<number, Registration | null>();
for (const netuid of askedNetuids(issues))
  if (queued.has(netuid))
    registrations.set(netuid, await registrationOf(netuid));
const asked = parseAskedPairs(
  issues,
  KIND_LABEL,
  (netuid) => registrations.get(netuid) ?? null,
);

const planned: PlannedIssue[] = [];
for (const entry of queue) {
  if (planned.length >= LIMIT) break;
  const netuid = entry.netuid as number;
  const missing = plannedKindsFor(entry, KINDS, asked, VALUE_PRIORITY);
  if (!missing.length) continue;
  // One issue per subnet; ask for its top 2 in-scope missing kinds (the
  // surface:add command targets the first).
  const kinds = missing.slice(0, 2);
  planned.push({
    netuid,
    name: entry.name || `Subnet ${netuid}`,
    kinds,
    title:
      `Enrich SN${netuid} ${formatTitleValue(entry.name)}`.trim() +
      ` — add ${kinds.map((k) => KIND_LABEL[k] || k).join(" + ")}`,
  });
}

console.log(
  JSON.stringify(
    {
      mode: dryRun ? "dry-run" : "write",
      api_base: API_BASE,
      queue_size: queue.length,
      already_asked_pairs: asked.size,
      kinds_in_scope: KINDS,
      limit: LIMIT,
      planned_count: planned.length,
      planned: planned.map((p) => ({ netuid: p.netuid, title: p.title })),
    },
    null,
    2,
  ),
);

if (dryRun) {
  console.log(
    "\n(dry-run — no issues created. Re-run with --write to create them.)",
  );
} else {
  let created = 0;
  for (const p of planned) {
    const labelArgs = LABELS.flatMap((l) => ["--label", l]);
    try {
      const url = execFileSync(
        "gh",
        [
          "issue",
          "create",
          "--title",
          p.title,
          "--body",
          issueBody(
            p.netuid,
            p.name,
            p.kinds,
            registrations.has(p.netuid)
              ? (registrations.get(p.netuid) ?? null)
              : await registrationOf(p.netuid),
          ),
          ...labelArgs,
        ],
        { encoding: "utf8" },
      ).trim();
      created += 1;
      console.log(`created: ${url}`);
    } catch (error) {
      console.error(`failed SN${p.netuid}: ${(error as Error).message}`);
    }
  }
  console.log(`\nCreated ${created}/${planned.length} enrichment issues.`);
}
