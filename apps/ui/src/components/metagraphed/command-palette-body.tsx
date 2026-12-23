import {
  useEffect,
  useMemo,
  useState,
  useCallback,
  useRef,
  type MouseEvent,
  type PointerEvent,
} from "react";
import { useMutation, useQuery, type UseMutationResult } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { toast } from "sonner";
import {
  Activity,
  ArrowRightLeft,
  Bot,
  BookOpen,
  Code2,
  Compass,
  ChevronDown,
  Copy,
  ExternalLink,
  FileJson,
  GitBranch,
  Hash,
  History,
  Layers,
  Loader2,
  Network,
  Plug,
  RotateCcw,
  Rss,
  Search,
  Sparkles,
  Star,
  User,
  Wifi,
  Workflow,
  Zap,
} from "lucide-react";
import { askQuestion, semanticSearchQuery } from "@/lib/metagraphed/queries";
import { searchQuery } from "@/lib/metagraphed/search-query";
import { classNames, formatDecimal } from "@/lib/metagraphed/format";
import {
  MISTYPED_ADDRESS_NOTE,
  SLOW_SEARCH_NOTE,
  isMistypedSs58,
  isValidH160,
  normalizeH160,
} from "@/lib/metagraphed/accounts";
import { useSlowFlag } from "@/hooks/use-slow-flag";
import { numericQueryDestinations } from "@/lib/metagraphed/numeric-query";
import { groupSearchHits, looselyMatches, SEARCH_GROUP_CAP } from "@/lib/metagraphed/search-groups";
import { hitKind } from "@/lib/metagraphed/search-hit-score";
import {
  explicitSearchDestination,
  hashSearchDestinations,
} from "@/lib/metagraphed/explicit-search-destination";
import { isCopySelectedKey } from "@/lib/metagraphed/command-palette-keys";
import { shouldShowAskRow } from "@/lib/metagraphed/ask-mode";
import { getDocsNav } from "@/lib/docs-nav.functions";
import { captureProductEvent, captureSearchOutcome } from "@/lib/analytics-events";
import type { AskAnswerData, AskCitation } from "@/lib/metagraphed/types";
import {
  describeAskError,
  citationLabel,
  citationMeta,
  sourceCountLabel,
} from "@/components/metagraphed/ask-labels";
import { EndpointSnippet } from "@/components/metagraphed/endpoint-snippet";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
  Dialog,
  DialogContent,
  SCOPES,
  Kbd,
  safeExternalUrl,
  type SearchScope,
} from "@jsonbored/ui-kit";
import {
  loadRecent,
  pushRecent,
  clearRecent,
  loadPaletteState,
  savePaletteState,
  SUGGESTED_QUERIES,
} from "@/lib/metagraphed/search-history";
import {
  trackOpen,
  trackScope,
  trackQuery,
  trackSelection,
  trackAction,
} from "@/lib/metagraphed/palette-analytics";

interface RouteEntry {
  label: string;
  to: string;
  hint?: string;
  icon: typeof Compass;
  scope: "route";
}

// Docs pages that want a bespoke icon instead of the generic BookOpen
// fallback -- cosmetic only. Unlike the old hardcoded ROUTE_INDEX entries,
// leaving a page out of this map never hides it from the palette (see
// docsRoutes below), it just renders with the default icon.
const DOCS_ICON_OVERRIDES: Record<string, typeof Compass> = {
  "/docs/mcp": Plug,
  "/docs/rpc": Zap,
  "/docs/feeds": Rss,
  "/docs/chain-events": History,
  "/docs/api-reference": Code2,
};

// Non-docs routes, in display order. The docs subset used to be hand-listed
// here too, but that's exactly how /docs/chain-events silently went missing
// from the palette for a while -- it's now sourced live via getDocsNav()
// (see docsRoutes in CommandPaletteBody) and spliced in between "Schemas"
// and "Gaps" below.
const STATIC_ROUTES_HEAD: RouteEntry[] = [
  { label: "Home", to: "/", hint: "Registry overview", icon: Compass, scope: "route" },
  {
    label: "Subnets",
    to: "/subnets",
    hint: "All active Finney subnets",
    icon: Layers,
    scope: "route",
  },
  {
    label: "Validators",
    to: "/validators",
    hint: "Hotkeys, operators, take & stake",
    icon: Star,
    scope: "route",
  },
  {
    label: "APIs",
    to: "/apis",
    hint: "Verified public interfaces",
    icon: Workflow,
    scope: "route",
  },
  {
    label: "Endpoints",
    to: "/apis/endpoints",
    hint: "RPC, APIs, streams",
    icon: Wifi,
    scope: "route",
  },
  {
    label: "Providers",
    to: "/apis/providers",
    hint: "Teams & infrastructure",
    icon: Network,
    scope: "route",
  },
  {
    label: "Health",
    to: "/health",
    hint: "Incidents, uptime by subnet & trend",
    icon: Activity,
    scope: "route",
  },
  {
    label: "Schemas",
    to: "/apis/schemas",
    hint: "OpenAPI, contracts, drift",
    icon: FileJson,
    scope: "route",
  },
];

