import { isRateLimitedRouteData } from "./rate-limited-response";

/** A detail route can render a retry screen with status 200. Only a
 * successful lookup opts into reuse at the HTML response boundary. */
export function chainDocumentHeaders({ loaderData }: { loaderData?: unknown }) {
  if (!loaderData || isRateLimitedRouteData(loaderData)) return undefined;
  return { "x-metagraph-indexed-document": "1" };
}
