// Published routes the UI renders nowhere — a ceiling that only falls (#10300).
//
// #10300 measured 30 of 205 GET routes unreferenced by apps/ui. Re-measured
// while working the issue: 35 of 229. The gap did not stay still and nobody
// noticed, because nothing was watching — new routes ship, the UI does not
// grow to meet them, and the number drifts up one PR at a time.
//
// So this is a RATCHET, not a pass/fail on zero. Zero is not reachable today
// and pretending otherwise would mean an allowlist, which is worse: an
// exemption list stops being read the moment it is longer than a screen, and
// it hides exactly the thing it names. A ceiling that can only fall states the
// current number in one place, fails when it grows, and asks to be lowered
// whenever anyone renders one.
//
// ## What counts as "referenced" -- NARROWED (#10517)
//
// CODE, not prose. The evidence is `.ts/.tsx/.json` under apps/ui, with
// `<ApiSourceFooter paths={[...]} />` arrays stripped before matching. At a
// ceiling of 25 this check was a ratchet against a backlog and the strength of
// each reference barely mattered; at 0 it gets read as "every published route
// is rendered", and a claim stronger than its evidence is the shape this repo
// keeps finding elsewhere.
//
// BOTH NARROWINGS WERE MEASURED FIRST, 2026-08-15, against the 215 published
// routes:
//
//   stripping ApiSourceFooter `paths` arrays   removes 0 routes
//   dropping .mdx from the evidence            removes 1 route
//
// So the footer case -- the one most likely to happen by accident, since
// adding a path to a footer is the natural thing to do when you touch a page
// -- has not happened yet, and closing it costs nothing. The prose case HAS
// happened: `/api/v1/accounts/{ss58}/identity-history` was cleared by a single
// row of a markdown table, which is why it is now named in PROSE_ONLY_ROUTES
// rather than counted as covered.
//
// WHAT IS STILL NOT PROVED: that a referencing component is ever MOUNTED. A
// reference behind a collapsed disclosure counts, and static analysis cannot
// reasonably decide otherwise. A green check is not a visible panel.
//
// A route is referenced when its path appears in apps/ui source, with each
// `{token}` matching ONE path segment however it is constructed -- a literal,
// a `${expr}`, anything without a slash. That is the UI's actual idiom
// (`/api/v1/subnets/${netuid}/profile`), so a template literal counts.
//
// TWO THINGS THIS GETS WRONG IF DONE CASUALLY, both learned the hard way:
//
//   1. Literal segments must be REGEX-ESCAPED. A route containing a `.` --
//      every feed does, `/api/v1/feeds/gaps.atom` -- otherwise matches any
//      character there, and `gaps_atom` would clear it.
//   2. The generated docs tree mentions every route by construction. Left in,
//      the sweep reports 100% coverage and measures nothing at all.
//
// ## What is deliberately NOT counted as a gap
//
// The FEEDS. `/api/v1/feeds/*.atom|.rss|.json` are consumed by feed readers,
// not rendered by our own UI, so counting them measures the wrong thing --
// their consumer is external by design. Excluded by prefix rather than by
// name, so a new feed does not silently raise the ceiling.

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "./lib.ts";

