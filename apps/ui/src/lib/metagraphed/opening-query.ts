import type { FetchQueryOptions, QueryClient, QueryKey } from "@tanstack/react-query";

/** Prime one optional first-screen read. Slow or failed reads remain available
 * to the page's ordinary query and retry controls after hydration. */
export async function prefetchOpeningQuery<T, K extends QueryKey>(
  client: QueryClient,
  options: FetchQueryOptions<T, Error, T, K>,
) {
  const timer = setTimeout(() => {
    void client.cancelQueries({ queryKey: options.queryKey, exact: true });
  }, 1500);
  try {
    await client.prefetchQuery({ ...options, retry: false });
  } finally {
    clearTimeout(timer);
  }
}
