// The block ledger on PostgreSQL (app.user_blocks,
// migrations/postgres/0082_users_and_usage.sql). A block is a row, lifted by
// stamping it rather than deleting it, so a lifted block's history stays; a
// user holds at most one active block.

import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import type { AccountBlockStore } from "./account-block-store.ts";
import type { AccountKind } from "./account-kind.ts";
import { evaluateBlock, type BlockReasonCode } from "./api-key-abuse.ts";

/** One active block, as the cached blocklist and the review queue read it. */
export interface ActiveBlock {
  account_kind: AccountKind;
  account_id: number;
  reason_code: string;
  blocked_at: number;
}

export interface AccountBlockLedger extends AccountBlockStore {
  /** Block a user: `blocked`, `already_blocked` when it holds an active block,
   * or `no_user` when no user has that id. */
  block(input: {
    accountKind: AccountKind;
    accountId: number;
    reasonCode: BlockReasonCode;
    note: string | null;
    blockedBy: string | null;
    nowMs: number;
  }): Promise<"blocked" | "already_blocked" | "no_user">;
  /** Lift a user's active block; false when it holds none. */
  unblock(input: {
    accountKind: AccountKind;
    accountId: number;
    note: string;
    nowMs: number;
  }): Promise<boolean>;
  /** Every active block, by user. */
  active(): Promise<ActiveBlock[]>;
  /** A user's active block, or null. */
  current(
    accountKind: AccountKind,
    accountId: number,
  ): Promise<{ reason_code: string; blocked_at: number } | null>;
}

function isUserId(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** A block's time as the wire carries it: epoch milliseconds. */
const BLOCKED_AT_MS =
  "floor(extract(epoch FROM blocked_at) * 1000)::bigint::text AS blocked_at";

/** Missing/expired cache snapshots must not expire a durable account block. */
export function createPgAccountBlocks(
  runtime: Pick<PgStoreRuntime, "transaction">,
): AccountBlockLedger {
  const current = (accountKind: AccountKind, accountId: number) =>
    runtime.transaction((tx) =>
      tx.first<{ reason_code: string; blocked_at: string }>(
        `SELECT reason_code, ${BLOCKED_AT_MS} FROM app.user_blocks ` +
          "WHERE user_kind = ? AND user_id = ? AND unblocked_at IS NULL",
        [accountKind, accountId],
      ),
    );
  return {
    async read(accountId, accountKind) {
      // No user has an id that is not a positive safe integer.
      if (!isUserId(accountId))
        return evaluateBlock(null, accountId, accountKind);
      const row = await current(accountKind, accountId);
      return evaluateBlock(
        row
          ? {
              blocks: [{ accountId, accountKind, reasonCode: row.reason_code }],
            }
          : null,
        accountId,
        accountKind,
      );
    },

    async current(accountKind, accountId) {
      if (!isUserId(accountId)) return null;
      const row = await current(accountKind, accountId);
      return row
        ? { reason_code: row.reason_code, blocked_at: Number(row.blocked_at) }
        : null;
    },

    async block({
      accountKind,
      accountId,
      reasonCode,
      note,
      blockedBy,
      nowMs,
    }) {
      if (!isUserId(accountId)) return "no_user";
      return runtime.transaction(async (tx) => {
        // Held until commit, so the user cannot go between the two statements.
        const user = await tx.first(
          "SELECT 1 FROM app.users WHERE kind = ? AND id = ? FOR KEY SHARE",
          [accountKind, accountId],
        );
        if (!user) return "no_user" as const;
        // Against the one-active-block index: a block already in place is
        // left as it stands, so a retried or repeated block is idempotent.
        const inserted = await tx.first(
          "INSERT INTO app.user_blocks " +
            "(user_kind, user_id, reason_code, note, blocked_at, blocked_by) " +
            "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id",
          [
            accountKind,
            accountId,
            reasonCode,
            note,
            new Date(nowMs),
            blockedBy,
          ],
        );
        return inserted ? ("blocked" as const) : ("already_blocked" as const);
      });
    },

    async unblock({ accountKind, accountId, note, nowMs }) {
      if (!isUserId(accountId)) return false;
      const row = await runtime.transaction((tx) =>
        tx.first(
          "UPDATE app.user_blocks SET unblocked_at = ?, unblocked_note = ? " +
            "WHERE user_kind = ? AND user_id = ? AND unblocked_at IS NULL RETURNING id",
          [new Date(nowMs), note, accountKind, accountId],
        ),
      );
      return row !== null;
    },

    async active() {
      const rows = await runtime.transaction((tx) =>
        tx.query<{
          account_kind: AccountKind;
          account_id: string;
          reason_code: string;
          blocked_at: string;
        }>(
          "SELECT user_kind AS account_kind, user_id::text AS account_id, reason_code, " +
            `${BLOCKED_AT_MS} ` +
            "FROM app.user_blocks WHERE unblocked_at IS NULL ORDER BY user_kind, user_id",
        ),
      );
      return rows.map((row) => ({
        account_kind: row.account_kind,
        account_id: Number(row.account_id),
        reason_code: row.reason_code,
        blocked_at: Number(row.blocked_at),
      }));
    },
  };
}