/**
 * The most UNREFERENCED routes allowed. THE CEILING ONLY FALLS.
 *
 * Unreferenced, not unrendered: this counts routes that appear nowhere in the
 * apps/ui source at all, which is a weaker claim than being rendered and is
 * the one the evidence supports. See the note beside the success line.
 *
 * NOW ZERO (#10300). Every published non-feed GET route is referenced by
 * apps/ui, so this has stopped being a ratchet with slack in it and become a
 * flat rule: a new route that nothing references fails CI. That is the gate
 * #10300 asked for -- "fails when a NEW route lands with no UI reference" --
 * and it is only enforceable because the backlog it was measuring is gone.
 *
 * WHAT IT PROVES IS A REFERENCE, NOT A RENDER (#10517). The evidence is a
 * string match over the apps/ui sources, which cannot tell a fetch from a
 * comment or see whether the component holding it is ever mounted. That was
 * fine for a ratchet against a backlog and is a weaker claim than a ceiling of
 * 0 invites; #10517 tracks narrowing it.
 *
 * Measured by RUNNING this check, never by subtracting feeds from a total by
 * hand, which is how the first value here came out one too low.
 *
 * If a route genuinely should not be rendered, this is the wrong place to say
 * so: raising the ceiling would hide every other gap behind one number. Add it
 * to a named exemption with a reason instead, so what is exempt stays legible
 * -- an undifferentiated allowance is exactly the shape that let this reach 35
 * with nothing watching.
 */
export const MAX_UNREFERENCED_ROUTES = 0;

/**
 * Routes whose only trace in `apps/ui` is DOCUMENTATION PROSE, named one at a
 * time with the reason (#10517).
 *
 * The ceiling above says "add it to a named exemption with a reason instead"
 * rather than raising the number, because an undifferentiated allowance hides
 * exactly what it names. This is that list, and it is meant to shrink.
 *
 * Each entry is a published route the UI does not consume. It is NOT an
 * assertion that it should never be consumed -- it is the gap, written down
 * where it can be read, instead of being cleared by a table row.
 */
export const PROSE_ONLY_ROUTES: readonly string[] = [
  // `/api/v1/accounts/{ss58}/identity-history` WAS HERE, and the reason it is
  // not any more is that the omission it recorded has been fixed: previous
  // revisions now render inside the account page's Identity section, from a
  // real query in `lib/metagraphed/queries.ts`. The staleness check above is
  // what caught the list going out of date -- it failed the moment the
  // reference appeared, which is exactly what it is for.
  //
  // A CAPABILITY MATRIX FOR A CLIENT, not a page. `/api/v1/networks` answers
  // "which chains are addressable and which route families does each actually
  // serve", for a caller deciding what to call. Its two mentions in apps/ui are
  // a comment in `lib/metagraphed/config.ts` and the generated api-reference
  // tree this walk already skips, so once comments stop counting it has no code
  // reference at all -- correctly. Rendering it in the UI to satisfy a checker
  // would be building a surface for the checker; the docs page IS its rendered
  // form. Listed here rather than exempted by a second mechanism, because this
  // list already means "referenced only by prose, deliberately written down".
  "/api/v1/networks",
  // #11550 publishes the API and mirrors; homepage rendering is explicitly
  // outside its scope. #11544 assigns the consumer and removal of this named
  // exception. The current UI does not consume this route; remove the entry
  // when a real consumer lands, which the stale-entry check below enforces.
  "/api/v1/chain/subnet-price-share-composition",
  // #13163 publishes dividend accrual. Remove this exception when the UI
  // consumes that observation.
  "/api/v1/subnets/{netuid}/alpha-dividends",
  // #13163 serves the stored Root basket captures; no UI consumes the
  // chain-wide list yet (the validator page reads one fund's targets). Remove
  // the entry when a real consumer lands, which the stale-entry check
  // enforces.
  "/api/v1/chain/baskets",
  // The runtime's stake fee is a calculator over a caller's own account,
  // hotkeys and subnets: no explorer page holds those arguments. Remove the
  // entry when one does, which the stale-entry check enforces.
  "/api/v1/chain/stake-fee",
  // #13165 publishes the LimitOrders order book; its table is empty until
  // the engine's order-book capture lands, so no UI consumes it yet. Remove
  // the entry when a real consumer lands, which the stale-entry check
  // enforces.
  "/api/v1/subnets/{netuid}/limit-orders",
  // #13166 publishes the v2 coldkey-swap announcement plane and key
  // successor lineage; every table behind them is empty until the engine's
  // swap and lineage captures land, so no UI consumes them yet. Remove the
  // entries when a real consumer lands, which the stale-entry check
  // enforces.
  "/api/v1/accounts/pending-coldkey-swaps",
  "/api/v1/accounts/{ss58}/coldkey-swap",
  // Several accounts' balances at one block answer a caller's own list of
  // wallets: no explorer page holds such a list. Remove the entry when one
  // does, which the stale-entry check enforces.
  "/api/v1/accounts/balances",
  // #13166 publishes the Proxy-pallet delegation state and the multisig
  // membership; both tables behind them are empty until the engine's
  // Proxy/Multisig captures land, so no UI consumes them yet. Remove the
  // entries when a real consumer lands, which the stale-entry check
  // enforces.
  "/api/v1/accounts/{ss58}/proxies",
  "/api/v1/accounts/{ss58}/multisigs",
  // ADR 0029 phase 5 publishes an account's relations over time and the
  // chain's admin actions, derived from the chain core; no UI consumes them
  // yet. Remove the entries when a real consumer lands, which the
  // stale-entry check enforces.
  "/api/v1/accounts/{ss58}/relations",
  "/api/v1/admin-actions",
  // Exposed when routePattern stopped matching a route inside a longer path:
  // each was only ever the prefix of another route the UI renders.
  "/api/v1/search",
  "/api/v1/subnets/{netuid}/burn",
  // The subnet page draws /emission-recipients instead, which names who was
  // paid inside each slot. This route stays the daily series behind it, up to
  // 90 days, for API and MCP callers. Remove the entry when a page reads it.
  "/api/v1/subnets/{netuid}/emission-split/history",
];

