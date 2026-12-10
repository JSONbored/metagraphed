// README subnet-catalog rendering helpers, extracted verbatim from
// scripts/generate-registry-readme-section.ts (#6247 testability decomposition).
// Pure functions over plain overlay objects/strings (loadOverlays and
// loadCatalogRows are the only I/O boundary), so the catalog logic is
// unit-testable without invoking the CLI.
// scripts/generate-registry-readme-section.ts is now a thin wrapper that imports
// from here — mirrors the scripts/lib/readme-links.ts / scripts/lib.ts split.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { partitionOverlaysByRegistration, repoRoot } from "../lib.ts";
import { subnetDisplayName } from "./formatting.ts";

export const BEGIN = "<!-- BEGIN:REGISTRY-CATALOG -->";
export const END = "<!-- END:REGISTRY-CATALOG -->";
const OVERLAYS_DIR = path.join(repoRoot, "registry/subnets");
const NATIVE_SNAPSHOT = path.join(
  repoRoot,
  "registry/native/finney-subnets.json",
);
const SITE = "https://metagraph.sh";
const API = "https://api.metagraph.sh";

// Provenance / process tags (how an entry was curated) are noise in a catalog —
// keep only the use-case "focus" tags. Prefix-matched so new official-*/baseline-*
// tags are filtered automatically.
const PROVENANCE_PREFIX = /^(official|baseline|identity)-/;
const PROVENANCE_EXACT = new Set([
  "pilot",
  "root",
  "system",
  "native-only",
  "macrocosmos",
]);

// Overlay documents are untrusted registry JSON, read only for rendering
// purposes -- never trusted for control flow. Mirrors the
// readJson/readArtifactJson precedent in lib.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

function loadOverlays(): Row[] {
  return readdirSync(OVERLAYS_DIR)
    .filter((file) => file.endsWith(".json"))
    .map((file) =>
      JSON.parse(readFileSync(path.join(OVERLAYS_DIR, file), "utf8")),
    )
    .filter((overlay) => Number.isInteger(overlay?.netuid))
    .sort((a, b) => a.netuid - b.netuid);
}

/**
 * One catalog row per netuid the chain has registered, named by the chain.
 * A row carries a curated manifest's links and focus tags only when that
 * manifest describes the netuid's current registration: a reused netuid must
 * never show the previous team's site, docs or repo, and a subnet without a
 * manifest still belongs in the list (the catalog once stopped at the last
 * curated netuid and never showed the newest registrations).
 */
export function catalogRows(nativeSnapshot: Row, overlays: Row[]): Row[] {
  const { current } = partitionOverlaysByRegistration(overlays, nativeSnapshot);
  const overlayByNetuid = new Map(current.map((o) => [o.netuid, o]));
  return ((nativeSnapshot.subnets as Row[] | undefined) || [])
    .filter((subnet) => Number.isInteger(subnet?.netuid))
    .sort((a, b) => a.netuid - b.netuid)
    .map((subnet) => {
      const overlay = overlayByNetuid.get(subnet.netuid);
      return {
        ...(overlay || { netuid: subnet.netuid, categories: [] }),
        name: subnetDisplayName(subnet, overlay?.name),
        curated: Boolean(overlay),
      };
    });
}

export function loadCatalogRows(): Row[] {
  return catalogRows(
    JSON.parse(readFileSync(NATIVE_SNAPSHOT, "utf8")),
    loadOverlays(),
  );
}

export function focusTags(overlay: Row): string[] {
  return (overlay.categories || [])
    .filter(
      (tag: string) =>
        !PROVENANCE_PREFIX.test(tag) && !PROVENANCE_EXACT.has(tag),
    )
    .sort();
}

export function links(overlay: Row): string {
  const out: string[] = [];
  if (overlay.website_url) out.push(`[site](${overlay.website_url})`);
  if (overlay.docs_url) out.push(`[docs](${overlay.docs_url})`);
  if (overlay.source_repo) out.push(`[repo](${overlay.source_repo})`);
  return out.join(" · ") || "—";
}

// Root (netuid 0) is base-layer chain infrastructure, not an application
// subnet (see registry/subnets/root.json's own notes) — excluded from every
// "N curated subnets" count and stat, though it's still listed in the
// catalog body. Exported (not inlined in renderCatalog) so every consumer
// of the "how many curated subnets" number computes it the same way —
// generate-catalog-docs.ts's frontmatter description used to compute this
// itself via the raw, unfiltered overlay count and silently disagreed with
// this function's own body text by one (metagraphed#8352 found it: the
// frontmatter said "129 curated subnets" while the body said "128").
export function curatedSubnetOverlays(overlays: Row[]): Row[] {
  return overlays.filter((o) => o.netuid !== 0 && o.curated !== false);
}

/** C0 and C1 controls, and the Unicode line and paragraph separators. */
function isControl(ch: string): boolean {
  const code = ch.codePointAt(0)!;
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029
  );
}

/**
 * A subnet name as inert Markdown and MDX text. Names come from the chain,
 * where the subnet's owner sets them, and the catalog writes them into
 * README.md and an MDX page: unescaped, a name could close the link it sits
 * in, add a link or image, or open an HTML tag or a JSX expression the docs
 * build would evaluate. Control characters and line breaks become spaces,
 * Markdown punctuation is backslash-escaped, and then HTML and JSX delimiters
 * become entities (in that order, so no entity gains a backslash).
 */
