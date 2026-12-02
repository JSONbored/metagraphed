// The x402 payment-attempt journal on PostgreSQL
// (migrations/postgres/0095_x402_payment_attempts.sql).
//
// Every call is one short transaction on the application's pool, and every
// failure -- the pool at capacity, a statement timeout, a lost connection --
// is thrown to the caller, which answers it as a payment that cannot be
// processed now (503) and never as one that settled.
import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import type { X402Attempt, X402AttemptStore } from "./x402-attempt-store.ts";

const COLUMNS =
  "identity_key, request_fingerprint, facilitator_url, envelope, payer, state, receipt";

type Row = Record<string, unknown>;

/** A stored row as the attempt it is, or an error: a row that does not read
 * back as one of the two states the table allows is not one to act on. */
function attemptOf(row: Row): X402Attempt {
  const state = row.state;
  if (
    typeof row.identity_key !== "string" ||
    typeof row.request_fingerprint !== "string" ||
    typeof row.facilitator_url !== "string" ||
    typeof row.payer !== "string" ||
    (state !== "pending" && state !== "consumed")
  )
    throw new Error("the payment journal answered an unreadable attempt");
  return {
    identityKey: row.identity_key,
    requestFingerprint: row.request_fingerprint,
    facilitatorUrl: row.facilitator_url,
    envelope: typeof row.envelope === "string" ? row.envelope : null,
    payer: row.payer,
    state,
    receipt: typeof row.receipt === "string" ? row.receipt : null,
  };
}

export function createPgX402AttemptStore(
  runtime: Pick<PgStoreRuntime, "transaction">,
): X402AttemptStore {
  const get = async (identityKey: string) => {
    const row = await runtime.transaction((tx) =>
      tx.first<Row>(
        `SELECT ${COLUMNS} FROM app.x402_payment_attempts WHERE identity_key = ?`,
        [identityKey],
      ),
    );
    return row ? attemptOf(row) : null;
  };
  return {
    get,
    async bind(input) {
      // The first verified envelope for a signed payment wins; a later one
      // (another request, or the same one replayed) reads the winner back.
      const row = await runtime.transaction(async (tx) => {
        const inserted = await tx.first<Row>(
          "INSERT INTO app.x402_payment_attempts " +
            "(identity_key, request_fingerprint, facilitator_url, envelope, payer) " +
            "VALUES (?, ?, ?, ?, ?) ON CONFLICT (identity_key) DO NOTHING " +
            `RETURNING ${COLUMNS}`,
          [
            input.identityKey,
            input.requestFingerprint,
            input.facilitatorUrl,
            input.envelope,
            input.payer,
          ],
        );
        return (
          inserted ??
          (await tx.first<Row>(
            `SELECT ${COLUMNS} FROM app.x402_payment_attempts WHERE identity_key = ?`,
            [input.identityKey],
          ))
        );
      });
      if (!row) throw new Error("the payment attempt was not acknowledged");
      return attemptOf(row);
    },
    async consume(identityKey, requestFingerprint, receipt) {
      const claimed = await runtime.transaction((tx) =>
        tx.first<Row>(
          "UPDATE app.x402_payment_attempts " +
            "SET state = 'consumed', receipt = ?, envelope = NULL, updated_at = now() " +
            "WHERE identity_key = ? AND request_fingerprint = ? AND state = 'pending' " +
            "RETURNING identity_key",
          [receipt, identityKey, requestFingerprint],
        ),
      );
      return claimed != null;
    },
  };
}