/** Feed routes: consumed by feed readers, not by our UI. */
const FEED_PREFIX = "/api/v1/feeds/";

/** Network-prefixed testnet variants mirror their mainnet twin's rendering. */
const NETWORK_PREFIX = "/api/v1/{network}/";

/**
 * `<ApiSourceFooter paths={[...]} />` — a plain string array, removed from the
 * evidence before matching (#10517).
 *
 * Adding a route to a footer is the natural thing to do when you touch a page,
 * and it would satisfy a string match while rendering nothing. MEASURED
 * 2026-08-15: stripping these removes ZERO routes from the referenced set, so
 * this costs nothing today and closes the hole before it is used -- which is
 * the cheap moment to do it.
 */
const FOOTER_PATHS = /paths=\{\[[\s\S]*?\]\}/g;

const escapeLiteral = (segment: string): string =>
  segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A path with `{token}` segments turned into a one-segment matcher, which
 * matches only where a path ENDS: at a quote, a backtick, a query string, a
 * fragment, whitespace or the end of the text. Unanchored, a route was cleared
 * by any longer path it is a prefix of -- measured 2026-11-28, that held up
 * `/api/v1/search` (by `/api/v1/search/semantic`),
 * `/api/v1/subnets/{netuid}/burn` (by `.../burn/history`) and
 * `/api/v1/subnets/{netuid}/emission-split` (by `.../emission-split-history`),
 * and nothing else.
 */
export function routePattern(route: string): RegExp {
  return new RegExp(
    route
      .split("/")
      .map((segment) =>
        /^\{.+\}$/.test(segment) ? "[^/`'\"\\s]+" : escapeLiteral(segment),
      )
      .join("/") + "(?=[`'\"?#\\s]|$)",
  );
}

/** Every published mainnet GET route that is not a feed. */
export function publishedRoutes(openapi: {
  paths: Record<string, Record<string, unknown>>;
}): string[] {
  return Object.entries(openapi.paths ?? {})
    .filter(([, methods]) => Boolean(methods?.get))
    .map(([route]) => route)
    .filter(
      (route) =>
        !route.startsWith(NETWORK_PREFIX) && !route.startsWith(FEED_PREFIX),
    )
    .sort();
}

