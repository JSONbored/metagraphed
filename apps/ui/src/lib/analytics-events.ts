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
export type SearchSurface = "palette" | "home";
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
   * A search settled -- its length and how many results it found,
   * never the text. A `result_count` of 0 is the zero-result signal.
   */
  search_settled: { surface: SearchSurface; query_length: number; result_count: number };
  /** A lookup failed or was paused and no usable matches were available. */
  search_incomplete: { surface: SearchSurface; query_length: number };
  /** A reader opened a search result, by the result's kind. */
  search_result_selected: { surface: SearchSurface; kind: string; external: boolean };
  /** A reader initiated a CSV export. */
  csv_exported: { row_count: number };
  /** A comparison with at least two entities was shown. */
  comparison_viewed: { kind: ComparisonKind; entity_count: number };
  /** A reader followed a link off the site -- the destination host only. */
  outbound_link_clicked: { host: string };
}

export type ProductEventName = keyof ProductEventProperties;

// TypeScript permits extra fields on a variable with a compatible shape.
// Enforce the public dimensions again at the point of capture.
const allowedFields: { [K in ProductEventName]: readonly (keyof ProductEventProperties[K])[] } = {
  mcp_install_copied: ["harness", "surface"],
  mcp_harness_selected: ["harness"],
  registry_snippet_copied: ["language", "row"],
  agent_live_test_run: ["mode"],
  ask_submitted: ["question_length"],
  star_added: ["kind", "watched_count"],
  star_removed: ["kind", "watched_count"],
  search_settled: ["surface", "query_length", "result_count"],
  search_incomplete: ["surface", "query_length"],
  search_result_selected: ["surface", "kind", "external"],
  csv_exported: ["row_count"],
  comparison_viewed: ["kind", "entity_count"],
  outbound_link_clicked: ["host"],
};

export const MAX_PRODUCT_EVENT_STRING_LENGTH = 64;

/** Keep only bounded primitives: strings are truncated, objects/arrays are
 * dropped rather than serialized into analytics. */
function boundedProperties(
  name: ProductEventName,
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const bounded: Record<string, unknown> = {};
  for (const key of allowedFields[name]) {
    const value = properties[key];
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
  captureEvent(name, boundedProperties(name, properties));
}

/** Failures must not count as zero matches. Only counts reach analytics. */
export function captureSearchOutcome(
  surface: SearchSurface,
  queryLength: number,
  resultCount: number,
  incomplete: boolean,
): void {
  if (queryLength === 0) return;
  if (incomplete && resultCount === 0) {
    captureProductEvent("search_incomplete", { surface, query_length: queryLength });
    return;
  }
  captureProductEvent("search_settled", {
    surface,
    query_length: queryLength,
    result_count: resultCount,
  });
}
