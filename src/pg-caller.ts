import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Which route, schedule or queue an operation on the process pool belongs to.
 *
 * The native application enters it for each public request, internal service
 * call, schedule and queue batch (src/native-application.ts), the innermost
 * winning; the pool reads it only to say who held and who was refused a slot
 * when admission refuses (src/pg-pool.ts). Nothing decides anything by it.
 */
const caller = new AsyncLocalStorage<string>();

export function runAsPgCaller<T>(name: string, operation: () => T): T {
  return caller.run(name, operation);
}

/** The current caller, or "unscoped" outside every entry above. */
export function pgCaller(): string {
  return caller.getStore() ?? "unscoped";
}

/** A request's caller name: its method and path, never its query. */
export function requestCaller(request: Request): string {
  let path: string;
  try {
    path = new URL(request.url).pathname;
  } catch {
    path = "(unparsed)";
  }
  return `${request.method} ${path}`;
}
