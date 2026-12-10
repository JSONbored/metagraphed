import { createRequestCounter } from "./request-counters.ts";

// Failed history reads: every chain-core query that rejects is counted here
// (src/chain-core-read.ts), so the edge cache labels whatever the route
// answered instead as degraded and keeps it out of the cache. Its own module so
// the shared cache helpers that read the count pull no reader into a bundle.
const failures = createRequestCounter("src/indexed-history-status.ts");

export function recordIndexedHistoryFailure(): void {
  failures.increment();
}

export function currentIndexedHistoryFailureGeneration(): number {
  return failures.current();
}
