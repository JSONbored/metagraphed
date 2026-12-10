import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Activity,
  ArrowRight,
  ArrowRightLeft,
  Clock,
  Hash,
  Layers,
  Network,
  Rss,
  Search,
  User,
  Wifi,
  Workflow,
} from "lucide-react";
import { searchQuery } from "@/lib/metagraphed/search-query";
import { classNames } from "@/lib/metagraphed/format";
import { Kbd, safeExternalUrl } from "@jsonbored/ui-kit";
import { loadRecent, pushRecent } from "@/lib/metagraphed/search-history";
import {
  MISTYPED_ADDRESS_NOTE,
  SLOW_SEARCH_NOTE,
  isChecksumValidSs58,
  isMistypedSs58,
  isValidH160,
  normalizeH160,
} from "@/lib/metagraphed/accounts";
import { useSlowFlag } from "@/hooks/use-slow-flag";
import { shortHash } from "@/lib/metagraphed/blocks";
import { numericQueryDestinations } from "@/lib/metagraphed/numeric-query";
import { resolveAddress } from "@/lib/metagraphed/resolve-address";
import { isCompositeExtrinsicRef } from "@/lib/metagraphed/extrinsics";
import { pickPromotedSubnetHit, hitKind } from "@/lib/metagraphed/search-hit-score";
import { groupSearchHits } from "@/lib/metagraphed/search-groups";

interface Props {
  /** Opens the full command palette modal (still bound to ⌘K). */
  onOpenPalette: () => void;
}

interface Hit {
  id: string;
  kind?: string;
  type?: string;
  title?: string;
  url?: string;
  netuid?: number;
  slug?: string;
}

const KIND_ICON: Record<string, typeof Layers> = {
  subnet: Layers,
  surface: Workflow,
  endpoint: Wifi,
  provider: Network,
};

const NAV_LINKS = [
  {
    to: "/subnets",
    label: "Subnets",
    hint: "All active Finney subnets",
    Icon: Layers,
  },
  {
    to: "/apis",
    label: "Surfaces",
    hint: "Verified public interfaces",
    Icon: Workflow,
  },
  {
    to: "/apis/endpoints",
    label: "Endpoints",
    hint: "RPC, APIs, streams",
    Icon: Wifi,
  },
  {
    to: "/apis/providers",
    label: "Providers",
    hint: "Teams & infrastructure",
    Icon: Network,
  },
  {
    to: "/chain/blocks",
    label: "Blocks",
    hint: "Chain block explorer",
    Icon: Hash,
  },
  {
    to: "/chain/events",
    label: "Events",
    hint: "Chain event feed",
    Icon: Rss,
  },
  {
    to: "/accounts",
    label: "Accounts",
    hint: "Hotkey & coldkey activity",
    Icon: User,
  },
] as const;

function hrefFor(hit: Hit): string {
  const k = hitKind(hit);
  if (k === "subnet" && hit.netuid != null) return `/subnets/${hit.netuid}`;
  if (k === "provider" && hit.slug) return `/providers/${hit.slug}`;
  if (k === "surface") return "/apis";
  if (k === "endpoint") return "/apis/endpoints";
  if (hit.netuid != null) return `/subnets/${hit.netuid}`;
  return hit.url ?? "/";
}

type NavTarget =
  | { kind: "hit"; hit: Hit }
  | { kind: "action" }
  | {
      kind: "nav";
      label: string;
      hint: string;
      to: string;
      params?: Record<string, string | number>;
      /** Query string for targets whose destination is a search param rather
       * than a path segment -- `?h160=` and `?uid=` (metagraphed-infra#373/#376). */
      search?: Record<string, string | number>;
      icon: typeof User;
      badge: string;
    };

/**
 * Navbar omnibox. Real text input with a wide live-suggestions popover.
 * Supports direct navigation by ss58 wallet address, block number, and 0x
 * tx/block hash — paste any of those and jump straight to the right page.
 * ⌘K opens the full command palette.
 */
