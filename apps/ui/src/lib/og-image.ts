// Edge-rendered 1200×630 social cards. Match the explorer's dark theme, using
// a compact masthead, page/entity identity and a quiet metadata rail.
// workers-og remains lazy so its WASM never enters the client/SSR route graph.
import { OG_CARD_VERSION, OG_LIMITS } from "./metagraphed/og-card-limits.ts";
import { OG_WORDMARK_SVG } from "./metagraphed/og-wordmark.ts";
import { clampOgText } from "./metagraphed/og-display-text.ts";
import {
  cardFontFamily,
  cjkFontPlan,
  createCjkFontLoader,
  normalizeCardDisplayText,
} from "../../../../src/og-cjk-fonts.ts";
import {
  resolveOgLogo,
  verifyOgLogo,
  type OgLogoResolution,
} from "../../../../src/og-logo-manifest.ts";
import { isOgLogoSourcePath } from "../../../../src/og-logo-path.ts";

type WorkersOg = typeof import("workers-og");

const OG_PATH = "/og";
const SUBTITLE = "The Bittensor subnet integration registry";

// Satori cannot resolve CSS variables. These renderer tokens mirror the
// canonical .dark values in ui-kit/styles.css; a parity test guards drift.
export const OG_THEME = {
  canvas: "#161616",
  layer: "#1f1f1f",
  raised: "#2a2a2a",
  ink: "#f2f2f2",
  muted: "#a3a3a3",
  rule: "rgba(255, 255, 255, 0.11)",
  brand: "#30ffc0",
  accent: "#3ddc97",
  agent: "#b49cff",
  good: "#3fc66e",
  warn: "#e9b84a",
  bad: "#ff6b6f",
  unknown: "#7d7d7d",
} as const;
const HEALTH_COLORS: Record<string, string> = {
  ok: OG_THEME.good,
  warn: OG_THEME.warn,
  down: OG_THEME.bad,
  unknown: OG_THEME.unknown,
};

/**
 * Whether a crawler-supplied `status` is one of the four states.
 *
 * `Object.hasOwn`, deliberately, not `key in HEALTH_COLORS`: `in` walks the
 * prototype chain, so `?status=constructor` (or `toString`, or `valueOf`)
 * would pass the check and then interpolate a stringified function into the
 * card's inline CSS. Own-property only.
 */
function isHealthState(value: string): boolean {
  return Object.hasOwn(HEALTH_COLORS, value);
}

const DEFAULT_TITLE = "Metagraphed";
const CACHE_CONTROL = "public, max-age=86400, stale-while-revalidate=604800";
const RETRY_CACHE_CONTROL = "public, max-age=60";

/**
 * The brand "M" mark (the same brand-kit geometry src/og-image.ts uses),
 * emitted as an <img> data URI rather than inline <svg> for reliable satori
 * rasterization.
 *
 * One path supplies both the mint masthead mark and fixture logo fills.
 * Coordinates are rounded to 2dp; at a 0–750 user space scaled to 512px the
 * rounding remains well under a tenth of a pixel.
 */
const MARK_PATH =
  "M 315.5,1.2 C 313.4,1.7 281.7,32.8 206.5,107.9 C 146.5,167.9 99.3,214.4 97.7,215 C 95.9,215.6 79.4,216 52.3,216 C 11.4,216 9.6,216.1 6.5,218 C -0.4,222.3 0,215.8 0,328.7 C 0,428.5 0,430.6 2,433.8 C 6,440.3 12.9,442.5 19.5,439.4 C 21.3,438.6 70.9,389.4 130.6,329.3 C 223.9,235.5 239.2,220.4 243.8,218.4 C 249,216 249.5,216 281.8,216 C 312.4,216 314.7,216.1 317.7,218 C 319.4,219 321.5,220.9 322.2,222.2 C 323.2,224 323.6,245.1 324,328 L 324.5,431.5 L 326.8,434.8 C 331,440.6 338.1,442.6 343.8,439.6 C 345.3,438.8 395.8,388.8 456,328.5 C 516.2,268.2 566.7,218.2 568.2,217.4 C 570.4,216.3 577.3,216 605.2,216 C 637.4,216 639.7,216.1 642.7,218 C 644.4,219 646.5,220.9 647.2,222.2 C 648.2,224 648.6,245.7 649,331.7 C 649.5,438.1 649.5,438.9 651.6,441.7 C 654.8,446.1 659.7,448.2 665,447.5 C 669.4,447 670.6,445.9 707.3,409.2 C 728.1,388.5 745.8,370.3 746.6,368.8 C 747.8,366.5 748,354.9 748,295.8 C 748,228 747.9,225.4 746,222.3 C 742.5,216.5 742.6,216.5 703.3,216 C 668.7,215.5 667,215.4 664.3,213.4 C 662.8,212.3 660.7,209.8 659.8,207.9 C 658.1,204.7 658,197.9 658,107.8 C 658,-0.7 658.4,5.8 650.8,1.9 C 646.6,-0.2 643.4,-0.5 639.3,1.1 C 637.7,1.7 590.2,48.6 529.9,109.1 L 423.3,216.1 L 382.7,215.8 C 343.5,215.5 342.1,215.4 339.3,213.4 C 337.8,212.3 335.7,209.8 334.8,207.9 C 333.1,204.7 333,197.9 333,107.7 C 333,4.1 333.2,8.2 328.1,3.6 C 325.6,1.3 319.5,0.1 315.5,1.2";

/** `data:` URI for the mark at an arbitrary fill. */
export function markDataUri(fill: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" fill="none">` +
    `<path transform="translate(81.920,151.738) scale(0.46545)" d="${MARK_PATH}" fill="${fill}"/></svg>`;
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}

const WORDMARK_DATA_URI = `data:image/svg+xml;base64,${btoa(OG_WORDMARK_SVG)}`;

