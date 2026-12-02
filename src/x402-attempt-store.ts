// The x402 payment-attempt journal's contract (migrations/postgres/
// 0096_x402_payment_attempts.sql). The native application binds the
// PostgreSQL implementation as X402_ATTEMPT_STORE (src/x402-attempt-store-pg.ts);
// without one bound, no payment is verified, settled or quoted.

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
export function selectedX402AttemptStore(env: unknown): X402AttemptStore | null {
  if (!env || typeof env !== "object") return null;
  const store: unknown = Reflect.get(env, "X402_ATTEMPT_STORE");
  if (!store || typeof store !== "object") return null;
  return (["get", "bind", "consume"] as const).every(
    (method) => typeof Reflect.get(store, method) === "function",
  )
    ? (store as X402AttemptStore)
    : null;
}