export function NavOmnibox({ onOpenPalette }: Props) {
  const navigate = useNavigate();
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [active, setActive] = useState(0);
  const [recent, setRecent] = useState<string[]>([]);

  useEffect(() => {
    setRecent(loadRecent());
  }, [open]);

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(q.trim()), 140);
    return () => window.clearTimeout(t);
  }, [q]);

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    function onDoc(e: MouseEvent) {
      if (!wrapRef.current) return;
      if (!wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const { data, isFetching, isError } = useQuery({
    ...searchQuery(debounced, 12),
    retry: 0,
  });
  const hits = ((data?.data as Hit[] | undefined) ?? []).slice(0, 8);
  const slowSearch = useSlowFlag(isFetching);

  const promotedSubnet = useMemo(() => pickPromotedSubnetHit(hits, debounced), [hits, debounced]);

  const visibleHits = useMemo(() => {
    if (!promotedSubnet) return hits;
    return hits.filter((h) => h.id !== promotedSubnet.id);
  }, [hits, promotedSubnet]);

  // The same order and headings as the header palette (#12025). The box
  // already shows at most eight hits, so no group is capped further here.
  const grouped = useMemo(
    () => groupSearchHits(visibleHits, new Set(), Number.POSITIVE_INFINITY),
    [visibleHits],
  );

  // Detect direct-navigation targets from the query — ss58 wallet address,
  // decimal block number, 0x tx hash, or partial 0x block hash.
  const navTargets = useMemo((): NavTarget[] => {
    if (!debounced) return [];
    const q = debounced.trim();
    const targets: NavTarget[] = [];

    // CHECKSUM, not shape (metagraphed-infra#376). A one-character typo in an
    // ss58 is still 48 base58 characters, so the charset regex this used to
    // call offered it -- and the user landed on an account page reading "no
    // activity", which sounds like a fact about the address rather than "you
    // mistyped it". /api/v1/search/resolve has always verified it; this box is
    // where most people paste, and it did not.
    if (isChecksumValidSs58(q)) {
      targets.push({
        kind: "nav",
        label: `Account ${resolveAddress(q, { keep: 8 }).display}`,
        hint: q,
        to: "/accounts/$ss58",
        params: { ss58: q },
        icon: User,
        badge: "wallet",
      });
    }

    // An EVM address is a chain identifier too, and this box did not know it.
    // The page it lands on resolves the mapping (metagraphed-infra#373).
    if (isValidH160(q)) {
      targets.push({
        kind: "nav",
        label: `EVM ${q.slice(0, 10)}…${q.slice(-6)}`,
        hint: "Find the account this EVM address maps to",
        to: "/accounts",
        search: { h160: normalizeH160(q) },
        icon: User,
        badge: "wallet",
      });
    }

    // `74:12` -- the netuid:uid form the resolver recognises and this box did
    // not, so pasting one fell through to keyword search.
    const neuronRef = /^(\d{1,4}):(\d{1,5})$/.exec(q);
    if (neuronRef && Number(neuronRef[1]) <= 1024) {
      targets.push({
        kind: "nav",
        label: `Subnet ${neuronRef[1]} · uid ${neuronRef[2]}`,
        hint: "Jump to a neuron by netuid:uid",
        to: "/subnets/$netuid",
        params: { netuid: neuronRef[1]! },
        search: { uid: Number(neuronRef[2]) },
        icon: Hash,
        badge: "subnet",
      });
    }

    // A bare number in netuid range is a subnet AND a block (#12025); both
    // are offered, subnet first, the same way the header palette does.
    for (const destination of numericQueryDestinations(q)) {
      targets.push(
        destination.kind === "subnet"
          ? {
              kind: "nav",
              label: `Subnet ${destination.netuid}`,
              hint: "Go to subnet by netuid",
              to: "/subnets/$netuid",
              params: { netuid: destination.netuid },
              icon: Layers,
              badge: "subnet",
            }
          : {
              kind: "nav",
              label: `Block #${destination.ref}`,
              hint: "Jump to block by number",
              to: "/blocks/$ref",
              params: { ref: destination.ref },
              icon: Hash,
              badge: "block",
            },
      );
    }

    if (isCompositeExtrinsicRef(q)) {
      targets.push({
        kind: "nav",
        label: `Extrinsic ${q}`,
        hint: "Jump to extrinsic by block#index",
        to: "/extrinsics/$hash",
        params: { hash: q },
        icon: ArrowRightLeft,
        badge: "block#index",
      });
    }

    if (/^0x[0-9a-fA-F]{64}$/.test(q)) {
      targets.push(
        {
          kind: "nav",
          label: `Block ${shortHash(q, 8) ?? q}`,
          hint: q,
          to: "/blocks/$ref",
          params: { ref: q },
          icon: Hash,
          badge: "block hash",
        },
        {
          kind: "nav",
          label: `Extrinsic ${shortHash(q, 8) ?? q}`,
          hint: q,
          to: "/extrinsics/$hash",
          params: { hash: q },
          icon: ArrowRightLeft,
          badge: "tx hash",
        },
      );
    } else if (/^0x[0-9a-fA-F]{1,63}$/.test(q)) {
      targets.push({
        kind: "nav",
        label: `Block ${shortHash(q, 8) ?? q}`,
        hint: q,
        to: "/blocks/$ref",
        params: { ref: q },
        icon: Hash,
        badge: "partial hash",
      });
    }

    const netuidMatch = /^(?:sn\s*(\d+)|netuid\s*(\d+))$/i.exec(q);
    if (netuidMatch) {
      const n = Number(netuidMatch[1] ?? netuidMatch[2]);
      if (Number.isFinite(n) && n >= 0 && n <= 1024) {
        targets.push({
          kind: "nav",
          label: `Subnet ${n}`,
          hint: "Go to subnet by netuid",
          to: "/subnets/$netuid",
          params: { netuid: n },
          icon: Layers,
          badge: "subnet",
        });
      }
    }

    if (promotedSubnet?.netuid != null) {
      targets.push({
        kind: "nav",
        label: promotedSubnet.title ?? `Subnet ${promotedSubnet.netuid}`,
        hint: `netuid ${promotedSubnet.netuid}`,
        to: "/subnets/$netuid",
        params: { netuid: promotedSubnet.netuid },
        icon: Layers,
        badge: "subnet",
      });
    }

    return targets;
  }, [debounced, promotedSubnet]);

  const flat: NavTarget[] = useMemo(() => {
    const items: NavTarget[] = [...navTargets];
    for (const group of grouped) for (const h of group.shown) items.push({ kind: "hit", hit: h });
    if (debounced) items.push({ kind: "action" });
    return items;
  }, [navTargets, grouped, debounced]);

  useEffect(() => {
    setActive(0);
  }, [debounced, hits.length]);

  function commit(item: NavTarget) {
    if (debounced) pushRecent(debounced);
    setOpen(false);
    if (item.kind === "action") {
      navigate({ to: "/subnets", search: { q: debounced } });
      return;
    }
    if (item.kind === "nav") {
      navigate({
        to: item.to,
        params: item.params ?? {},
        search: item.search ?? {},
      });
      return;
    }
    const href = hrefFor(item.hit);
    const safeHref = safeExternalUrl(href);
    if (safeHref) {
      window.open(safeHref, "_blank", "noopener,noreferrer");
      return;
    }
    const k = hitKind(item.hit);
    if (k === "subnet" && item.hit.netuid != null) {
      navigate({ to: "/subnets/$netuid", params: { netuid: item.hit.netuid } });
    } else if (k === "provider" && item.hit.slug) {
      navigate({ to: "/providers/$slug", params: { slug: item.hit.slug } });
    } else if (k === "surface") {
      navigate({ to: "/apis" });
    } else if (k === "endpoint") {
      navigate({ to: "/apis/endpoints" });
    } else if (item.hit.netuid != null) {
      navigate({ to: "/subnets/$netuid", params: { netuid: item.hit.netuid } });
    } else {
      navigate({ to: "/" });
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive((i) => Math.min(flat.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (flat[active]) commit(flat[active]);
      else if (debounced) commit({ kind: "action" });
    } else if (e.key === "Escape") {
      setOpen(false);
      inputRef.current?.blur();
    }
  }

  const showResults = open && debounced.length > 0;
  const showSuggestions = open && !debounced;

  // Active option id for aria-activedescendant — only meaningful while the results
  // listbox is open with option rows (suggestions mode renders links, not options).
  const activeOptionId =
    showResults && active < flat.length ? `nav-omnibox-option-${active}` : undefined;

  return (
    <div
      ref={wrapRef}
      className="hidden md:block relative flex-1 max-w-xl lg:max-w-2xl xl:max-w-3xl min-w-0"
    >
      {/* Input */}
      {/* The resting state carries a border and a surface, like every other
          field on the site (`CONTROL_CLASSES` in filter-controls.tsx). It did
          not until #11689: the wrapper set `border-accent/60` when open and no
          border WIDTH at any point, so the computed width was 0px in both
          states and the site's primary control rendered as an icon and some
          placeholder text floating in the header, with nothing to say it was
          an input. The `!border-accent/60` this inherited was already inert --
          the `Panel` it overrode had had no border for some time. */}
      <div
        className={classNames(
          "w-full min-w-0 rounded border bg-card text-left text-13 transition-colors",
          "inline-flex items-center gap-2 pl-3 pr-2 py-2 min-h-10",
          // `focus-within`, not the `open` state: a composed field shows ONE
          // indicator and it belongs on the field, not on the bare <input>
          // inside it. Driving it from CSS also means it cannot drift out of
          // step with focus the way an `open`-derived ring can -- `open` is set
          // by onFocus today, and nothing guarantees it stays that way.
          "focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/20",
          open ? "border-accent/60" : "border-border hover:border-ink/25",
        )}
      >
        <Search className="size-3.5 shrink-0 text-ink-muted" />
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Explore Bittensor…"
          role="combobox"
          aria-label="Search the registry"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls="nav-omnibox-listbox"
          aria-activedescendant={activeOptionId}
          className="flex-1 min-w-0 bg-transparent outline-none text-ink-strong placeholder:text-ink-muted text-13"
        />
      </div>

      {/* Dropdown — wider than the input, right-aligned. Width is
          min(600px,60vw), not a flat 600px: the panel is anchored `right-0`
          to this wrapper, whose right edge sits well left of the viewport's
          in the md band (768px: x≈480, because the trailing action cluster
          shows its full unfolded icon row until lg). A fixed 600px panel
          therefore crossed the LEFT viewport edge there (left −120px at
          768, −88px at 800 — detector-confirmed, #8532), and the global
          `overflow-x: clip` silently cut off the first column of the
          "Jump to" grid. The existing max-w only guards the right edge's
          padding, so it never fired. 60vw keeps the left edge inside the
          viewport across the md band and restores the full 600px from
          1000px up, where the anchor has room again. */}
      {open ? (
        <div
          id="nav-omnibox-listbox"
          role="listbox"
          className="absolute right-0 mt-1.5 w-[min(600px,60vw)] max-w-[calc(100vw-1.5rem)] rounded border border-border bg-paper z-[var(--mg-z-modal)] overflow-hidden"
        >
          {/* ── Empty state: no query typed ─────────────────────────── */}
          {showSuggestions ? (
            <div>
              <div className="px-3 pt-3 pb-2">
                <p className="text-10 text-ink-muted mb-2">Jump to</p>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {NAV_LINKS.map((r) => (
                    <Link
                      key={r.to}
                      to={r.to}
                      onClick={() => setOpen(false)}
                      className="group/jump flex items-center gap-2.5 rounded border border-border bg-card px-3 py-2.5 hover:border-accent/40 hover:bg-surface transition-colors"
                    >
                      <r.Icon className="size-3.5 shrink-0 text-ink-muted group-hover/jump:text-accent transition-colors" />
                      <span className="min-w-0">
                        <span className="block text-13 font-medium text-ink-strong truncate">
                          {r.label}
                        </span>
                        <span className="block text-13 text-ink-muted truncate">{r.hint}</span>
                      </span>
                    </Link>
                  ))}
                </div>
              </div>

              <div className="mx-3 mb-2 rounded border border-border/60 px-3 py-2">
                <p className="text-13 text-ink-muted leading-relaxed">
                  <span className="font-medium text-ink">Paste anything:</span> wallet address
                  (ss58), block number, transaction hash (0x…) or block hash to jump directly.
                </p>
              </div>

              {recent.length > 0 ? (
                <div className="px-3 pb-2 border-t border-border pt-2">
                  <p className="text-10 text-ink-muted mb-2 flex items-center gap-1.5">
                    <Clock className="size-3" />
                    Recent
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {recent.slice(0, 5).map((r) => (
                      <button
                        key={r}
                        type="button"
                        onClick={() => {
                          setQ(r);
                          setOpen(true);
                          inputRef.current?.focus();
                        }}
                        className="rounded border border-border bg-card px-2.5 py-0.5 text-13 text-ink-muted hover:text-ink-strong hover:border-accent/40 transition-colors"
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="px-3 py-2 border-t border-border flex items-center justify-between">
                <span className="text-10 text-ink-muted">
                  <Kbd>↑</Kbd> <Kbd>↓</Kbd> navigate · <Kbd>↵</Kbd> open
                </span>
                <button
                  type="button"
                  onClick={onOpenPalette}
                  className="inline-flex items-center gap-1 text-10 text-ink-muted hover:text-ink-strong transition-colors"
                >
                  Full search
                  <ArrowRight className="size-2.5" />
                </button>
              </div>
            </div>
          ) : null}

          {/* ── Results state: query typed ───────────────────────────── */}
          {showResults ? (
            <div>
              {/* Direct-navigation targets (ss58 / block / extrinsic) */}
              {navTargets.length > 0 ? (
                <div className="px-2 pt-2 pb-1">
                  <p className="px-1 text-10 text-ink-muted mb-1">Go to</p>
                  {navTargets.map((n, i) => {
                    if (n.kind !== "nav") return null;
                    const Icon = n.icon;
                    const isActive = i === active;
                    return (
                      <button
                        key={`nav-${n.to}-${n.label}`}
                        type="button"
                        id={`nav-omnibox-option-${i}`}
                        role="option"
                        aria-selected={isActive}
                        onPointerEnter={() => setActive(i)}
                        onClick={() => commit(n)}
                        className={classNames(
                          "w-full flex items-center gap-3 px-3 py-2.5 rounded text-left transition-colors",
                          isActive ? "bg-surface" : "hover:bg-surface",
                        )}
                      >
                        <Icon className="size-4 shrink-0 text-accent" />
                        <span className="min-w-0 flex-1">
                          <span className="block text-13 font-medium text-ink-strong">
                            {n.label}
                          </span>
                          <span className="block text-10 text-ink-muted truncate">{n.hint}</span>
                        </span>
                        <span className="shrink-0 rounded border border-accent/30 bg-accent/10 px-2 py-0.5 text-10 text-accent/80">
                          {n.badge}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}

              {/* Search hits */}
              {isFetching && hits.length === 0 ? (
                <div role="status" className="px-3 py-4 text-center text-11 text-ink-muted">
                  {slowSearch ? SLOW_SEARCH_NOTE : "Searching…"}
                </div>
              ) : isError ? (
                <div role="status" className="px-3 py-4 text-center text-11 text-ink-muted">
                  Suggestions are temporarily unavailable. Direct routes and directory filters still
                  work.
                </div>
              ) : hits.length === 0 && navTargets.length === 0 ? (
                <div role="status" className="px-3 py-4 text-center text-11 text-ink-muted">
                  {isMistypedSs58(debounced)
                    ? MISTYPED_ADDRESS_NOTE
                    : "No results. Try pasting a wallet address, block number, or tx hash."}
                </div>
              ) : hits.length > 0 ? (
                <div
                  className={classNames(
                    "px-2 pb-1",
                    navTargets.length > 0 ? "border-t border-border pt-2" : "pt-2",
                  )}
                >
                  {grouped.map(({ kind, label, shown: items }) => {
                    const Icon = KIND_ICON[kind] ?? Activity;
                    return (
                      <div key={kind} className="mb-1 last:mb-0">
                        <p className="px-1 text-10 text-ink-muted mb-1">{label}</p>
                        {items.map((h) => {
                          const idx = flat.findIndex((f) => f.kind === "hit" && f.hit.id === h.id);
                          const isActive = idx === active;
                          return (
                            <button
                              key={h.id}
                              type="button"
                              id={`nav-omnibox-option-${idx}`}
                              role="option"
                              aria-selected={isActive}
                              onPointerEnter={() => setActive(idx)}
                              onClick={() => commit({ kind: "hit", hit: h })}
                              className={classNames(
                                "w-full flex items-center gap-3 px-3 py-2 rounded text-left transition-colors",
                                isActive ? "bg-surface" : "hover:bg-surface",
                              )}
                            >
                              <Icon className="size-3.5 shrink-0 text-ink-muted" />
                              <span className="min-w-0 flex-1">
                                <span className="block text-13 text-ink-strong truncate">
                                  {h.title ?? h.url ?? h.id}
                                </span>
                                <span className="block text-10 text-ink-muted truncate">
                                  {h.netuid != null
                                    ? `netuid ${h.netuid}`
                                    : (h.slug ?? h.url ?? "")}
                                </span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {/* "Search for …" fallback action */}
              {debounced ? (
                <div className="px-2 pb-2 border-t border-border pt-2">
                  <button
                    type="button"
                    id={`nav-omnibox-option-${flat.length - 1}`}
                    role="option"
                    aria-selected={active === flat.length - 1}
                    onPointerEnter={() => setActive(flat.length - 1)}
                    onClick={() => commit({ kind: "action" })}
                    className={classNames(
                      "w-full flex items-center gap-3 px-3 py-2 rounded text-left transition-colors",
                      active === flat.length - 1 ? "bg-surface" : "hover:bg-surface",
                    )}
                  >
                    <Search className="size-3.5 text-ink-muted shrink-0" />
                    <span className="text-13 text-ink-strong">
                      Filter /subnets by{" "}
                      <span className="font-mono text-accent-text">"{debounced}"</span>
                    </span>
                    <span className="ml-auto text-10 text-ink-muted">
                      <Kbd>↵</Kbd>
                    </span>
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