/** Full owned geometry, with both color clips in the same untransformed space. */
export function coverMarkDataUri(agent = false): string {
  const path = `<path d="${MARK_PATH}" fill="${OG_THEME.brand}"/>`;
  const content = agent
    ? `<defs><clipPath id="left"><rect x="-2" y="-2" width="376" height="452"/></clipPath><clipPath id="right"><rect x="374" y="-2" width="376" height="452"/></clipPath></defs><g clip-path="url(#left)">${path}</g><g clip-path="url(#right)">${path.replace(OG_THEME.brand, OG_THEME.agent)}</g>`
    : path;
  return `data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="752" height="452" viewBox="-2 -2 752 452">${content}</svg>`)}`;
}

/** Generated by scripts/render-og-preview.ts from the same card renderer. */
export const OG_FALLBACK_PATH = "/og-fallback.png";

type EdgeCache = {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
};

const cacheStorage = (globalThis as { caches?: { default?: EdgeCache } }).caches?.default ?? null;

/**
 * Make a value safe to interpolate into the HTML string satori parses.
 *
 * This DELETES the two structural characters rather than escaping them, and
 * that is deliberate: workers-og's parser does NOT decode HTML entities in
 * text nodes. Verified against the deployed Worker, not assumed --
 * `/og?title=Agents %26 MCP` rendered the literal characters `& a m p ;`,
 * eight tofu boxes wide, because the subset had no glyph for most of them.
 * So the previous `&` -> `&amp;` escaping was not protecting the card; it was
 * the thing corrupting it, on every title with an ampersand in it.
 *
 * Only `<` and `>` can change how the markup parses, so only they have to go.
 * Removing them is strictly safer than escaping: the character cannot appear
 * in the output at all, so no tag can be formed no matter how the parser
 * behaves. Everything else -- `&`, quotes, apostrophes -- is ordinary text and
 * is passed through untouched, which is what makes it render correctly.
 *
 * This is safe only because no caller-supplied value reaches an ATTRIBUTE:
 * the one attribute carrying dynamic data is the icon's `src`, and that is a
 * data URI this module builds itself (see resolveIcon). Keep it that way.
 */
export function sanitizeText(value: string): string {
  return normalizeCardDisplayText(value).replace(/[<>]/g, "");
}

export function normalizeTitle(value: string | null): string {
  return clampOgText((value || "").trim() || DEFAULT_TITLE, OG_LIMITS.title);
}

/**
 * The card's second line. Entity pages pass their own (#8257) -- "SN64 ·
 * 0.083τ · healthy" says far more in a link unfurl than the same generic
 * tagline on every page did. Falls back to the tagline when absent, and is
 * bounded like the title so a long one can't overflow the card.
 */
export function normalizeSubtitle(value: string | null): string {
  return clampOgText((value || "").trim() || SUBTITLE, OG_LIMITS.subtitle);
}

/**
 * Generic bounded-text normalizer for the #8489 entity params.
 *
 * Returns null (not "") for an absent/blank value so every call site can use a
 * plain truthiness check, and the card's own fallback path is a single
 * `?:` rather than scattered emptiness checks.
 */
export function normalizeParam(value: string | null, max: number): string | null {
  return clampOgText(value, max) || null;
}

/** One "LABEL / value" cell in the card's stat rail. */
export interface OgStat {
  label: string;
  value: string;
}

/**
 * Read the entity params off the query string.
 *
 * Every value is bounded here and escaped at render, so a crawler-supplied
 * query can neither overflow the card nor inject markup into the string satori
 * parses -- the same treatment title/subtitle already had, extended to the new
 * fields rather than trusting them because they're "ours".
 *
 * Stats are read as up to THREE `stat`/`statv` pairs. Three is the cap because
 * the rail is a single row and a fourth cell either wraps or shrinks the type
 * below legibility at unfurl size -- measured on a real render, at the 1200px
 * card width, against the "metagraph.sh" lockup that shares the band. Three
 * also matches what the product itself considers headline-worthy: the subnet
 * masthead's KPI band (#8247) leads with price, emission share and total
 * stake, and those are exactly the three a shared subnet link should carry.
 *
 * `entity` and `status` are the two non-text params:
 *   - `entity=1` marks a card for a NAMED THING (a subnet, a validator, an
 *     account) as opposed to one of our own routes. It decides the avatar
 *     slot's fallback -- see renderCardMarkup -- and is a flag rather than an
 *     inference because "has an eyebrow" stopped being a usable proxy once
 *     every route got one.
 *   - `status` is a health state from the same four-value vocabulary as the
 *     site's health pill, rendered as a coloured dot. Anything else is
 *     dropped rather than guessed at.
 */
export function readCardParams(params: URLSearchParams): {
  eyebrow: string | null;
  stats: OgStat[];
  logoHost: string | null;
  logoPath: string | null;
  entity: boolean;
  status: string | null;
  accent: "agent" | null;
  identifier: string | null;
} {
  const eyebrow = normalizeParam(params.get("eyebrow"), OG_LIMITS.eyebrow);
  const logoHost = normalizeLogoHost(params.get("logo"));
  const logoPath = normalizeLogoPath(params.get("logop"));
  const entity = params.get("entity") === "1";
  const rawStatus = (params.get("status") || "").trim().toLowerCase();
  const status = isHealthState(rawStatus) ? rawStatus : null;
  const accent = params.get("accent") === "agent" ? "agent" : null;
  const identifier = normalizeParam(params.get("identifier"), OG_LIMITS.identifier);
  const stats: OgStat[] = [];
  for (const [labelKey, valueKey] of [
    ["stat1", "stat1v"],
    ["stat2", "stat2v"],
    ["stat3", "stat3v"],
  ] as const) {
    const label = normalizeParam(params.get(labelKey), OG_LIMITS.statLabel);
    const value = normalizeParam(params.get(valueKey), OG_LIMITS.statValue);
    // Both halves required: a value with no label is unreadable, and a label
    // with no value is an empty promise.
    if (label && value) stats.push({ label, value });
  }
  return { eyebrow, stats, logoHost, logoPath, entity, status, accent, identifier };
}

/**
 * The icon-proxy URL for a host.
 *
 * Kept next to normalizeLogoHost (which is what makes the host safe to put
 * here) and separate from the markup, because the markup must not know about
 * the network: handleOgImage resolves this to an inline data URI BEFORE
 * rendering so a 404 can fall back to a monogram. satori has no `onerror`, so
 * an unresolvable <img> paints an empty tile forever -- which is exactly what
 * a validator like tao.bot got, since no favicon aggregator has it.
 */
export function iconProxyUrl(host: string): string {
  return `https://api.metagraph.sh/api/v1/icon?host=${encodeURIComponent(host)}&size=128&theme=light`;
}

