/** Search, Ask and address labels. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch } from "../client";
import type {
  AskAnswerData,
  AccountEntityLabel,
  SearchResolveResponse,
  SemanticSearchResponse,
} from "../types";
import { STALE_SHORT, STALE_LONG, metagraphedQueryKey as k, isRecord, firstString } from "./shared";

// #6740: community entity labels + subnet-ownership ties for one address, from
// /api/v1/accounts/{ss58}/entities. Structured-object response with two arrays;
// both degrade to [] on a cold/unknown address (never throws).
function normalizeEntityLabel(raw: unknown): AccountEntityLabel | null {
  if (!isRecord(raw)) return null;
  return {
    name: firstString(raw.name) ?? null,
    category: firstString(raw.category) ?? null,
    notes: firstString(raw.notes) ?? null,
    source_urls: Array.isArray(raw.source_urls)
      ? raw.source_urls.flatMap((u) => {
          const s = firstString(u);
          return s ? [s] : [];
        })
      : [],
  };
}

// POST /api/v1/ask — grounded Q&A over the registry. User-triggered on submit,
// not a passive fetch-on-mount GET, so this is a plain typed helper for a
// component's own useMutation to call (see ask-box.tsx), not a
// queryOptions/useSuspenseQuery pair — matching the verify-surface-button.tsx
// imperative-POST precedent.
export async function askQuestion(question: string, signal?: AbortSignal): Promise<AskAnswerData> {
  const res = await apiFetch<AskAnswerData>("/api/v1/ask", {
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question }),
    },
    signal,
  });
  return res.data;
}

// Vector-similarity fallback for the keyword-only /api/v1/search-index above.
// Response is a single object with `results` nested inside (not a bare list or
// a { <collection>: T[] } wrapper), so this builds directly on apiFetch rather
// than the fetchList list-unwrapping helper.
/**
 * What did the user paste (metagraphed-infra#362)?
 *
 * Deliberately SEPARATE from semanticSearchQuery and safe to run alongside it:
 * this route is deterministic, needs no AI binding, and answers from the shape
 * of the query alone -- so an explorer's most common search never waits on, or
 * pays for, an embedding.
 *
 * `staleTime: Infinity` because the answer is a pure function of the query. The
 * same string resolves to the same destinations forever; there is nothing on
 * the server that can change it.
 */
export const searchResolveQuery = (q: string) =>
  queryOptions({
    queryKey: k("search-resolve", q),
    queryFn: ({ signal }) =>
      apiFetch<SearchResolveResponse>("/api/v1/search/resolve", {
        params: { q },
        signal,
      }),
    enabled: q.trim().length > 0,
    staleTime: Infinity,
  });

export const semanticSearchQuery = (q: string, limit = 10, types?: string[]) =>
  queryOptions({
    queryKey: k("search-semantic", q, limit, types ?? []),
    queryFn: ({ signal }) =>
      apiFetch<SemanticSearchResponse>("/api/v1/search/semantic", {
        params: { q, limit, type: types },
        signal,
      }),
    enabled: q.trim().length > 0,
    staleTime: STALE_SHORT,
  });

/**
 * #8372: the whole curated-nametag registry in ONE request, indexed by ss58.
 *
 * Deliberately not per-address (accountEntitiesQuery above is the per-address
 * shape, for the account-detail Entity section): inline resolution runs on
 * every address in a table, so a per-address query would mean 50 requests to
 * render one page of transfers. The artifact is a small curated set, changes
 * only when a registry PR merges, and is served from the same artifact tier
 * everything else reads -- so one long-cached fetch backs every
 * AddressDisplay on the page.
 */
export const nametagIndexQuery = () =>
  queryOptions({
    queryKey: k("nametag-index"),
    queryFn: async ({ signal }): Promise<Map<string, AccountEntityLabel>> => {
      const res = await apiFetch<unknown>("/metagraph/entities.json", { signal });
      const d = isRecord(res.data) ? res.data : {};
      const rows = Array.isArray(d.entities) ? d.entities : [];
      const index = new Map<string, AccountEntityLabel>();
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const ss58 = firstString(row.ss58);
        const label = normalizeEntityLabel(row);
        // A row with no address, or with no name to show, can't resolve
        // anything -- skip rather than seeding an entry that would always
        // fall through to the truncated form anyway.
        if (!ss58 || !label?.name) continue;
        index.set(ss58, label);
      }
      return index;
    },
    staleTime: STALE_LONG,
  });
