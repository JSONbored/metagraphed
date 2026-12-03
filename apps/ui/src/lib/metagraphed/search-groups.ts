// How both search entries -- the header palette and the homepage omnibox --
// order and bound their keyword results (#12025).
//
// Groups used to appear in whatever order the first hit of each kind arrived,
// so a query like "19" could put a long registry group ahead of the subnet,
// and a hit with no known kind became a group headed "others". Each group was
// also unbounded. One helper now fixes the order (chain entities first, then
// registry surfaces), names unknown kinds plainly and caps each group, with
// the remainder available on request, so the two entries cannot drift apart.
import { hitKind, type ScorableHit } from "./search-hit-score";

/** Display order of the known result kinds; anything else follows, then
 * hits with no kind at all. */
export const SEARCH_KIND_ORDER = ["subnet", "provider", "surface", "endpoint"] as const;

const KIND_LABELS: Record<string, string> = {
  subnet: "Subnets",
  provider: "Providers",
  surface: "Surfaces",
  endpoint: "Endpoints",
};

/** The kind key used for a hit that names no kind. */
export const OTHER_KIND = "other";

/** How many results a group shows before offering the rest. */
export const SEARCH_GROUP_CAP = 5;

export interface SearchGroup<H> {
  kind: string;
  label: string;
  /** The results shown now. */
  shown: H[];
  /** How many more the group holds beyond `shown`. */
  hidden: number;
}

/** The heading for a group of `kind` results. */
export function searchGroupLabel(kind: string): string {
  const known = KIND_LABELS[kind];
  if (known) return known;
  if (kind === OTHER_KIND) return "Other results";
  return `${kind.charAt(0).toUpperCase()}${kind.slice(1)} results`;
}

function rank(kind: string): number {
  const at = (SEARCH_KIND_ORDER as readonly string[]).indexOf(kind);
  if (at >= 0) return at;
  return kind === OTHER_KIND ? SEARCH_KIND_ORDER.length + 1 : SEARCH_KIND_ORDER.length;
}

/**
 * Groups `hits` by kind in the fixed display order, keeping each group's
 * hits in the order given (the caller's relevance order). A group in
 * `expanded` shows everything; any other shows at most `cap`.
 */
export function groupSearchHits<H extends ScorableHit>(
  hits: readonly H[],
  expanded: ReadonlySet<string> = new Set(),
  cap: number = SEARCH_GROUP_CAP,
): SearchGroup<H>[] {
  const byKind = new Map<string, H[]>();
  for (const hit of hits) {
    const kind = hitKind(hit) || OTHER_KIND;
    const group = byKind.get(kind);
    if (group) group.push(hit);
    else byKind.set(kind, [hit]);
  }
  return [...byKind.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([kind, all]) => {
      const shown = expanded.has(kind) ? all : all.slice(0, cap);
      return { kind, label: searchGroupLabel(kind), shown, hidden: all.length - shown.length };
    });
}

/**
 * Whether every character of `query` (spaces aside) appears in `text` in
 * order, ignoring case: the condition under which cmdk's own scorer keeps a
 * row. The palette no longer lets cmdk filter (it re-sorted the groups), so
 * the AI-ranked semantic rows, which always return nearest neighbours even
 * for gibberish, keep this bar explicitly.
 */
export function looselyMatches(text: string, query: string): boolean {
  const haystack = text.toLowerCase();
  let at = 0;
  for (const ch of query.toLowerCase()) {
    if (/\s/.test(ch)) continue;
    at = haystack.indexOf(ch, at);
    if (at < 0) return false;
    at += 1;
  }
  return true;
}