/**
 * Validate the `logo` param as a bare public DNS name.
 *
 * This is the security-critical one. /og is unauthenticated and crawler-
 * reachable, so accepting a URL here would let anyone make this Worker issue
 * an outbound request to a host of their choosing. Instead the param is a
 * HOSTNAME, and the card renders it through the existing SSRF-safe icon proxy
 * (src/icon-proxy.ts), which only ever fetches fixed favicon-aggregator
 * origins and passes the host as a query value — never as the request target.
 *
 * Rejects anything that isn't a plain dotted DNS label: schemes, slashes,
 * userinfo, ports, IP literals, and the localhost/.local/.internal family,
 * mirroring the proxy's own validation rather than trusting it blindly.
 */
/**
 * The registry's own logo assets, the only paths `logop` may name.
 *
 * Original paths use the same discovery policy as the builder. Sharing paths
 * must carry both exact hashes; traversal and generated display paths decline.
 */
const SHARING_LOGO_PATH = /^\/logos\/sharing\/v1\/[0-9a-f]{64}-[0-9a-f]{64}\.png$/;

/**
 * Validate the `logop` param as one of OUR OWN cached logo assets.
 *
 * Why this exists alongside `logo` (a hostname resolved through the icon
 * proxy): the registry stores a subnet's logo as a first-party cached copy,
 * `https://metagraph.sh/logos/cache/<sha256>.png`. Reducing that to a HOST the
 * way every other candidate is reduced yields `metagraph.sh` and then asks a
 * favicon aggregator for OUR site's icon -- throwing away a working, curated
 * image. All 60 subnets that have a logo hit that path, so all 60 cards showed
 * a two-letter monogram.
 *
 * A path is safe here where a URL would not be because the ORIGIN is not the
 * caller's to choose: the asset is read through the Worker's own ASSETS
 * binding, never fetched. That also sidesteps the trap that makes the obvious
 * implementation fail -- this Worker serves metagraph.sh, and a Worker cannot
 * fetch its own custom domain (Cloudflare answers 522).
 */
export function normalizeLogoPath(value: string | null): string | null {
  const raw = (value || "").trim();
  if (!raw.startsWith("/logos/")) return null;
  if (isOgLogoSourcePath(raw.slice(7)) || SHARING_LOGO_PATH.test(raw)) return raw;
  return null;
}

export function normalizeLogoHost(value: string | null): string | null {
  const raw = (value || "").trim().toLowerCase();
  if (!raw || raw.length > OG_LIMITS.logoHost) return null;
  // Plain DNS name only: labels of alphanumerics/hyphens, at least one dot,
  // and a non-numeric TLD (which also rules out bare IPv4 literals).
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(raw)) return null;
  if (/(^|\.)(localhost|local|internal|test|invalid|example)$/.test(raw)) return null;
  return raw;
}

/** Preferred editorial size; the bounded layout may reduce it further. */
export function titleFontSize(length: number): number {
  if (length <= 24) return 96;
  if (length <= 48) return 68;
  return length > 90 ? 42 : 54;
}

function textUnits(value: string): number {
  return Array.from(value).reduce((sum, glyph) => sum + (glyph.codePointAt(0)! > 255 ? 2 : 1), 0);
}

