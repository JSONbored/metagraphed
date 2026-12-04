import { AsyncLocalStorage } from "node:async_hooks";
import { maskRouteParams } from "./route-label.ts";

/**
 * Which route, schedule, queue, loop or background job an operation on the
 * process pool belongs to, and whether it is background work.
 *
 * The native application enters it for each public request (before its
 * OAuth dispatch, so the provider's own path is named too), internal service
 * call, schedule, queue batch and background job (src/native-application.ts),
 * and the background loops for each turn (src/native-background-loops.ts),
 * the innermost name winning. Background is inherited: a schedule a loop runs
 * is still background. The pool reads the name to say who held and who was
 * refused a slot, and the background mark to keep background work inside its
 * own budget (src/pg-pool.ts).
 */
interface PgCallerScope {
  name: string;
  background: boolean;
}
const caller = new AsyncLocalStorage<PgCallerScope>();

/** The longest caller name kept; a longer one is cut, so no caller can make a
 * refusal line long. */
export const PG_CALLER_MAX = 120;

export function runAsPgCaller<T>(name: string, operation: () => T): T {
  return caller.run(
    {
      name: name.slice(0, PG_CALLER_MAX),
      background: caller.getStore()?.background ?? false,
    },
    operation,
  );
}

/** Enter background work: a loop's turn or a background job. A request's
 * waitUntil work is not this: it stays its request's. */
export function runAsPgBackground<T>(name: string, operation: () => T): T {
  return caller.run(
    { name: name.slice(0, PG_CALLER_MAX), background: true },
    operation,
  );
}

/** The current caller, or "unscoped" outside every entry above. */
export function pgCaller(): string {
  return caller.getStore()?.name ?? "unscoped";
}

/** Whether the current operation is background work. */
export function pgCallerIsBackground(): boolean {
  return caller.getStore()?.background ?? false;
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