const STATIC_ROUTES_TAIL: RouteEntry[] = [
  {
    label: "Contribute",
    to: "/contribute",
    hint: "Coverage & enrichment queue",
    icon: Sparkles,
    scope: "route",
  },
  {
    label: "MCP",
    to: "/agents",
    hint: "Machine-readable surfaces",
    icon: Bot,
    scope: "route",
  },
  { label: "About", to: "/about", hint: "Methodology & scope", icon: Compass, scope: "route" },
  {
    label: "Chain",
    // #11619: one entry where Sudo, Admin changes and Runtime used to be three.
    // All three pointed at tabs that are sections of /chain now, and a palette
    // that navigated to a redirect would have cost the reader a hop for each.
    // The hub itself had never been listed here, so this also stops the palette
    // being the one place on the site with no way to reach it.
    to: "/chain",
    hint: "Throughput, fees, emission & governance",
    icon: GitBranch,
    scope: "route",
  },
  {
    label: "Chain economics",
    to: "/chain/economics",
    hint: "Supply, halving, yield, lending & gamma",
    icon: GitBranch,
    scope: "route",
  },
  {
    label: "Blocks",
    to: "/chain/blocks",
    hint: "Chain block explorer",
    icon: Hash,
    scope: "route",
  },
  {
    label: "Extrinsics",
    to: "/chain/extrinsics",
    hint: "Transaction explorer",
    icon: ArrowRightLeft,
    scope: "route",
  },
  {
    label: "Events",
    to: "/chain/events",
    hint: "Chain event feed",
    icon: Rss,
    scope: "route",
  },
  {
    label: "Runtime upgrades",
    to: "/chain/runtime",
    hint: "Every spec version, its notes & changes",
    icon: GitBranch,
    scope: "route",
  },
  {
    label: "Accounts",
    to: "/accounts",
    hint: "Hotkey & coldkey activity",
    icon: User,
    scope: "route",
  },
  {
    label: "Subnet screener",
    to: "/subnets/screener",
    hint: "Filter subnets by returns, flows and risk",
    icon: ArrowRightLeft,
    scope: "route",
  },
  {
    label: "Compare",
    to: "/compare",
    hint: "Subnets or validators side by side",
    icon: ArrowRightLeft,
    scope: "route",
  },
  {
    label: "Settings",
    to: "/settings",
    hint: "Theme, alerts & API keys",
    icon: Zap,
    scope: "route",
  },
];

interface SearchHit {
  id: string;
  kind?: string;
  title?: string;
  url?: string;
  netuid?: number;
  slug?: string;
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const KIND_META: Record<string, { label: string; icon: typeof Layers; cls: string }> = {
  subnet: { label: "Subnet", icon: Layers, cls: "text-ink-strong" },
  surface: { label: "Surface", icon: Workflow, cls: "text-curation-verified" },
  endpoint: { label: "Endpoint", icon: Wifi, cls: "text-curation-pilot" },
  provider: { label: "Provider", icon: Network, cls: "text-curation-machine" },
};

// Secondary group size — the keyword group already covers 20; semantic is a
// smaller AI-ranked complement, not a replacement.
const SEMANTIC_LIMIT = 8;

/** The expansion key for the "Jump to" pages group. */
const ROUTE_GROUP = "route";

const EXPLICIT_ICONS = {
  account: User,
  subnet: Layers,
  extrinsic: ArrowRightLeft,
  validator: User,
};

type Target =
  | {
      to: string;
      params?: Record<string, string>;
      /** Query string for a destination that is a search param rather than a
       * path segment -- `?h160=` and `?uid=` (metagraphed-infra#373/#376). */
      search?: Record<string, string | number>;
    }
  | { external: string };

function targetToHref(target: Target): string {
  if ("external" in target) return target.external;
  let path = target.to;
  if (target.params) {
    for (const [k, v] of Object.entries(target.params))
      path = path.replace(`$${k}`, encodeURIComponent(v));
  }
  // Appended here, not only at navigate(): this href is also what "copy link"
  // writes to the clipboard and what the open-in-new-tab path uses, so a search
  // param left out here produces a link that silently loses the identifier --
  // which is the bug metagraphed-infra#373 was.
  if (target.search) {
    const query = new URLSearchParams(
      Object.entries(target.search).map(([k, v]) => [k, String(v)]),
    ).toString();
    if (query) path += `?${query}`;
  }
  return path;
}

function absoluteUrl(href: string): string {
  if (/^https?:/i.test(href)) return href;
  if (typeof window === "undefined") return href;
  return `${window.location.origin}${href.startsWith("/") ? "" : "/"}${href}`;
}

function scoreHit(hit: SearchHit, q: string, recentSet: Set<string>): number {
  const t = (hit.title ?? hit.url ?? hit.id ?? "").toLowerCase();
  const n = q.toLowerCase();
  let s = 0;
  if (!n) return 0;
  if (t === n) s += 100;
  else if (t.startsWith(n)) s += 60;
  else if (t.includes(` ${n}`)) s += 30;
  else if (t.includes(n)) s += 10;
  if (recentSet.has(n) && t.includes(n)) s += 8;
  // Prefer concrete entities slightly
  if (hit.kind === "subnet" || hit.kind === "provider") s += 2;
  return s;
}

// #8381 requirement 3 (latency honesty): milliseconds since `active` last
// became true, ticking every 250ms -- coarse enough that a re-render storm
// isn't a concern for what's just a "Thinking… 3.2s" label, reset to 0 the
// instant `active` goes false so a later request starts its own count fresh.
function useElapsedMs(active: boolean): number {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!active) {
      setElapsed(0);
      return;
    }
    const start = Date.now();
    setElapsed(0);
    const id = window.setInterval(() => setElapsed(Date.now() - start), 250);
    return () => window.clearInterval(id);
  }, [active]);
  return elapsed;
}

