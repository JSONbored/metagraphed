import { createRequestCounter } from "./request-counters.ts";

// A page the chain core answered from its window although the request reached
// below the window's floor. The rows are the newest the core holds, and nothing
// below the floor is claimed absent, so the response is labelled degraded
// (unmeasured, like an offset past its cap): cacheable for its TTL, but never
// presented as the account's whole history. Its own module, as
// src/indexed-history-status.ts is, so the shared cache helpers that read the
// count pull no history reader into the data Worker's bundle.
const windowAnswers = createRequestCounter("src/chain-core-window.ts");

export function recordChainCoreWindowAnswer(): void {
  windowAnswers.increment();
}

export function currentChainCoreWindowAnswerGeneration(): number {
  return windowAnswers.current();
}