/** Explicit lines keep long names and identifiers inside the same title area. */
export function wrapCardTitle(value: string, capacity: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of value.split(/\s+/).filter(Boolean)) {
    if (line && textUnits(line + " " + word) <= capacity) {
      line += " " + word;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    for (const glyph of Array.from(word)) {
      if (line && textUnits(line + glyph) > capacity) {
        lines.push(line);
        line = "";
      }
      line += glyph;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

function visibleLines(lines: string[], count: number): string[] {
  if (lines.length <= count) return lines;
  const shown = lines.slice(0, count);
  shown[count - 1] =
    Array.from(shown[count - 1]!)
      .slice(0, -1)
      .join("")
      .trimEnd() + "…";
  return shown;
}

export function cardTitleLayout(title: string, entity: boolean, facts: boolean, subtitle = "") {
  const graphic = entity || title.length <= 24;
  const width = graphic ? (entity ? 852 : 745) : 1072;
  const measureWidth = !entity && title.length <= 24 ? 660 : width;
  const subtitleSize = subtitle.length > 70 ? 26 : 29;
  const subtitleLines = visibleLines(
    wrapCardTitle(subtitle, Math.floor(Math.min(width, 800) / (subtitleSize * 0.98))),
    2,
  );
  const subtitleHeight = subtitleLines.length * subtitleSize * 1.4;
  const availableHeight = (facts ? 260 : 368) - subtitleHeight - 28;
  let fontSize = Math.min(titleFontSize(title.length), entity ? 84 : 96);
  let lines = wrapCardTitle(title, Math.floor(measureWidth / (fontSize * 0.64)));
  // A qualified call/event name is one readable label. Prefer slightly smaller
  // type to splitting it mid-word when it can fit above the legibility floor.
  const longestWord = Math.max(...title.split(/\s+/).map(textUnits));
  const wordFitsAtFloor = longestWord * 42 * 0.64 <= measureWidth;
  while (
    (lines.length > 3 ||
      lines.length * fontSize * 1.13 > availableHeight ||
      (wordFitsAtFloor && longestWord * fontSize * 0.64 > measureWidth)) &&
    fontSize > 42
  ) {
    fontSize -= 2;
    lines = wrapCardTitle(title, Math.floor(measureWidth / (fontSize * 0.64)));
  }
  // OG is a small preview, not the full record. Keep legible type and disclose
  // visual truncation; the full bounded title remains in metadata and image alt.
  lines = visibleLines(
    lines,
    Math.max(1, Math.min(3, Math.floor(availableHeight / (fontSize * 1.13)))),
  );
  return { width, fontSize, lines, graphic, subtitleSize, subtitleHeight, subtitleLines };
}

/**
 * Two-character monogram for an entity with no resolvable logo.
 *
 * Same word-selection rule as ui-kit's `monogramFor` (BrandIcon): two or
 * more words -> first letter of each; otherwise the first two characters;
 * uppercased. Copied rather than imported because this module is Worker-side
 * and must not pull the React component graph in.
 *
 * The point is that the site's BrandIcon ALWAYS renders something -- an image
 * when it has one, a monogram chip otherwise -- so a validator like "tao.bot"
 * shows "TA" rather than a blank space. The card previously rendered nothing
 * at all without a logo, which is why entity cards looked unfinished next to
 * the same entity on the site.
 */
export function monogramFor(title: string): string {
  const source = normalizeCardDisplayText(title).trim();
  if (!source) return "··";
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2)
    return (Array.from(parts[0]!)[0]! + Array.from(parts[1]!)[0]!).toUpperCase();
  return Array.from(source).slice(0, 2).join("").toUpperCase();
}

/** Continuous editorial cover. All coordinates stay inside the 1200×630 canvas. */
export function renderCardMarkup(opts: {
  title: string;
  subtitle: string;
  eyebrow: string | null;
  stats: OgStat[];
  /** Already resolved data URI; fetching remains in the guarded request handler. */
  icon?: string | null;
  entity?: boolean;
  status?: string | null;
  accent?: "agent" | null;
  identifier?: string | null;
}): string {
  const title = sanitizeText(opts.title);
  const subtitle = sanitizeText(opts.subtitle);
  const entity = Boolean(opts.entity || opts.icon);
  const stats = opts.stats.slice(0, 3);
  const layout = cardTitleLayout(title, entity, stats.length > 0, subtitle);
  const { subtitleSize } = layout;
  const bodyHeight = layout.lines.length * layout.fontSize * 1.13 + 28 + layout.subtitleHeight;
  const titleTop = Math.max(
    entity ? 166 : 160,
    Math.round((stats.length ? 570 : 690) / 2 - bodyHeight / 2),
  );
  const context = sanitizeText(opts.identifier || (entity ? opts.eyebrow || "" : ""));
  const monogram = sanitizeText(monogramFor(title));
  const plan = cjkFontPlan(
    [
      ...layout.lines,
      ...layout.subtitleLines,
      context,
      ...(entity && !opts.icon ? [monogram] : []),
      ...stats.flatMap(({ label, value }) => [sanitizeText(label), sanitizeText(value)]),
    ].join(""),
  );
  const textFont = cardFontFamily("'Geist','Inter'", plan);
  const monoFont = cardFontFamily("'Geist Mono','Inter'", plan);
  const monoOnlyFont = cardFontFamily("'Geist Mono'", plan);
  const identity = entity
    ? `<div style="display:flex;position:absolute;left:972px;top:210px;align-items:center;justify-content:center;width:148px;height:148px;background:${opts.icon ? "#ffffff" : OG_THEME.raised};border:1px solid ${OG_THEME.rule};border-radius:4px;">${opts.icon ? `<img src="${opts.icon}" style="width:112px;height:112px;object-fit:contain;"/>` : `<div style="display:flex;font-family:${monoOnlyFont};font-size:50px;font-weight:500;color:${OG_THEME.accent};">${monogram}</div>`}</div>`
    : layout.graphic
      ? `<img src="${coverMarkDataUri(opts.accent === "agent")}" style="position:absolute;left:864px;top:248px;width:270px;height:162px;"/>`
      : "";
  const facts = stats.length
    ? `<div style="display:flex;position:absolute;left:64px;right:64px;top:450px;padding-top:25px;border-top:1px solid ${OG_THEME.rule};">${stats
        .map((stat, index) => {
          const valueSize = stat.value.length > 18 ? 22 : stat.value.length > 11 ? 28 : 36;
          return `<div style="display:flex;flex-direction:column;width:${Math.floor(1072 / stats.length)}px;padding-right:24px;${index ? "padding-left:24px;" : ""}"><div style="display:flex;font-size:20px;line-height:1.2;color:${OG_THEME.muted};word-break:break-word;">${sanitizeText(stat.label)}</div><div style="display:flex;font-family:${monoFont};font-size:${valueSize}px;font-weight:500;color:${OG_THEME.accent};line-height:1.2;margin-top:10px;word-break:break-all;">${sanitizeText(stat.value)}</div></div>`;
        })
        .join("")}</div>`
    : "";
  // workers-og treats inter-tag whitespace as flex children; native previews do not.
  return `<div style="display:flex;position:relative;width:1200px;height:630px;background:${OG_THEME.canvas};color:${OG_THEME.ink};font-family:${textFont};overflow:hidden;">
    <img src="${WORDMARK_DATA_URI}" style="position:absolute;left:64px;top:52px;width:244px;height:34px;"/>
    ${context ? `<div style="display:flex;position:absolute;left:64px;top:118px;max-width:852px;font-size:18px;line-height:1.2;color:${OG_THEME.muted};word-break:break-word;">${context}</div>` : ""}
    <div style="display:flex;position:absolute;left:64px;top:${titleTop}px;width:${layout.width}px;flex-direction:column;">
      ${layout.lines.map((line) => `<div style="display:flex;font-family:${monoFont};font-size:${layout.fontSize}px;font-weight:500;line-height:1.13;letter-spacing:${title.length <= 24 ? -4 : -2}px;color:${OG_THEME.ink};">${line}</div>`).join("")}
      <div style="display:flex;flex-direction:column;max-width:${Math.min(layout.width, 800)}px;margin-top:28px;">${layout.subtitleLines.map((line) => `<div style="display:flex;font-size:${subtitleSize}px;line-height:1.4;color:${OG_THEME.muted};">${line}</div>`).join("")}</div>
    </div>
    ${identity}
    ${facts}
    <div style="display:flex;position:absolute;${stats.length ? "right:64px;top:58px;" : "left:64px;bottom:46px;"}font-family:${monoOnlyFont};font-size:21px;color:${OG_THEME.muted};">metagraph.sh</div>
  </div>`.replace(/>\s+</g, "><");
}

/**
 * The exact set of characters the card will paint, derived FROM the rendered
 * markup rather than re-listed by hand.
 *
 * Fonts are subset to `text=` for size, so any character that isn't in this
 * string rasterizes as a tofu box. Maintaining a parallel list of "everything
 * we render" is a bug generator: it silently drifts every time the markup
 * transforms a value. It already bit twice — stat labels are rendered
 * `.toUpperCase()`, and so is the eyebrow pill, but only the former was
 * mirrored into the hand-written list, so an eyebrow like "Validator" painted
 * "V" followed by eight tofu boxes wherever the title happened not to supply
 * the capitals.
 *
 * Deriving from the markup makes that impossible: whatever the template
 * renders is by construction what gets subset.
 *
 * Stripping tags is the whole job -- their attributes go with them, since they
 * live inside `<...>`, which is what keeps the inlined icon's base64 and every
 * style declaration out of the font request. There is deliberately no entity
 * decoding step: `sanitizeText` no longer emits entities (workers-og does not
 * decode them, so emitting them was the bug), and a decode here would have
 * quietly hidden that by subsetting the glyph the card was never going to
 * paint.
 */
export function glyphsForMarkup(markup: string): string {
  const text = markup.replace(/<[^>]*>/g, "");
  // Deduped: subsetting is per code point, so repeats never bought anything.
  // Spread, not split(""): a split would cut astral characters in half and
  // subset two broken halves of an emoji.
  return [...new Set([...text])].join("");
}

/** U+0020..U+007E, built rather than typed so no escaping can go wrong. */
const ASCII_PRINTABLE = Array.from({ length: 0x7e - 0x20 + 1 }, (_, index) =>
  String.fromCharCode(0x20 + index),
).join("");

/**
 * The non-ASCII characters this card is *designed* to paint.
 *
 * `…` is emitted by all three normalizers when they truncate; `·` and `—`
 * separate the clauses of an entity subtitle; `τ` is in every TAO value. The
 * rest are the typographic characters ordinary prose drags in (smart quotes
 * from a subnet description, a `×`, a `°`). All are one glyph each.
 */
const TYPOGRAPHIC_GLYPHS = "·×–—‘’“”•…→τ€°";

/**
 * The repertoire EVERY card is subset to, whatever it happens to say.
 *
 * Requesting a fixed set rather than exactly this card's characters is what
 * makes the font request cacheable: the URL is then identical for almost every
 * card, so `caches.default` (and the per-isolate memo below) actually hit,
 * instead of missing on every render because the query carried that card's
 * prose. Each fixed subset is paid once per isolate, while unusual glyphs
 * extend the requested repertoire without changing ordinary card requests.
 *
 * It also makes coverage DETERMINISTIC. A per-card subset means the answer to
 * "is this glyph in the font" depends on what the card says, which is exactly
 * the coupling that produced tofu; with a fixed base, anything in this string
 * is always present and only genuinely exotic input takes the slow path.
 */
export const CARD_GLYPHS = ASCII_PRINTABLE + TYPOGRAPHIC_GLYPHS;

/**
 * The `text=` subset request for a card: the fixed repertoire, plus whatever
 * this card paints that isn't already in it.
 *
 * Extras are sorted so two cards needing the same exotic characters produce the
 * same URL and share a cache entry, and control characters are dropped — the
 * markup is full of newlines between tags, and they are not glyphs.
 */
export function fontSubsetText(markup: string): string {
  const base = new Set(CARD_GLYPHS);
  const extra = [...glyphsForMarkup(markup)]
    .filter((char) => {
      if (base.has(char)) return false;
      const code = char.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f);
    })
    .sort()
    .join("");
  return CARD_GLYPHS + extra;
}

/**
 * The Google Fonts CSS URL for one subset face.
 *
 * `text` is percent-encoded, and THAT is the whole point of this function
 * existing (#11204). workers-og's own `loadGoogleFont` encodes `family` and
 * interpolates `text` raw:
 *
 *     `https://fonts.googleapis.com/css2?${keys.map(k =>`${k}=${n[k]}`).join("&")}`
 *
 * So one `%` anywhere in the card's copy — an emission share of `0.61%` is
 * enough — leaves a bare `%` in the query value, Google stops decoding the
 * whole parameter, and the `%E2%80%94` / `%E2%80%A6` / `%CF%84` escapes the URL
 * serializer produced for `—`, `…` and `τ` are subset as the LITERAL hex
 * letters instead. Measured against the live endpoint: the same request with
 * the `%` encoded returns all three glyphs, without it returns none of them.
 * That is why every subnet card painted three `.notdef` boxes while a card with
 * no stats rendered the identical subtitle correctly.
 *
 * Encoding the text before handing it to workers-og would fix today's symptom
 * and arm a worse one: a future version that encodes correctly would then
 * double-encode ours, silently, with no test able to see it. Owning the two
 * fetches is ~20 lines and removes the guess entirely.
 */
export function googleFontUrl(family: string, weight: number, text: string): string {
  return (
    "https://fonts.googleapis.com/css2" +
    `?family=${encodeURIComponent(family)}:wght@${weight}` +
    `&text=${encodeURIComponent(text)}`
  );
}

/**
 * An ancient Safari UA, deliberately.
 *
 * Google Fonts serves woff2 to anything modern, and satori cannot parse woff2 —
 * it needs ttf/otf. This UA is what makes the css2 endpoint answer with a
 * `format('truetype')` face. Inherited from workers-og, and load-bearing:
 * change it and every card silently becomes the 1px fallback PNG.
 */
const FONT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; U; Intel Mac OS X 10_6_8; de-at) " +
  "AppleWebKit/533.21.1 (KHTML, like Gecko) Version/5.0.5 Safari/533.21.1";

