// The x402 payment-attempt journal for protocol and router tests: the real
// PostgreSQL store module (src/x402-attempt-store-pg.ts) over an in-memory
// transaction that answers its three statements the way the table does
// (migrations/postgres/0095_x402_payment_attempts.sql). The real engine, its
// CHECKs and concurrent claims are held in tests/x402-attempts.pg18.ts.
import type { PgTransaction } from "../src/pg-pool.ts";
import { createPgX402AttemptStore } from "../src/x402-attempt-store-pg.ts";

type Row = Record<string, unknown>;

export function createX402Fixture() {
  const rows = new Map<string, Row>();
  const statements: { text: string; values: unknown[] }[] = [];
  let failure: Error | null = null;
  const first = async (text: string, values: unknown[] = []) => {
    statements.push({ text, values });
    if (failure) throw failure;
    if (text.startsWith("SELECT")) {
      const row = rows.get(values[0] as string);
      return row ? { ...row } : null;
    }
    if (text.startsWith("INSERT")) {
      const [identity, fingerprint, facilitator, envelope, payer] = values;
      if (rows.has(identity as string)) return null;
      const row = {
        identity_key: identity,
        request_fingerprint: fingerprint,
        facilitator_url: facilitator,
        envelope,
        payer,
        state: "pending",
        receipt: null,
      };
      rows.set(identity as string, row);
      return { ...row };
    }
    if (text.startsWith("UPDATE")) {
      const [receipt, identity, fingerprint] = values;
      const row = rows.get(identity as string);
      if (
        !row ||
        row.request_fingerprint !== fingerprint ||
        row.state !== "pending"
      )
        return null;
      Object.assign(row, { state: "consumed", receipt, envelope: null });
      return { identity_key: identity };
    }
    throw new Error(`unexpected statement: ${text}`);
  };
  const tx = { first } as unknown as PgTransaction;
  return {
    rows,
    statements,
    /** Every later statement throws this, as a lost pool would. */
    fail(error: Error | null) {
      failure = error;
    },
    store: createPgX402AttemptStore({
      transaction: (callback) => callback(tx),
    }),
    close() {
      rows.clear();
    },
  };
}