/** Which of `routes` never appear in `source`. */
export function unreferencedRoutes(
  routes: readonly string[],
  source: string,
): string[] {
  return routes.filter((route) => !routePattern(route).test(source));
}

/** Compatibility routes covered by a published successor that the UI uses. */
export function replacedUiRoutes(
  routes: readonly string[],
  missing: readonly string[],
): string[] {
  // #13983 moves confirmation from the reserve estimator to the finalized
  // runtime quote. The estimator remains published for existing API callers.
  const legacy = "/api/v1/subnets/{netuid}/stake-quote";
  const replacement = "/api/v1/subnets/{netuid}/swap-quote";
  return missing.includes(legacy) &&
    routes.includes(replacement) &&
    !missing.includes(replacement)
    ? [legacy]
    : [];
}

/**
 * One file's CODE, with comments removed.
 *
 * PROSE IS NOT A CONSUMER, and dropping `.mdx` is only half of that: a route
 * path written in a `//` comment counts identically. Found by writing one --
 * the component added for `/api/v1/accounts/{ss58}/identity-history` explains
 * itself by naming the route, and that sentence alone held the gate up when the
 * query beneath it was mutated away.
 *
 * STRING-AWARE ACROSS ALL THREE QUOTE FORMS, which is the whole difficulty and
 * the one way this could be worse than no change. A naive stripper eats
 * `"https://…"` at the `//`, and this codebase composes paths in TEMPLATE
 * literals -- `` `/api/v1/accounts/${ss58}/events` `` -- so backticks matter as
 * much as quotes. Getting it wrong deletes the very references the check exists
 * to find, silently: the count climbs and every entry looks like a real gap.
 */
export function stripCodeComments(source: string): string {
  let out = "";
  let quote: string | null = null;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (inLine) {
      if (ch === "\n") {
        inLine = false;
        out += ch;
      }
      continue;
    }
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      out += ch;
      // A backslash escapes whatever follows, so a path ending `\"` does not
      // close the string.
      if (ch === "\\") {
        out += next ?? "";
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLine = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlock = true;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function uiSource(): string {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) {
        // The generated reference tree names every route by construction.
        if (!full.includes("api-reference")) walk(full);
      } else if (/\.(ts|tsx|json)$/.test(name)) files.push(full);
    }
  };
  for (const root of ["apps/ui/src", "apps/ui/content"]) {
    try {
      walk(path.join(repoRoot, root));
    } catch {
      // A checkout without apps/ui is not this check's problem to report.
    }
  }
  return files
    .map((file) => stripCodeComments(readFileSync(file, "utf8")))
    .join("\n")
    .replace(FOOTER_PATHS, "");
}

// The check runs only when this file is EXECUTED, never when it is imported.
// Its matchers are unit-tested, and a module that calls process.exit(1) at
// import time would take the whole test run down with it the moment the
// ceiling was actually breached -- turning one legible failure into a
// confusing one, in exactly the situation where legibility matters most.
const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) main();