/** Subset faces are immutable for a given (family, weight, text) — hold them. */
const FONT_CACHE_CONTROL = "public, max-age=2592000";

/**
 * Per-isolate memo of in-flight and resolved faces.
 *
 * Keyed on the CSS URL, which is a total function of (family, weight, text) —
 * so with the fixed repertoire above this is one entry per face for the life of
 * the isolate, and concurrent renders share a single fetch rather than racing.
 */
const fontMemo = new Map<string, Promise<ArrayBuffer>>();

async function fetchFontBinary(
  family: string,
  weight: number,
  text: string,
  fetchImpl: typeof fetch,
): Promise<ArrayBuffer> {
  // Workers supports manual redirects; the status checks below reject every 3xx.
  const signal = AbortSignal.timeout(5000);
  const cssResponse = await fetchImpl(googleFontUrl(family, weight, text), {
    headers: { "user-agent": FONT_USER_AGENT },
    signal,
    redirect: "manual",
  });
  if (!cssResponse.ok) {
    throw new Error(`Google Fonts CSS ${cssResponse.status} for ${family} ${weight}`);
  }
  // A gstatic font URL never contains ")", so this is bounded rather than the
  // greedy `(.+)` workers-og used.
  const source = (await cssResponse.text()).match(
    /src:\s*url\(([^)]+)\)\s*format\('(?:opentype|truetype)'\)/,
  )?.[1];
  if (!source) throw new Error(`No TrueType face in Google Fonts CSS for ${family} ${weight}`);
  const parsed = new URL(source);
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "fonts.gstatic.com" ||
    parsed.username ||
    parsed.password ||
    parsed.port
  )
    throw new Error("Invalid OG font source");
  const fontResponse = await fetchImpl(source, { signal, redirect: "manual" });
  if (!fontResponse.ok) {
    throw new Error(`Google Fonts binary ${fontResponse.status} for ${family} ${weight}`);
  }
  return await fontResponse.arrayBuffer();
}