export function catalogText(name: string): string {
  return Array.from(name, (ch) => (isControl(ch) ? " " : ch))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_[\]()|~!#]/g, "\\$&")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;");
}

export function renderCatalog(overlays: Row[]): string {
  const subnetOverlays = curatedSubnetOverlays(overlays);
  const chainSubnetCount = overlays.filter((o) => o.netuid !== 0).length;

  const focusCounts = new Map<string, number>();
  for (const overlay of subnetOverlays) {
    for (const tag of focusTags(overlay)) {
      focusCounts.set(tag, (focusCounts.get(tag) || 0) + 1);
    }
  }
  const topFocus = [...focusCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([tag, count]) => `\`${tag}\` ${count}`)
    .join(" · ");

  const withSite = subnetOverlays.filter((o) => o.website_url).length;
  const withDocs = subnetOverlays.filter((o) => o.docs_url).length;
  const withRepo = subnetOverlays.filter((o) => o.source_repo).length;

  // A bulleted list (not a markdown table): Prettier pads table cells to the
  // widest column, which at ~90 rows of long URLs explodes the diff — a list
  // stays Prettier-stable and renders just as cleanly on GitHub.
  const items = overlays.map((overlay) => {
    const name = catalogText(overlay.name || "") || `Subnet ${overlay.netuid}`;
    const focus = focusTags(overlay)
      .map((tag) => `\`${tag}\``)
      .join(" ");
    const linkStr = links(overlay);
    return (
      `- **[${name}](${SITE}/subnets/${overlay.netuid})** \`SN${overlay.netuid}\`` +
      (focus ? ` — ${focus}` : "") +
      (linkStr !== "—" ? ` · ${linkStr}` : "")
    );
  });

  return [
    `**${chainSubnetCount} subnets registered on chain**, each under its on-chain name; **${subnetOverlays.length} with a curated profile** — ${withSite} with a site, ${withDocs} with docs, ${withRepo} with a public repo. Live health, search and history at **[metagraph.sh](${SITE})**; per-subnet JSON at \`${API}/api/v1/subnets/{netuid}\`. Root (SN0) is base-layer chain infrastructure, listed below but not counted as a subnet.`,
    "",
    `**Focus areas:** ${topFocus}`,
    "",
    ...items,
    "",
    `<sub>Auto-generated by \`scripts/generate-registry-readme-section.ts\` from the committed chain snapshot (\`registry/native/finney-subnets.json\`) and the curated profiles in \`registry/subnets/\` — enrich a subnet (one PR) and its links appear here. A snapshot, not the live list; browse + monitor everything at [metagraph.sh](${SITE}).</sub>`,
  ].join("\n");
}

/**
 * The docs page destination (#11109). One renderer, two committed outputs --
 * README.md's catalog section and this MDX page -- and until #11109 only the
 * first was checked where registry PRs actually run: catalog.mdx's drift check
 * lived in the path-filtered ui job, which registry-only changes skip, so the
 * PR that CAUSED the drift passed and every unrelated PR after it failed
 * (twice in one day: #11104, #11108). The rendering lives here so the
 * always-running readme-catalog check can hold both destinations, and the
 * apps/ui generator stays a thin wrapper.
 */
export const CATALOG_DOCS_COMMITTED_PATH = path.join(
  repoRoot,
  "apps/ui/content/docs/catalog.mdx",
);

function catalogDocsFrontmatter(
  chainCount: number,
  curatedCount: number,
): string {
  return [
    "---",
    "title: Subnet catalog",
    `description: ${chainCount} subnets registered on chain, ${curatedCount} with a curated profile -- focus areas, links, and coverage at a glance.`,
    "---",
    "",
    "",
  ].join("\n");
}

/**
 * The exact bytes content/docs/catalog.mdx must hold for these overlays.
 *
 * Formatted through the apps/ui workspace's own Prettier config (MDX treats
 * `<sub>` as JSX, which reflows differently than plain markdown), resolved
 * against the COMMITTED path so a temp-dir output cannot pick up a different
 * config and report drift that does not exist. prettier.format() does not read
 * .prettierrc on its own -- resolveConfig() is the CLI-only lookup, done here.
 */
export async function renderCatalogDocsMdx(overlays: Row[]): Promise<string> {
  const curatedCount = curatedSubnetOverlays(overlays).length;
  const chainCount = overlays.filter((o) => o.netuid !== 0).length;
  const raw = `${catalogDocsFrontmatter(chainCount, curatedCount)}${renderCatalog(overlays)}\n`;
  const prettier = await import("prettier");
  const config =
    (await prettier.resolveConfig(CATALOG_DOCS_COMMITTED_PATH)) ?? {};
  return prettier.format(raw, {
    ...config,
    filepath: CATALOG_DOCS_COMMITTED_PATH,
  });
}

export function injectedReadme(readme: string, catalog: string): string {
  const beginAt = readme.indexOf(BEGIN);
  const endAt = readme.indexOf(END);
  if (beginAt === -1 || endAt === -1 || endAt < beginAt) {
    throw new Error(
      `README.md is missing the ${BEGIN} / ${END} markers (add them where the catalog should render).`,
    );
  }
  const before = readme.slice(0, beginAt + BEGIN.length);
  const after = readme.slice(endAt);
  return `${before}\n\n${catalog}\n\n${after}`;
}