function main(): void {
  const openapi = JSON.parse(
    readFileSync(path.join(repoRoot, "public/metagraph/openapi.json"), "utf8"),
  ) as { paths: Record<string, Record<string, unknown>> };

  const routes = publishedRoutes(openapi);
  // The exemption is applied AFTER matching, never by removing the routes from
  // the set first: an entry that has since been rendered must show up as a
  // list to shorten rather than sit there being silently true.
  const missing = unreferencedRoutes(routes, uiSource());
  const replaced = replacedUiRoutes(routes, missing);
  const unreferenced = missing.filter(
    (route) => !PROSE_ONLY_ROUTES.includes(route) && !replaced.includes(route),
  );
  const stale = PROSE_ONLY_ROUTES.filter((route) => !missing.includes(route));
  if (stale.length > 0) {
    console.error(
      `PROSE_ONLY_ROUTES lists ${stale.length} route(s) that apps/ui now references. ` +
        `Delete them from the list in scripts/validate-ui-route-coverage.ts -- an ` +
        `exemption nobody removes is the allowlist this check exists to avoid.\n` +
        stale.map((route) => `  - ${route}`).join("\n"),
    );
    process.exit(1);
  }

  if (unreferenced.length > MAX_UNREFERENCED_ROUTES) {
    console.error(
      `UI route references regressed: ${unreferenced.length} published route(s) appear ` +
        `nowhere in apps/ui, ceiling is ${MAX_UNREFERENCED_ROUTES}.\n` +
        `New routes must either be referenced or the gap grows silently, which is how ` +
        `#10300 went from 30 to 35 with nothing watching.\n` +
        unreferenced.map((route) => `  - ${route}`).join("\n"),
    );
    process.exit(1);
  }

  if (unreferenced.length < MAX_UNREFERENCED_ROUTES) {
    console.error(
      `UI route references improved: ${unreferenced.length} unreferenced, ceiling is ` +
        `${MAX_UNREFERENCED_ROUTES}. Lower MAX_UNREFERENCED_ROUTES in ` +
        `scripts/validate-ui-route-coverage.ts to ${unreferenced.length} so the ` +
        `gain is locked in -- a ceiling nobody lowers stops being a ratchet.`,
    );
    process.exit(1);
  }

  // "REFERENCED BY", not "rendered" (#10517). The failure messages above say
  // the same thing, which is where it matters most: that is the text somebody
  // reads while deciding what their PR has to do.
  //
  // This check matches a route path against the apps/ui source blob, so any
  // occurrence counts -- a comment, an `.mdx` line, or an ApiSourceFooter
  // `paths` entry, which is a plain string array and the case most likely to
  // occur by accident. It cannot see whether anything fetches the route or
  // whether the component holding it is ever mounted.
  //
  // THAT GAP IS NOT HYPOTHETICAL, measured 2026-08-15: excluding `.mdx` from
  // the blob turns up exactly one route, and it is genuinely unrendered --
  // `/api/v1/accounts/{ss58}/identity-history`, whose only occurrence anywhere
  // in apps/ui is a row in `content/docs/accounts.mdx`. No fetch, no
  // component. The check is green at a ceiling of 0 on documentation prose.
  //
  // NARROWING TO A FETCH LAYER DOES NOT WORK HERE, also measured: restricting
  // the blob to `lib/` and `hooks/` adds two false positives, and both are real
  // renders whose fetch lives in a component -- evidence-panel.tsx builds
  // `/api/v1/subnets/${netuid}/evidence` inline, and alert-trigger-lookup.tsx
  // exists specifically to render `/api/v1/alerts/triggers/{id}`.
  //
  // At a ceiling of 25 that slack did not matter: the check was a ratchet
  // against a backlog. At 0 it gets read as a guarantee, so the wording says
  // what was actually measured. #10517 tracks narrowing the evidence.
  const exempt =
    PROSE_ONLY_ROUTES.length > 0
      ? ` ${PROSE_ONLY_ROUTES.length} route(s) are referenced ONLY by documentation prose and ` +
        `are exempt by name: ${PROSE_ONLY_ROUTES.join(", ")}.`
      : "";
  const compatibility =
    replaced.length > 0
      ? ` The UI uses a published successor for: ${replaced.join(", ")}.`
      : "";
  console.log(
    MAX_UNREFERENCED_ROUTES === 0
      ? `UI route coverage: all ${routes.length - PROSE_ONLY_ROUTES.length - replaced.length} published route(s) are ` +
          `referenced by apps/ui CODE (feeds excluded, their consumer is external).${exempt}${compatibility}`
      : `UI route coverage: ${routes.length - unreferenced.length - PROSE_ONLY_ROUTES.length - replaced.length}/${routes.length} published route(s) referenced by code, ` +
          `${unreferenced.length} missing (at the ceiling; feeds excluded).${exempt}${compatibility}`,
  );
}