/**
 * One subset face, through the isolate memo and the edge cache.
 *
 * workers-og cached the CSS response but never the font binary, and keyed that
 * cache on a URL carrying the card's prose — so in practice it re-fetched both
 * on every uncached card. Caching the binary subsumes the CSS lookup, so a warm
 * isolate renders a card with zero external requests.
 *
 * Both cache layers are best-effort: a cache that is unavailable or refuses the
 * key must degrade to a plain fetch, never fail the card.
 */
export async function loadCardFont(
  family: string,
  weight: number,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ArrayBuffer> {
  const cssUrl = googleFontUrl(family, weight, text);
  const memoized = fontMemo.get(cssUrl);
  if (memoized) return await memoized;

  const pending = (async () => {
    const cacheKey = new Request(`${cssUrl}&fmt=ttf`);
    try {
      const hit = await cacheStorage?.match(cacheKey);
      if (hit) return await hit.arrayBuffer();
    } catch {
      // No usable edge cache — fetch it.
    }
    const bytes = await fetchFontBinary(family, weight, text, fetchImpl);
    try {
      await cacheStorage?.put(
        cacheKey,
        new Response(bytes, {
          headers: { "cache-control": FONT_CACHE_CONTROL, "content-type": "font/ttf" },
        }),
      );
    } catch {
      // Caching is an optimisation; the face is already in hand.
    }
    return bytes;
  })();

  fontMemo.set(cssUrl, pending);
  // The usual seven fixed subsets stay hot. Bound unusual Latin/Greek subsets
  // too, so public title variation cannot grow this isolate's memo forever.
  if (fontMemo.size > 32) fontMemo.delete(fontMemo.keys().next().value!);
  // Never memoize a rejection: one Google Fonts hiccup would otherwise blank
  // every card this isolate goes on to render.
  pending.catch(() => {
    if (fontMemo.get(cssUrl) === pending) fontMemo.delete(cssUrl);
  });
  return await pending;
}

// Match the site's Geist text and Geist Mono figures. Inter remains a
// glyph fallback at each text weight for chain symbols and multilingual titles.
export const CARD_FONT_FACES = [
  { name: "Geist", weight: 700 },
  { name: "Geist", weight: 500 },
  { name: "Geist", weight: 400 },
  { name: "Geist Mono", weight: 500 },
  { name: "Inter", weight: 700 },
  { name: "Inter", weight: 500 },
  { name: "Inter", weight: 400 },
] as const;

const cjkFonts = createCjkFontLoader();

/** The Worker and native publisher use the same required-script font policy. */
export async function loadCardFonts(markup: string, fetchImpl: typeof fetch = fetch) {
  const subsetText = fontSubsetText(markup);
  const [loaded, fallback] = await Promise.all([
    Promise.allSettled(
      CARD_FONT_FACES.map((face) => loadCardFont(face.name, face.weight, subsetText, fetchImpl)),
    ),
    cjkFonts.load(glyphsForMarkup(markup), fetchImpl),
  ]);
  const fonts = CARD_FONT_FACES.flatMap((face, index) => {
    const result = loaded[index];
    if (result?.status !== "fulfilled") {
      console.error(`OG font unavailable: ${face.name} ${face.weight}`, result?.reason);
      return [];
    }
    return [{ ...face, data: result.value, style: "normal" as const }];
  });
  if (!fonts.length) throw new Error("Failed to load any OG image font");
  return [...fonts, ...fallback];
}

function makeCacheKey(url: URL, title: string, subtitle: string, logo: OgLogoResolution): Request {
  const cacheUrl = new URL(url);
  const original = cacheUrl.searchParams;
  const next = new URLSearchParams();
  next.set("title", title);
  next.set("subtitle", subtitle);
  // #8489: the entity params are part of the rendered output, so they MUST be
  // part of the cache key -- otherwise two subnets sharing a title would serve
  // each other's stats from the edge.
  for (const key of [
    "eyebrow",
    "identifier",
    "stat1",
    "stat1v",
    "stat2",
    "stat2v",
    "stat3",
    "stat3v",
    "logo",
    "logop",
    "entity",
    "status",
  ]) {
    const value = original.get(key);
    if (value) next.set(key, value);
  }
  if (logo.intent === "expected" && logo.qualified) {
    next.set("logop", logo.path);
    next.set("logo_identity", logo.identity);
  }
  if (original.get("accent") === "agent") next.set("accent", "agent");
  // Part of the key, not just the markup: bumping it retires every cached
  // card at once rather than waiting each entry out.
  next.set("v", OG_CARD_VERSION);
  cacheUrl.search = next.toString();
  return new Request(cacheUrl.toString(), { method: "GET" });
}

function withOgHeaders(response: Response, cacheControl = CACHE_CONTROL): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", cacheControl);
  headers.set("content-type", "image/png");
  return new Response(response.body, { status: response.status, headers });
}