export function CommandPaletteBody({ open, onOpenChange }: CommandPaletteProps) {
  const router = useRouter();
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [scope, setScope] = useState<SearchScope>("all");
  const [recent, setRecent] = useState<string[]>([]);
  const hydrated = useRef(false);

  // #8381: Ask mode. `view` is presentation-only, same posture as mode
  // detection itself -- entity search (hits/grouped/etc below) keeps running
  // and keeps its own state regardless of which view is showing, so flipping
  // back to "results" never re-fetches or loses anything.
  const [view, setView] = useState<"results" | "ask">("results");
  const [showApiCall, setShowApiCall] = useState(false);
  // The question actually asked -- kept separate from `debounced` so editing
  // the input after submitting doesn't retitle an answer that's already on
  // screen (the view resets to "results" on the next keystroke anyway; this
  // just avoids a one-frame mismatch between the two).
  const askedQuestion = useRef("");
  const askMutation = useMutation({
    mutationFn: (question: string) => askQuestion(question),
  });
  const askElapsedMs = useElapsedMs(askMutation.isPending);

  // Hydrate persisted state once
  useEffect(() => {
    if (hydrated.current) return;
    hydrated.current = true;
    const saved = loadPaletteState();
    if (saved) {
      setQ(saved.q ?? "");
      const validScope = SCOPES.find((s) => s.key === saved.scope)?.key ?? "all";
      setScope(validScope as SearchScope);
    }
    setRecent(loadRecent());
  }, []);

  // Persist on change
  useEffect(() => {
    if (!hydrated.current) return;
    savePaletteState({ q, scope });
  }, [q, scope]);

  // Track opens + refresh recent list
  useEffect(() => {
    if (open) {
      trackOpen();
      setRecent(loadRecent());
    }
  }, [open]);

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(q.trim()), 150);
    return () => window.clearTimeout(t);
  }, [q]);

  // Groups the user asked to see whole (#12025); a new query starts capped.
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setExpandedGroups(new Set()), [debounced]);
  const expandGroup = (kind: string) => setExpandedGroups((prev) => new Set([...prev, kind]));

  const {
    data,
    isFetching,
    isError: isIndexSearchError,
    isPaused: indexPaused,
    refetch: refetchIndexSearch,
  } = useQuery({
    ...searchQuery(debounced, 20),
    retry: 0,
  });
  const allHits = useMemo(() => (data?.data ?? []) as SearchHit[], [data?.data]);

  // Semantic (vector-similarity) fallback/complement to the keyword hits above.
  // Isolated in its own query so a 503 (AI disabled) or 502 (AI error) just
  // means an empty group here — it never affects the keyword results.
  const {
    data: semanticData,
    isFetching: isSemanticFetching,
    isError: isSemanticError,
    isPaused: semanticPaused,
  } = useQuery({ ...semanticSearchQuery(debounced, SEMANTIC_LIMIT), retry: 0 });
  const searchPending = isFetching || isSemanticFetching;
  const slowSearch = useSlowFlag(searchPending);
  const searchGuidance = isMistypedSs58(debounced)
    ? MISTYPED_ADDRESS_NOTE
    : slowSearch
      ? SLOW_SEARCH_NOTE
      : null;
  // cmdk no longer filters rows (it re-sorted the groups, #12025), so the
  // nearest-neighbour semantic rows keep the bar cmdk applied to them.
  const semanticHits = (isSemanticError ? [] : (semanticData?.data.results ?? [])).filter((r) =>
    looselyMatches(
      `semantic ${r.type ?? ""} ${r.title ?? r.url ?? r.slug ?? ""} ${r.subtitle ?? ""}`,
      debounced,
    ),
  );

  const recentSet = useMemo(() => new Set(recent.map((r) => r.toLowerCase())), [recent]);

  const hits = useMemo(() => {
    const filtered =
      scope === "all" || scope === ("route" as SearchScope)
        ? allHits
        : allHits.filter((h) => hitKind(h) === scope);
    if (!debounced) return filtered;
    return [...filtered].sort(
      (a, b) => scoreHit(b, debounced, recentSet) - scoreHit(a, debounced, recentSet),
    );
  }, [allHits, scope, debounced, recentSet]);

  const grouped = useMemo(() => groupSearchHits(hits, expandedGroups), [hits, expandedGroups]);

  // Docs pages -- fetched once per palette session (they're static content
  // baked in at build time, so an Infinity staleTime is correct here, unlike
  // the API-freshness-driven STALE_* constants used by the search queries
  // above).
  const {
    data: docsNav,
    isFetching: fetchingDocs,
    isError: docsFailed,
    isPaused: docsPaused,
  } = useQuery({
    queryKey: ["docs-nav"],
    queryFn: () => getDocsNav(),
    staleTime: Infinity,
    gcTime: Infinity,
  });

  const docsRoutes = useMemo<RouteEntry[]>(
    () =>
      (docsNav ?? []).map((page) => ({
        label: page.title,
        to: page.url,
        hint: page.description || undefined,
        icon: DOCS_ICON_OVERRIDES[page.url] ?? BookOpen,
        scope: "route",
      })),
    [docsNav],
  );

  const allRoutes = useMemo<RouteEntry[]>(
    () => [...STATIC_ROUTES_HEAD, ...docsRoutes, ...STATIC_ROUTES_TAIL],
    [docsRoutes],
  );

  const filteredRoutes = useMemo(() => {
    if (scope !== "all" && scope !== ("route" as SearchScope)) return [];
    if (!debounced) return allRoutes;
    const n = debounced.toLowerCase();
    return allRoutes
      .filter((r) => r.label.toLowerCase().includes(n) || (r.hint ?? "").toLowerCase().includes(n))
      .sort((a, b) => {
        const an = a.label.toLowerCase();
        const bn = b.label.toLowerCase();
        const ax = an === n ? 3 : an.startsWith(n) ? 2 : 1;
        const bx = bn === n ? 3 : bn.startsWith(n) ? 2 : 1;
        return bx - ax;
      });
  }, [debounced, scope, allRoutes]);

  // While searching, pages follow the entity groups and are capped the same
  // way; the idle list is the full page index, without long descriptions.
  const shownRoutes =
    debounced && !expandedGroups.has(ROUTE_GROUP)
      ? filteredRoutes.slice(0, SEARCH_GROUP_CAP)
      : filteredRoutes;
  const hiddenRoutes = filteredRoutes.length - shownRoutes.length;

  const navigateTargets = useMemo(() => {
    if (!debounced) return [];
    const q = debounced.trim();
    const targets: Array<{
      label: string;
      hint: string;
      target: Target;
      kind: string;
      icon: typeof User;
      searchValue?: string;
    }> = [];
    if (isValidH160(q)) {
      targets.push({
        label: `EVM ${q.slice(0, 10)}\u2026${q.slice(-6)}`,
        hint: "find the account this EVM address maps to",
        target: { to: "/accounts", search: { h160: normalizeH160(q) } },
        searchValue: q,
        kind: "account",
        icon: User,
      });
    }
    const neuronRef = /^(\d{1,4}):(\d{1,5})$/.exec(q);
    if (neuronRef && Number(neuronRef[1]) <= 1024) {
      targets.push({
        label: `Subnet ${neuronRef[1]} \u00b7 uid ${neuronRef[2]}`,
        hint: "jump to a neuron by netuid:uid",
        target: {
          to: "/subnets/$netuid",
          params: { netuid: neuronRef[1]! },
          search: { uid: Number(neuronRef[2]) },
        },
        kind: "subnet",
        icon: Hash,
      });
    }
    // A bare number in netuid range is a subnet AND a block (#12025); both
    // are offered, subnet first, the same way the homepage omnibox does.
    for (const destination of numericQueryDestinations(q)) {
      targets.push(
        destination.kind === "subnet"
          ? {
              label: `Subnet ${destination.netuid}`,
              hint: "go to subnet by netuid",
              target: {
                to: "/subnets/$netuid",
                params: { netuid: String(destination.netuid) },
              },
              kind: "subnet",
              icon: Layers,
            }
          : {
              label: `Block #${destination.ref}`,
              hint: "jump to block by number",
              target: { to: "/blocks/$ref", params: { ref: destination.ref } },
              kind: "block",
              icon: Hash,
            },
      );
    }
    for (const { kind, value, label, hint, to, params } of hashSearchDestinations(q)) {
      targets.push({
        label,
        hint,
        target: { to, params },
        searchValue: value,
        kind,
        icon: kind === "block" ? Hash : ArrowRightLeft,
      });
    }
    const explicit = explicitSearchDestination(q);
    if (explicit) {
      targets.push({
        label: explicit.label,
        hint: explicit.hint,
        target: { to: explicit.to, params: explicit.params },
        kind: explicit.kind,
        icon: EXPLICIT_ICONS[explicit.kind],
        searchValue: explicit.value,
      });
    }
    return targets;
  }, [debounced]);

  const resolveHref = useCallback((hit: SearchHit): Target => {
    const kind = (hit.kind ?? "").toLowerCase();
    if (kind === "subnet" && hit.netuid != null)
      return { to: "/subnets/$netuid", params: { netuid: String(hit.netuid) } };
    if (kind === "provider" && hit.slug)
      return { to: "/providers/$slug", params: { slug: hit.slug } };
    if (kind === "surface") return { to: "/apis" };
    if (kind === "endpoint") return { to: "/apis/endpoints" };
    if (hit.netuid != null)
      return { to: "/subnets/$netuid", params: { netuid: String(hit.netuid) } };
    const safeUrl = safeExternalUrl(hit.url);
    if (safeUrl) return { external: safeUrl };
    return { to: "/" };
  }, []);

  const openTarget = useCallback(
    (target: Target, kind: string, openNew = false) => {
      if (debounced) pushRecent(debounced);
      trackSelection(kind);
      // Suggestions and Ask citations can use the same navigation handler.
      if (debounced && kind !== "citation")
        captureProductEvent("search_result_selected", {
          surface: "palette",
          kind,
          external: "external" in target,
        });
      if ("external" in target) {
        window.open(target.external, "_blank", "noopener,noreferrer");
        onOpenChange(false);
        return;
      }
      if (openNew) {
        trackAction("open:new-tab");
        window.open(targetToHref(target), "_blank", "noopener,noreferrer");
        onOpenChange(false);
        return;
      }
      trackAction("open:same-tab");
      onOpenChange(false);
      router.navigate({
        to: target.to,
        params: target.params,
        search: target.search ?? {},
      });
    },
    [router, onOpenChange, debounced],
  );

  const copyLink = useCallback(async (target: Target, label: string) => {
    try {
      const url = absoluteUrl(targetToHref(target));
      await navigator.clipboard.writeText(url);
      trackAction("copy:link");
      toast.success("Link copied", { description: label });
    } catch {
      toast.error("Failed to copy link");
    }
  }, []);

  const openInNewTab = useCallback(
    (target: Target, kind: string) => {
      openTarget(target, kind, true);
    },
    [openTarget],
  );

  // Detect ⌘/Ctrl for "open in new tab" hint + ⌘C copy
  const [modifier, setModifier] = useState(false);
  useEffect(() => {
    if (!open) return;
    function down(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey) setModifier(true);
    }
    function up(e: KeyboardEvent) {
      if (!e.metaKey && !e.ctrlKey) setModifier(false);
    }
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [open]);

  const onScopeChange = (next: SearchScope) => {
    setScope(next);
    trackScope(next);
  };

  // #8381: selecting the Ask row. `trackAction` keeps the existing
  // local-only palette-analytics.ts instrumentation consistent with every
  // other selection here; `captureProductEvent` is the new, real PostHog
  // event -- there was previously no search-usage telemetry visible outside
  // the visitor's own browser (see this file's other trackX calls, all
  // localStorage-only). The typed event carries only the question LENGTH
  // (#14206): raw question text stays in this browser's local recent-search
  // storage and is never shipped to analytics.
  const onAskSelect = useCallback(() => {
    const question = debounced.trim();
    if (!question) return;
    pushRecent(question);
    trackAction("ask:submit");
    captureProductEvent("ask_submitted", { question_length: question.length });
    askedQuestion.current = question;
    setShowApiCall(false);
    setView("ask");
    askMutation.mutate(question);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- askMutation.mutate is stable (react-query), askMutation itself would churn this on every mutation state change
  }, [debounced]);

  const onAskRetry = useCallback(() => {
    if (!askedQuestion.current) return;
    askMutation.mutate(askedQuestion.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onAskCitationSelect = useCallback(
    (citation: AskCitation) => {
      const target = resolveHref({
        id: `citation-${citation.ref}`,
        netuid: citation.netuid ?? undefined,
        slug: citation.slug ?? undefined,
        url: citation.url ?? undefined,
      });
      openTarget(target, "citation", modifier);
    },
    [resolveHref, openTarget, modifier],
  );

  const showSuggestions = !debounced;

  // Count every matching group, including direct jumps and pages. An
  // unavailable index cannot establish a zero-result search.
  const resultCount =
    hits.length + semanticHits.length + filteredRoutes.length + navigateTargets.length;
  const showNoMatches =
    debounced && !searchPending && !searchGuidance && !isIndexSearchError && resultCount === 0;
  const incomplete =
    isIndexSearchError ||
    isSemanticError ||
    docsFailed ||
    indexPaused ||
    semanticPaused ||
    docsPaused;
  const lastTracked = useRef("");
  useEffect(() => {
    if (!open || !debounced) {
      lastTracked.current = "";
      return;
    }
    if (view !== "results" || searchPending || fetchingDocs || q.trim() !== debounced) return;
    const outcome = incomplete && resultCount === 0 ? "incomplete" : "settled";
    const key = JSON.stringify([debounced, scope, outcome]);
    if (lastTracked.current === key) return;
    lastTracked.current = key;
    if (outcome === "settled") trackQuery(debounced, resultCount);
    captureSearchOutcome("palette", debounced.length, resultCount, incomplete);
  }, [debounced, q, scope, open, view, searchPending, fetchingDocs, incomplete, resultCount]);

  const filterSubnetsByQuery = useCallback(() => {
    pushRecent(debounced);
    trackAction("filter:subnets");
    onOpenChange(false);
    navigate({ to: "/subnets", search: { q: debounced } });
  }, [debounced, navigate, onOpenChange]);

  const filterEndpointsByQuery = useCallback(() => {
    pushRecent(debounced);
    trackAction("filter:endpoints");
    onOpenChange(false);
    navigate({ to: "/apis/endpoints", search: { q: debounced } });
  }, [debounced, navigate, onOpenChange]);

  return (
    // CommandDialog's cmdk root filters and re-sorts rows by its own fuzzy
    // score, which hid server results the omnibox shows and moved whole groups
    // ahead of the subnet for a query like "19" (#12025). Every row here is
    // already matched to the query (the server ranks hits; pages and jump
    // targets are matched below), so this root keeps the order rendered.
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="overflow-hidden p-0 max-w-[calc(100vw-2rem)] sm:max-w-lg">
        <Command
          shouldFilter={false}
          className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group]:not([hidden])_~[cmdk-group]]:pt-0 [&_[cmdk-group]]:px-2 [&_[cmdk-input-wrapper]_svg]:h-5 [&_[cmdk-input-wrapper]_svg]:w-5 [&_[cmdk-input]]:h-12 [&_[cmdk-item]]:px-2 [&_[cmdk-item]]:py-3 [&_[cmdk-item]_svg]:h-5 [&_[cmdk-item]_svg]:w-5"
        >
          <CommandInput
            value={q}
            onValueChange={(next) => {
              setQ(next);
              // #8381: editing the query after an answer is showing backs out to
              // results -- the old answer no longer matches what's typed, same
              // reasoning as not letting a stale entity list linger.
              if (view !== "results") setView("results");
            }}
            placeholder="Search subnets, surfaces, endpoints, providers, docs…"
            // #6414: the per-row Copy button was mouse-only -- cmdk keeps focus on
            // this input, so a keyboard user could never reach it. ⌘/Ctrl+C now
            // copies the highlighted row's link by triggering that row's own Copy
            // button (Open-in-new-tab already has ⌘+Enter via onSelect's modifier).
            //
            // #8381: Escape backs the Ask answer view out to results instead of
            // closing the whole palette (requirement 6) -- intercepted HERE,
            // directly on the focused input (the actual event target), rather
            // than via a document-level listener: bubble-phase propagation
            // always reaches the target's own handler before any ancestor's
            // (including Radix Dialog's own Escape-closes-the-dialog listener),
            // so stopPropagation() here is a genuine DOM-order guarantee, not a
            // mount-order gamble.
            onKeyDown={(e) => {
              if (e.key === "Escape" && view === "ask") {
                e.preventDefault();
                e.stopPropagation();
                setView("results");
                return;
              }
              const input = e.currentTarget;
              const hasTextSelection = input.selectionStart !== input.selectionEnd;
              if (!isCopySelectedKey(e, hasTextSelection)) return;
              const selected = document.querySelector("[cmdk-item][aria-selected='true']");
              const copyBtn = selected?.querySelector<HTMLButtonElement>('[data-action="copy"]');
              if (copyBtn) {
                e.preventDefault();
                copyBtn.click();
              }
            }}
          />

          {/* Scope filter row */}
          <div className="flex items-center gap-1 px-3 py-2 border-b border-border overflow-x-auto">
            {SCOPES.map((s) => {
              const active = scope === s.key;
              return (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => onScopeChange(s.key)}
                  className={classNames(
                    "shrink-0 rounded border px-2.5 py-1 text-10 transition-colors",
                    active
                      ? "border-accent/60 bg-accent/10 text-accent"
                      : "border-border bg-paper text-ink-muted hover:text-ink-strong hover:border-ink/30",
                  )}
                >
                  {s.label}
                </button>
              );
            })}
            {searchPending && debounced && !searchGuidance ? (
              <span className="ml-auto text-10 text-ink-muted">searching…</span>
            ) : null}
          </div>

          <CommandList className="max-h-[60vh]">
            {/* #8381: the Ask answer view replaces the results list entirely
            while active -- CommandEmpty is cmdk's own "zero CommandItems
            matched" fallback, which would otherwise render alongside (or
            instead of) the answer panel below since no CommandItem exists
            during that view. */}
            {view === "ask" ? (
              <div className="px-3 py-4">
                <AskAnswerPanel
                  question={askedQuestion.current}
                  mutation={askMutation}
                  elapsedMs={askElapsedMs}
                  showApiCall={showApiCall}
                  onToggleApiCall={() => setShowApiCall((v) => !v)}
                  onRetry={onAskRetry}
                  onCitationSelect={onAskCitationSelect}
                />
              </div>
            ) : null}

            {view !== "results" ? null : (
              <>
                {debounced && isIndexSearchError ? (
                  <div
                    role="status"
                    className="flex items-center justify-between gap-3 border-b border-border px-3 py-2 text-11 text-ink-muted"
                  >
                    <span>Registry suggestions are temporarily unavailable.</span>
                    <button
                      type="button"
                      onClick={() => void refetchIndexSearch()}
                      className="shrink-0 text-11 text-ink hover:text-ink-strong underline underline-offset-2 transition-colors"
                    >
                      Retry
                    </button>
                  </div>
                ) : null}
                {searchGuidance ? (
                  <p
                    role="status"
                    className="border-b border-border px-3 py-2 text-11 text-ink-muted"
                  >
                    {searchGuidance}
                  </p>
                ) : (
                  <CommandEmpty>
                    {searchPending
                      ? "Searching…"
                      : isIndexSearchError
                        ? "Registry suggestions are unavailable."
                        : showNoMatches
                          ? null
                          : debounced
                            ? "No matches."
                            : "Start typing to search."}
                  </CommandEmpty>
                )}

                {/* Stated here, not left to CommandEmpty: that renders on cmdk's own
                    count of registered rows, which this root no longer filters
                    (#12025), so the no-match answer must not depend on it. */}
                {showNoMatches ? (
                  <div className="px-3 py-3 space-y-3 border-b border-border">
                    <p role="status" className="text-13 text-ink-strong">
                      No matches for &quot;{debounced}&quot;
                    </p>
                    <p className="text-11 text-ink-muted">
                      Try a suggested query or filter a list by your search.
                    </p>
                    <div>
                      <div className="text-10 text-ink-muted mb-1.5">Try</div>
                      <ul className="flex flex-wrap gap-1">
                        {SUGGESTED_QUERIES.map((s) => (
                          <li key={s}>
                            <button
                              type="button"
                              onClick={() => setQ(s)}
                              className="rounded border border-dashed border-ink-subtle bg-paper px-2.5 py-1 text-13 text-ink-muted hover:text-ink-strong hover:border-ink/30 transition-colors"
                            >
                              {s}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <div className="text-10 text-ink-muted mb-1.5">Filter</div>
                      <ul className="flex flex-col gap-1.5">
                        <li>
                          <button
                            type="button"
                            onClick={filterSubnetsByQuery}
                            className="flex w-full items-center gap-2 rounded border border-border bg-card px-3 py-2 text-left text-13 text-ink-strong hover:border-accent/40 hover:bg-surface transition-colors"
                          >
                            <Search className="size-4 shrink-0 text-ink-muted" />
                            <span>Filter /subnets by "{debounced}"</span>
                          </button>
                        </li>
                        <li>
                          <button
                            type="button"
                            onClick={filterEndpointsByQuery}
                            className="flex w-full items-center gap-2 rounded border border-border bg-card px-3 py-2 text-left text-13 text-ink-strong hover:border-accent/40 hover:bg-surface transition-colors"
                          >
                            <Wifi className="size-4 shrink-0 text-ink-muted" />
                            <span>Filter /endpoints by "{debounced}"</span>
                          </button>
                        </li>
                      </ul>
                    </div>
                  </div>
                ) : null}

                {showSuggestions ? (
                  <div className="px-3 py-3 space-y-3 border-b border-border">
                    {recent.length > 0 ? (
                      <div>
                        <div className="flex items-center justify-between mb-1.5">
                          <div className="text-10 text-ink-muted">Recent</div>
                          <button
                            type="button"
                            onClick={() => {
                              clearRecent();
                              setRecent([]);
                            }}
                            className="text-10 text-ink-muted hover:text-ink-strong transition-colors"
                          >
                            Clear
                          </button>
                        </div>
                        <ul className="flex flex-wrap gap-1">
                          {recent.map((r) => (
                            <li key={r}>
                              <button
                                type="button"
                                onClick={() => setQ(r)}
                                className="rounded border border-border bg-card px-2.5 py-1 text-13 text-ink hover:border-accent/40 hover:text-accent transition-colors"
                              >
                                {r}
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    <div>
                      <div className="text-10 text-ink-muted mb-1.5">Try</div>
                      <ul className="flex flex-wrap gap-1">
                        {SUGGESTED_QUERIES.map((s) => (
                          <li key={s}>
                            <button
                              type="button"
                              onClick={() => setQ(s)}
                              className="rounded border border-dashed border-ink-subtle bg-paper px-2.5 py-1 text-13 text-ink-muted hover:text-ink-strong hover:border-ink/30 transition-colors"
                            >
                              {s}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                ) : null}

                {navigateTargets.length > 0 ? (
                  <CommandGroup heading="Go to">
                    {navigateTargets.map((n) => {
                      const Icon = n.icon;
                      return (
                        <CommandItem
                          key={`nav-${n.kind}-${n.label}`}
                          value={`nav ${n.kind} ${n.label} ${n.hint} ${n.searchValue ?? ""}`}
                          onSelect={() => openTarget(n.target, n.kind, modifier)}
                          className="group/item flex items-center gap-3"
                        >
                          <Icon className="size-4 text-ink-muted shrink-0" />
                          <div className="flex-1 min-w-0">
                            <div className="text-13 text-ink-strong truncate">{n.label}</div>
                            <div className="text-10 text-ink-muted truncate">{n.hint}</div>
                          </div>
                          <ItemActions
                            onCopy={() => copyLink(n.target, n.label)}
                            onNewTab={() => openInNewTab(n.target, n.kind)}
                          />
                          <CommandShortcut className="text-13">{n.kind}</CommandShortcut>
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                ) : null}

                {grouped.map(({ kind, label, shown, hidden }) => {
                  const meta = KIND_META[kind] ?? {
                    label,
                    icon: Search,
                    cls: "text-ink-muted",
                  };
                  const Icon = meta.icon;
                  return (
                    <CommandGroup key={kind} heading={label}>
                      {shown.map((h) => {
                        const target = resolveHref(h);
                        const title = h.title ?? h.url ?? h.id;
                        const subtitle =
                          h.netuid != null
                            ? `netuid ${h.netuid}`
                            : h.url
                              ? h.url
                              : h.slug
                                ? h.slug
                                : "";
                        return (
                          <CommandItem
                            key={h.id}
                            value={`${kind} ${title} ${subtitle}`}
                            onSelect={() => openTarget(target, kind, modifier)}
                            className="group/item flex items-center gap-3"
                          >
                            <Icon className={classNames("size-4 shrink-0", meta.cls)} />
                            <div className="flex-1 min-w-0">
                              <div className="text-13 text-ink-strong truncate">{title}</div>
                              {subtitle ? (
                                <div className="text-10 text-ink-muted truncate">{subtitle}</div>
                              ) : null}
                            </div>
                            <ItemActions
                              onCopy={() => copyLink(target, String(title))}
                              onNewTab={() => openInNewTab(target, kind)}
                            />
                            <CommandShortcut className="text-13">{meta.label}</CommandShortcut>
                          </CommandItem>
                        );
                      })}
                      {hidden > 0 ? (
                        <ShowMoreItem
                          hidden={hidden}
                          label={label}
                          onSelect={() => expandGroup(kind)}
                        />
                      ) : null}
                    </CommandGroup>
                  );
                })}

                {filteredRoutes.length > 0 ? (
                  <CommandGroup heading="Jump to">
                    {shownRoutes.map((r) => {
                      const Icon = r.icon;
                      const target: Target = { to: r.to };
                      return (
                        <CommandItem
                          key={r.to}
                          value={`route ${r.label} ${r.hint ?? ""}`}
                          onSelect={() => openTarget(target, "route", modifier)}
                          className="group/item flex items-center gap-3"
                        >
                          <Icon className="size-4 text-ink-muted shrink-0" />
                          <div className="flex-1 min-w-0">
                            <div className="text-13 text-ink-strong truncate">{r.label}</div>
                            {r.hint && debounced ? (
                              <div className="text-10 text-ink-muted truncate">{r.hint}</div>
                            ) : null}
                          </div>
                          <ItemActions
                            onCopy={() => copyLink(target, r.label)}
                            onNewTab={() => openInNewTab(target, "route")}
                          />
                          <CommandShortcut className="text-10">page</CommandShortcut>
                        </CommandItem>
                      );
                    })}
                    {hiddenRoutes > 0 ? (
                      <ShowMoreItem
                        hidden={hiddenRoutes}
                        label="pages"
                        onSelect={() => expandGroup(ROUTE_GROUP)}
                      />
                    ) : null}
                  </CommandGroup>
                ) : null}

                {/* #3994: the "Semantic matches" group was verified to render cleanly —
            no clipping, overlap, or contrast issues — at all six viewport/theme
            combinations (mobile/tablet/desktop × light/dark), closing the
            evidence gap left by #3847's misleading before/after captures. */}
                {semanticHits.length > 0 ? (
                  <CommandGroup heading="Semantic matches">
                    {semanticHits.map((r, i) => {
                      const kind = (r.type ?? "").toLowerCase();
                      const meta = KIND_META[kind] ?? {
                        label: kind || "Match",
                        icon: Sparkles,
                        cls: "text-ink-muted",
                      };
                      const Icon = meta.icon;
                      const target = resolveHref({
                        id: `semantic-${i}`,
                        kind: r.type ?? undefined,
                        netuid: r.netuid ?? undefined,
                        slug: r.slug ?? undefined,
                        url: r.url ?? undefined,
                      });
                      const title = r.title ?? r.url ?? r.slug ?? "Untitled";
                      const subtitle =
                        r.subtitle ??
                        (r.netuid != null ? `netuid ${r.netuid}` : (r.slug ?? r.url ?? ""));
                      return (
                        <CommandItem
                          key={`semantic-${i}-${r.url ?? r.title ?? i}`}
                          value={`semantic ${kind} ${title} ${subtitle}`}
                          onSelect={() => openTarget(target, kind || "semantic", modifier)}
                          className="group/item flex items-center gap-3"
                        >
                          <Icon className={classNames("size-4 shrink-0", meta.cls)} />
                          <div className="flex-1 min-w-0">
                            <div className="text-13 text-ink-strong truncate">{title}</div>
                            {subtitle ? (
                              <div className="text-10 text-ink-muted truncate">{subtitle}</div>
                            ) : null}
                          </div>
                          <ItemActions
                            onCopy={() => copyLink(target, String(title))}
                            onNewTab={() => openInNewTab(target, kind || "semantic")}
                          />
                          <CommandShortcut className="text-13 text-accent">
                            AI {Math.round(r.score * 100)}%
                          </CommandShortcut>
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                ) : null}

                {/* #8381 requirement 1: always rendered BENEATH entity results
            (below every kind group and the semantic-matches group above),
            never instead of them -- detection only decides whether this row
            is offered, it never hides or reorders anything else. */}
                {debounced && shouldShowAskRow(debounced) ? (
                  <CommandGroup heading="Ask">
                    <CommandItem
                      value={`ask ${debounced}`}
                      onSelect={onAskSelect}
                      className="group/item flex items-center gap-3"
                    >
                      <Sparkles className="size-4 shrink-0 text-accent" />
                      <div className="flex-1 min-w-0">
                        <div className="text-13 text-ink-strong truncate">Ask: "{debounced}"</div>
                        <div className="text-10 text-ink-muted truncate">
                          Grounded answer with citations, over the whole registry
                        </div>
                      </div>
                      <CommandShortcut className="text-13 text-accent">AI</CommandShortcut>
                    </CommandItem>
                  </CommandGroup>
                ) : null}

                {debounced && !showNoMatches ? (
                  <>
                    <CommandSeparator />
                    <CommandGroup heading="Actions">
                      <CommandItem
                        value={`filter subnets ${debounced}`}
                        onSelect={filterSubnetsByQuery}
                        className="flex items-center gap-3"
                      >
                        <Search className="size-4 text-ink-muted" />
                        <span className="text-13 text-ink-strong">
                          Filter /subnets by "{debounced}"
                        </span>
                      </CommandItem>
                      <CommandItem
                        value={`filter endpoints ${debounced}`}
                        onSelect={filterEndpointsByQuery}
                        className="flex items-center gap-3"
                      >
                        <Wifi className="size-4 text-ink-muted" />
                        <span className="text-13 text-ink-strong">
                          Filter /endpoints by "{debounced}"
                        </span>
                      </CommandItem>
                    </CommandGroup>
                  </>
                ) : null}
              </>
            )}
          </CommandList>
          <div className="border-t border-border px-3 py-2 flex items-center justify-between text-10 text-ink-muted">
            {view === "ask" ? (
              <span className="inline-flex items-center gap-2 flex-wrap">
                <Kbd>Esc</Kbd> back to results
              </span>
            ) : (
              <span className="inline-flex items-center gap-2 flex-wrap">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd> move <Kbd>⏎</Kbd> open <Kbd>⌘</Kbd>
                <Kbd>⏎</Kbd> new tab <Kbd>⌘</Kbd>
                <Kbd>C</Kbd> copy <Kbd>Esc</Kbd> close
              </span>
            )}
            <span className="inline-flex items-center gap-1">
              <Star className="size-2.5" />
              {modifier ? "new tab" : "navigate"}
            </span>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
}

// #8381: the Ask answer view -- pending (with the elapsed-time / "still
// working" latency-honesty affordance from requirement 3), error (with
// retry), and success (answer + citation chips + Run-as-API-call) states.
// Citations resolve through the SAME resolveHref an entity search result
// uses (passed in via onCitationSelect), not ask-box.tsx's own
// always-external CitationRow -- a citation naming a subnet the palette
// already knows how to route to should navigate in-app, not bounce out.
function AskAnswerPanel({
  question,
  mutation,
  elapsedMs,
  showApiCall,
  onToggleApiCall,
  onRetry,
  onCitationSelect,
}: {
  question: string;
  mutation: UseMutationResult<AskAnswerData, unknown, string>;
  elapsedMs: number;
  showApiCall: boolean;
  onToggleApiCall: () => void;
  onRetry: () => void;
  onCitationSelect: (citation: AskCitation) => void;
}) {
  return (
    <div className="space-y-3">
      <div className="text-13 text-ink-muted">
        Ask: <span className="text-ink-strong">"{question}"</span>
      </div>

      {mutation.isPending ? (
        <div className="min-w-0 px-3 py-3 text-13 text-ink-muted flex items-center gap-2">
          <Loader2 className="size-4 shrink-0 animate-spin text-accent" aria-hidden />
          <span>
            {elapsedMs > 10_000 ? "Still working… " : "Thinking… "}
            {formatDecimal(elapsedMs / 1000, 1)}s
          </span>
        </div>
      ) : null}

      {mutation.isError ? (
        <div
          role="alert"
          className="space-y-2 rounded border border-health-down/30 bg-health-down/5 px-3 py-3"
        >
          <p className="text-13 text-health-down">{describeAskError(mutation.error)}</p>
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 rounded border border-border bg-card px-2.5 py-1 text-13 text-ink-muted hover:text-ink-strong hover:border-ink/30"
          >
            <RotateCcw className="size-3.5" aria-hidden /> Retry
          </button>
        </div>
      ) : null}

      {mutation.data ? (
        <div className="space-y-3 rounded border border-accent/30 bg-accent-surface p-3">
          <p className="text-13 leading-relaxed text-ink-strong">{mutation.data.answer}</p>
          {mutation.data.citations.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {mutation.data.citations.map((c) => (
                <button
                  key={c.ref}
                  type="button"
                  onClick={() => onCitationSelect(c)}
                  title={citationMeta(c)}
                  className="inline-flex items-center gap-1 rounded border border-border bg-paper px-2 py-0.5 text-10 text-ink-muted transition-colors hover:border-accent/40 hover:text-accent"
                >
                  [{c.ref}] {citationLabel(c)}
                </button>
              ))}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-10 text-ink-muted">
              {sourceCountLabel(mutation.data.context_count, mutation.data.model)}
            </span>
            <button
              type="button"
              onClick={onToggleApiCall}
              className="inline-flex items-center gap-1.5 rounded border border-border bg-card px-2 py-1 text-13 text-ink-muted hover:text-ink-strong hover:border-ink/30"
            >
              <Code2 className="size-3.5" aria-hidden />
              {showApiCall ? "Hide API call" : "Run as API call"}
            </button>
          </div>
          {showApiCall ? (
            <EndpointSnippet rows={[{ label: "Ask", path: "/api/v1/ask", body: { question } }]} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** The row that reveals the rest of a capped group (#12025). */
function ShowMoreItem({
  hidden,
  label,
  onSelect,
}: {
  hidden: number;
  label: string;
  onSelect: () => void;
}) {
  return (
    <CommandItem
      value={`more ${label}`}
      onSelect={onSelect}
      className="flex items-center gap-3 text-ink-muted"
    >
      <ChevronDown className="size-4 shrink-0" />
      <span className="text-13">
        Show {hidden} more {label.toLowerCase()}
      </span>
    </CommandItem>
  );
}

function ItemActions({ onCopy, onNewTab }: { onCopy: () => void; onNewTab: () => void }) {
  const stop = (e: MouseEvent | PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
  };
  return (
    <span
      className="hidden group-hover/item:inline-flex group-data-[selected=true]/item:inline-flex items-center gap-1 mr-1"
      onPointerDown={stop}
      onMouseDown={stop}
    >
      <button
        type="button"
        // #6414: the keyboard ⌘/Ctrl+C handler on CommandInput finds the
        // selected row's button by this attribute and clicks it, so the copy
        // path stays in one place (this onClick) for both mouse and keyboard.
        data-action="copy"
        onClick={(e) => {
          stop(e);
          onCopy();
        }}
        title="Copy link"
        aria-label="Copy link"
        className="inline-flex items-center justify-center size-6 rounded border border-border bg-paper text-ink-muted hover:text-ink-strong hover:border-accent/40 transition-colors"
      >
        <Copy className="size-3" />
      </button>
      <button
        type="button"
        onClick={(e) => {
          stop(e);
          onNewTab();
        }}
        title="Open in new tab"
        aria-label="Open in new tab"
        className="inline-flex items-center justify-center size-6 rounded border border-border bg-paper text-ink-muted hover:text-ink-strong hover:border-accent/40 transition-colors"
      >
        <ExternalLink className="size-3" />
      </button>
    </span>
  );
}
