import { AsyncLocalStorage } from "node:async_hooks";
import { maskRouteParams } from "./route-label.ts";

/**
 * Which route, schedule or queue an operation on the process pool belongs to.
 *
 * The native application enters it for each public request, internal service
 * call, schedule and queue batch (src/native-application.ts), the innermost
 * winning; the pool reads it only to say who held and who was refused a slot
 * when admission refuses (src/pg-pool.ts). Nothing decides anything by it.
 */
const caller = new AsyncLocalStorage<string>();

/** The longest caller name kept; a longer one is cut, so no caller can make a
 * refusal line long. */
export const PG_CALLER_MAX = 120;

export function runAsPgCaller<T>(name: string, operation: () => T): T {
  return caller.run(name.slice(0, PG_CALLER_MAX), operation);
}

/** The current caller, or "unscoped" outside every entry above. */
export function pgCaller(): string {
  return caller.getStore() ?? "unscoped";
}

/**
 * A request's caller name: its method and its path's route shape, never its
 * query. Identifier segments (an account's ss58, a block number, a hash, a
 * UUID) are masked by the same rules as every other route label, so the
 * refusal line names the route and never the account a caller asked about. A
 * Request's URL is always absolute and parsed, so this cannot throw.
 */
export function requestCaller(request: Request): string {
  return `${request.method} ${maskRouteParams(new URL(request.url).pathname)}`;
}