/**
 * How large an entity icon may be before we decline to inline it.
 *
 * The proxy serves 128px PNGs (~20KB is typical), so this is generous headroom
 * rather than a tuned limit -- its job is to stop a pathological response from
 * being base64'd into the markup, not to reject real icons.
 */
const MAX_ICON_BYTES = 256 * 1024;
const MAX_LOCAL_LOGO_BYTES = 512 * 1024;
const LOGO_TIMEOUT_MS = 3000;

async function readLogoBody(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<ArrayBuffer | null> {
  if (!response.ok || Number(response.headers.get("content-length")) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const controller = new AbortController();
  const active = signal ?? controller.signal;
  const timeout = signal ? null : setTimeout(() => controller.abort(), LOGO_TIMEOUT_MS);
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  active.addEventListener("abort", cancel, { once: true });
  if (active.aborted) cancel();
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (active.aborted) return null;
      if (part.done) break;
      if (part.value.byteLength > maxBytes - length) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(part.value, length);
      length += part.value.byteLength;
    }
    return length ? bytes.slice(0, length).buffer : null;
  } catch {
    return null;
  } finally {
    if (timeout !== null) clearTimeout(timeout);
    active.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

/**
 * Fetch an entity icon through our proxy and inline it as a `data:` URI, or
 * return null so the card falls back to a monogram.
 *
 * This exists because satori has no `onerror`. The site can put a broken
 * <img> on the page and let BrandIcon's chain advance to a monogram; a card
 * cannot -- an unresolvable src rasterizes as an empty tile and stays that way
 * in every unfurl for the life of the cache entry. That is exactly what
 * happened to tao.bot: it publishes a favicon, but no aggregator the proxy
 * queries has one, so the proxy 404s and the tile came out blank while the
 * site showed "TA".
 *
 * Resolving here rather than letting satori fetch also means ONE request
 * instead of two, on a response that is edge-cached for a day.
 *
 * Every failure mode returns null rather than throwing: an OG card must render
 * something even when the icon service is down.
 */
async function inlineImage(response: Response): Promise<string | null> {
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() || "";
  if (!["image/png", "image/jpeg", "image/gif", "image/svg+xml"].includes(type)) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const body = await readLogoBody(response, MAX_ICON_BYTES);
  if (!body) return null;
  const bytes = new Uint8Array(body);
  // The bundled edge rasterizer cannot reliably paint bitmap-backed SVGs.
  // Decline them before selecting a logo tile so the proxy/monogram chain
  // remains available instead of caching a successful blank avatar.
  if (type.startsWith("image/svg+xml") && /<image[\s>]/i.test(new TextDecoder().decode(bytes))) {
    return null;
  }
  return imageDataUri(bytes, type);
}

function imageDataUri(bytes: Uint8Array, type: string): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return `data:${type};base64,${btoa(binary)}`;
}

export async function resolveIcon(
  host: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  try {
    return await inlineImage(await fetchImpl(iconProxyUrl(host)));
  } catch {
    return null;
  }
}

/** The Worker's static-asset binding — what serves apps/ui/public. */
export interface AssetsBinding {
  fetch(input: Request): Promise<Response>;
}

/**
 * Narrow the Worker `env` to its ASSETS binding, or null when absent.
 *
 * Falls back to `globalThis.__env__`, and that fallback is the one that
 * actually fires: this module runs inside the Nitro app, which reaches our
 * fetch handler through `nitroApp.fetch(request)` — a call that carries no env
 * at all. Nitro's Cloudflare entry assigns the real env to `globalThis.__env__`
 * as the first statement of its own fetch handler, before any dispatch, so it
 * is populated by the time a request reaches us. Verified against a real
 * `wrangler dev` build, where the passed env has no ASSETS and this does.
 *
 * The passed env is still preferred: it is the direct, documented route, and
 * keeps this working if the preset ever hands us the real thing.
 */
export function assetsBindingFrom(env: unknown): AssetsBinding | null {
  for (const candidate of [env, (globalThis as { __env__?: unknown }).__env__]) {
    const assets = (candidate as { ASSETS?: unknown } | null | undefined)?.ASSETS;
    if (typeof (assets as AssetsBinding | undefined)?.fetch === "function") {
      return assets as AssetsBinding;
    }
  }
  return null;
}

/**
 * Inline one of our own cached logo assets, read through the ASSETS binding.
 *
 * The binding, not `fetch`: these assets are served by THIS Worker on
 * metagraph.sh, and a Worker fetching its own custom domain gets a 522 rather
 * than the file. Reading the binding is also strictly faster -- no edge round
 * trip at all -- and is what keeps the origin out of the caller's hands.
 *
 * Returns null on anything unexpected so the card falls through to the
 * monogram, exactly as an unresolvable third-party icon does.
 */
export async function resolveLocalLogo(
  path: string,
  assets: AssetsBinding | null,
  origin: string,
  logo: OgLogoResolution = resolveOgLogo(path),
): Promise<string | null> {
  if (logo.intent !== "expected" || !logo.qualified) return null;
  if (!assets) {
    console.error(`OG logo: no ASSETS binding, cannot read ${path}`);
    return null;
  }
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timeout = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, LOGO_TIMEOUT_MS);
  });
  try {
    // A Request, not a bare string: the assets binding is a Fetcher, and
    // handing it a constructed Request is the form its own docs use.
    const request = new Request(new URL(logo.path, origin), {
      signal: controller.signal,
    });
    const fetching = assets.fetch(request).then((response) => {
      if (!controller.signal.aborted) return response;
      void response.body?.cancel().catch(() => {});
      return null;
    });
    const response = await Promise.race([fetching, expired]);
    if (!response) return null;
    const contentType = response.headers.get("content-type") || "";
    const maxBytes = Math.min(logo.bytes, MAX_LOCAL_LOGO_BYTES);
    const bytes = await readLogoBody(response, maxBytes, controller.signal);
    const verified =
      bytes && (await verifyOgLogo({ bytes, contentType }, logo)) && !controller.signal.aborted;
    if (!verified) {
      console.error(
        `OG logo unresolved: ${path} (${response.status} ${response.headers.get("content-type")})`,
      );
    }
    return verified ? imageDataUri(new Uint8Array(bytes!), "image/png") : null;
  } catch (error) {
    console.error(`OG logo read failed: ${path}`, error);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/** The tail of the render queue: each card waits for the one before it. */
let renderQueue: Promise<unknown> = Promise.resolve();

/**
 * Run one card render after every render already queued has settled.
 *
 * workers-og initialises its resvg WASM inside each render's stream and
 * refuses a second concurrent initialisation ("Already initialized. The
 * `initWasm()` function can be used only once"), so two crawlers asking for
 * cards at once sent one of them the generic fallback card. The render is
 * CPU-bound on one event loop either way, so queueing costs no throughput.
 * A failed render does not stall the queue.
 */
export function serializedRender<T>(task: () => Promise<T>): Promise<T> {
  const run = renderQueue.then(task, task);
  renderQueue = run.catch(() => undefined);
  return run;
}

export async function fallbackImageResponse(env: unknown, origin: string): Promise<Response> {
  try {
    const asset = await assetsBindingFrom(env)?.fetch(
      new Request(new URL(OG_FALLBACK_PATH, origin)),
    );
    if (
      asset?.ok &&
      asset.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "image/png"
    ) {
      return new Response(asset.body, {
        headers: { "cache-control": "public, max-age=60", "content-type": "image/png" },
      });
    }
  } catch {
    /* The fallback is independent of rendering and font availability. */
  }
  return new Response("Preview image unavailable", {
    status: 503,
    headers: { "cache-control": "no-store" },
  });
}

// Render the /og card, or return null when the path doesn't match.
//
// `env` is threaded in for the ASSETS binding only -- it is what lets a card
// carry the registry's own cached logo (see resolveLocalLogo). Optional, so a
// caller without an env still renders every other card correctly.
export async function handleOgImage(
  request: Request,
  env?: unknown,
  logoManifest?: unknown,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== OG_PATH) return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  if (url.search.length > OG_LIMITS.query) {
    return new Response("Query Too Large", { status: 414 });
  }

  const normalizedTitle = normalizeTitle(url.searchParams.get("title"));
  const normalizedSubtitle = normalizeSubtitle(url.searchParams.get("subtitle"));
  const { eyebrow, stats, logoHost, logoPath, entity, status, accent, identifier } = readCardParams(
    url.searchParams,
  );
  const logo = resolveOgLogo(logoPath, logoManifest);
  const expectedLocal = logo.intent === "expected";
  const expectedLogo = expectedLocal || Boolean(logoHost);
  const qualified = !expectedLocal || logo.qualified;
  const cacheKey = makeCacheKey(url, normalizedTitle, normalizedSubtitle, logo);
  let cached: Response | undefined;
  try {
    if (qualified) cached = await cacheStorage?.match(cacheKey);
  } catch {
    /* A cache miss still renders. */
  }
  if (cached) {
    const response = withOgHeaders(cached);
    return request.method === "HEAD" ? new Response(null, response) : response;
  }

  if (request.method === "HEAD") {
    return new Response(null, {
      headers: {
        "cache-control": expectedLogo ? RETRY_CACHE_CONTROL : CACHE_CONTROL,
        "content-type": "image/png",
      },
    });
  }

  // Lazily pull in workers-og (satori + yoga wasm) only now that we're actually
  // rendering — keeps the wasm out of the SSR module graph so `vite dev` works.
  // Failure here returns the fallback PNG rather than throwing, since this runs
  // outside server.ts's try/catch.
  let ImageResponse: WorkersOg["ImageResponse"];
  try {
    ({ ImageResponse } = await import("workers-og"));
  } catch (error) {
    console.error("Failed to load workers-og", error);
    return fallbackImageResponse(env, url.origin);
  }

  // Resolve the entity icon before rendering so an unresolvable one degrades
  // to a monogram instead of an empty tile -- see resolveIcon.
  //
  // Our own cached asset wins when there is one: it is the logo the registry
  // curated for that entity, read straight from the ASSETS binding, where the
  // proxy path is a favicon lookup that may well miss (it has no icon for
  // apex.macrocosmos.ai, for instance).
  const localIcon = logoPath
    ? await resolveLocalLogo(logoPath, assetsBindingFrom(env), url.origin, logo)
    : null;
  const icon = localIcon ?? (logoHost ? await resolveIcon(logoHost) : null);
  const completedLogo = (!expectedLocal || Boolean(localIcon)) && (!expectedLogo || Boolean(icon));

  // Build the markup FIRST so the font subset can be derived from it -- see
  // glyphsForMarkup for why a hand-maintained glyph list is a bug generator.
  const markup = renderCardMarkup({
    title: normalizedTitle,
    subtitle: normalizedSubtitle,
    eyebrow,
    stats,
    icon,
    entity,
    status,
    accent,
    identifier,
  });
  let fonts: Awaited<ReturnType<typeof loadCardFonts>>;
  try {
    fonts = await loadCardFonts(markup);
  } catch (error) {
    // A surviving Latin face cannot stand in for a required script. Preserve
    // the designed recovery asset, and never cache a missing-glyph success.
    console.error("Failed to load required OG image fonts", error);
    return fallbackImageResponse(env, url.origin);
  }

  try {
    const scopes = [env, (globalThis as { __env__?: unknown }).__env__];
    const native = scopes
      .map(
        (scope) =>
          (scope as { NATIVE_OG_ELEMENT?: (html: string) => React.ReactNode } | null)
            ?.NATIVE_OG_ELEMENT,
      )
      .find((value) => typeof value === "function");
    const { image, bytes } = await serializedRender(async () => {
      const image = new ImageResponse(native ? native(markup) : markup, {
        width: 1200,
        height: 630,
        fonts,
      });
      return { image, bytes: await image.arrayBuffer() };
    });
    const response = withOgHeaders(
      new Response(bytes, image),
      completedLogo ? CACHE_CONTROL : RETRY_CACHE_CONTROL,
    );
    try {
      if (completedLogo) await cacheStorage?.put(cacheKey, response.clone());
    } catch {
      /* Preserve the valid render. */
    }
    return response;
  } catch (error) {
    console.error("Failed to render OG image", error);
    return fallbackImageResponse(env, url.origin);
  }
}
