import { captureEvent } from "./analytics";

/**
 * Typed catalog of browser product events (metagraphed#14206).
 *
 * High-value MCP-discovery and registry workflows emit through
 * `captureProductEvent` so each event name and its property shape are checked
 * at compile time, and so every payload passes through one bounded sanitizer:
 * primitives only, strings capped at 64 characters, no nested objects. Raw
 * user text (an Ask question, a search query, a copied snippet body) has no
 * place in this catalog -- measure the shape of the interaction, not its
 * content.
 */
export type McpHarness = "claude" | "cursor" | "curl";
export type McpInstallSurface = "home" | "agents";
export type RegistrySnippetLanguage = "url" | "curl" | "js" | "python";
export type RegistryWatchlistKind = "subnet" | "validator" | "account";
export type SearchSurface = "palette";
export type ComparisonKind = "subnets" | "validators";

export const MCP_HARNESSES: readonly McpHarness[] = ["claude", "cursor", "curl"];

export function isMcpHarness(value: unknown): value is McpHarness {
  return typeof value === "string" && (MCP_HARNESSES as readonly string[]).includes(value);
}

export interface ProductEventProperties {
  /** A reader copied an MCP install/connection snippet. */
  mcp_install_copied: { harness: McpHarness; surface: McpInstallSurface };
  /** A reader switched the /agents connection snippet's harness. */
  mcp_harness_selected: { harness: McpHarness };
  /** A reader copied a registry API snippet (curl / JS / Python / URL). */
  registry_snippet_copied: { language: RegistrySnippetLanguage; row: string };
  /** A reader ran a live agent search from the search console. */
  agent_live_test_run: { mode: "search" };
  /** An Ask-mode question was submitted -- length only, never the text. */
  ask_submitted: { question_length: number };
  /** A subnet/validator/account was starred (entity id deliberately omitted). */
  star_added: { kind: RegistryWatchlistKind; watched_count: number };
  star_removed: { kind: RegistryWatchlistKind; watched_count: number };
  /**
   * A palette search settled -- its length and how many results it found,
   * never the text. A `result_count` of 0 is the zero-result signal.
   */
  search_settled: { surface: SearchSurface; query_length: number; result_count: number };
  /** A reader opened a search result, by the result's kind. */
  search_result_selected: { surface: SearchSurface; kind: string; external: boolean };
  /** A reader downloaded a catalog as CSV. */
  csv_exported: { row_count: number };
  /** A comparison with at least two entities was shown. */
  comparison_viewed: { kind: ComparisonKind; entity_count: number };
  /** A reader followed a link off the site -- the destination host only. */
  outbound_link_clicked: { host: string };
}

export type ProductEventName = keyof ProductEventProperties;

export const MAX_PRODUCT_EVENT_STRING_LENGTH = 64;

/** Keep only bounded primitives: strings are truncated, objects/arrays are
 * dropped rather than serialized into analytics. */
function boundedProperties(properties: Record<string, unknown>): Record<string, unknown> {
  const bounded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (typeof value === "string") {
      bounded[key] = value.slice(0, MAX_PRODUCT_EVENT_STRING_LENGTH);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      bounded[key] = value;
    } else if (typeof value === "boolean") {
      bounded[key] = value;
    }
  }
  return bounded;
}

/** The one wrapper app code calls for a typed product event. */
export function captureProductEvent<K extends ProductEventName>(
  name: K,
  properties: ProductEventProperties[K],
): void {
  captureEvent(name, boundedProperties(properties));
}

/**
 * The host a click leaves the site for, or null when the click stays here.
 *
 * Only the host is kept: a path or query can carry an address or a search
 * term, and which site a reader left for is the whole question.
 */
export function outboundLinkHost(target: unknown, siteHost: string): string | null {
  const closest = (target as { closest?: unknown } | null)?.closest;
  if (typeof closest !== "function") return null;
  const anchor = (closest as (selector: string) => unknown).call(target, "a[href]") as {
    href?: unknown;
  } | null;
  if (typeof anchor?.href !== "string") return null;
  let url: URL;
  try {
    url = new URL(anchor.href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return url.host === siteHost ? null : url.host;
}

/** Capture outbound clicks for the page's lifetime; returns the remover. */
export function watchOutboundLinks(): () => void {
  const onClick = (event: MouseEvent) => {
    const host = outboundLinkHost(event.target, window.location.host);
    if (host) captureProductEvent("outbound_link_clicked", { host });
  };
  document.addEventListener("click", onClick, { capture: true });
  return () => document.removeEventListener("click", onClick, { capture: true });
}
