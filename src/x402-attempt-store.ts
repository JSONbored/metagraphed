// The x402 payment-attempt journal's contract (migrations/postgres/
// 0095_x402_payment_attempts.sql). The native application binds the
// PostgreSQL implementation as X402_ATTEMPT_STORE (src/x402-attempt-store-pg.ts);
// without one bound, no payment is verified, settled or quoted.
import { registerModuleStateReset } from "./module-state-registry.ts";

export interface X402Attempt {
  identityKey: string;
  requestFingerprint: string;
  facilitatorUrl: string;
  envelope: string | null;
  payer: string;
  state: "pending" | "consumed";
  receipt: string | null;
}

/** Bind a verified payment before settlement, then claim paid work once.
 * Pending envelopes survive ambiguous settlement replies; consumed tombstones
 * retain the receipt permanently so the same signed payment cannot run again. */
export interface X402AttemptStore {
  get(identityKey: string): Promise<X402Attempt | null>;
  bind(input: {
    identityKey: string;
    requestFingerprint: string;
    facilitatorUrl: string;
    envelope: string;
    payer: string;
  }): Promise<X402Attempt>;
  consume(
    identityKey: string,
    requestFingerprint: string,
    receipt: string,
  ): Promise<boolean>;
}

/** The bound journal, or null where none is bound or it lacks a method. */
export function selectedX402AttemptStore(
  env: unknown,
): X402AttemptStore | null {
  if (!env || typeof env !== "object") return null;
  const store: unknown = Reflect.get(env, "X402_ATTEMPT_STORE");
  if (!store || typeof store !== "object") return null;
  return (["get", "bind", "consume"] as const).every(
    (method) => typeof Reflect.get(store, method) === "function",
  )
    ? (store as X402AttemptStore)
    : null;
}

/** How long a journal that answered stays ready, and one that failed stays
 * unready, before the next probe. */
export const X402_STORE_READY_TTL_MS = 30_000;
export const X402_STORE_UNREADY_TTL_MS = 5_000;
const PROBE_KEY = "0".repeat(64);

let probes = new WeakMap<
  X402AttemptStore,
  { expires: number; ready: Promise<boolean> }
>();
registerModuleStateReset("src/x402-attempt-store.ts", () => {
  probes = new WeakMap();
});

/**
 * Whether the bound journal answers a read, so a quote or discovery document is
 * only offered where a payment could be recorded. Anonymous discovery and
 * unpaid quotes reach this before any rate limit (paid headroom is what they
 * sell), so the probe runs at most once per store per TTL and concurrent
 * callers share it: unpaid traffic never opens a database transaction per call.
 */
export function x402AttemptStoreReady(
  store: X402AttemptStore | null,
  now: () => number = Date.now,
): Promise<boolean> {
  if (!store) return Promise.resolve(false);
  const cached = probes.get(store);
  if (cached && cached.expires > now()) return cached.ready;
  const entry = {
    expires: now() + X402_STORE_READY_TTL_MS,
    ready: Promise.resolve()
      .then(() => store.get(PROBE_KEY))
      .then(
        () => true,
        () => {
          entry.expires = now() + X402_STORE_UNREADY_TTL_MS;
          return false;
        },
      ),
  };
  probes.set(store, entry);
  return entry.ready;
}
