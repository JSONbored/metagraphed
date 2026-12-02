// The hourly bounded prune of expired Auth.md registration state
// (workers/api.ts's health-prune schedule). Admission caps, not this prune,
// bound the state; the prune keeps the steady state small so the caps are
// rarely met. It returns counts only, never a credential or an owner.
import { selectedAgentAuthStore } from "./agent-auth-store.ts";

export type AgentAuthPruneResult =
  | {
      status: "pruned";
      deleted: { tokens: number; ceremonies: number; registrations: number };
    }
  | { status: "not-configured" | "invalid-time" | "unavailable" };

const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

export async function pruneAgentAuthState(
  env: unknown,
  nowSeconds: number,
): Promise<AgentAuthPruneResult> {
  const store = selectedAgentAuthStore(env);
  if (!store) return { status: "not-configured" };
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds <= 0)
    return { status: "invalid-time" };
  try {
    const { tokens, ceremonies, registrations } = await store.prune(nowSeconds);
    if (!count(tokens) || !count(ceremonies) || !count(registrations))
      return { status: "unavailable" };
    return { status: "pruned", deleted: { tokens, ceremonies, registrations } };
  } catch {
    return { status: "unavailable" };
  }
}
