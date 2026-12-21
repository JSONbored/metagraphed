import type { z } from "zod";
import type {
  AccountLendingSchema,
  AccountLendingPositionsSchema,
} from "../schemas-src/routes/account-locks.ts";

/** A coldkey's Lending state at one completed storage observation.
 * Collateral remains staked. It is separate from conviction locks. */
export type AccountLendingRead = z.infer<typeof AccountLendingSchema>;

export type AccountPositionsRead = z.infer<
  typeof AccountLendingPositionsSchema
>;

export interface AccountLendingStore {
  /** Read both observations in one snapshot when the store supports positions. */
  readCard?(coldkey: string): Promise<{
    lending: AccountLendingRead | null;
    lending_positions: AccountPositionsRead | null;
  }>;
  /** Null unless both collateral maps and both flow maps are complete. */
  read(coldkey: string): Promise<AccountLendingRead | null>;
}

export function selectedAccountLendingStore(
  env: unknown,
): AccountLendingStore | null {
  if (!env || typeof env !== "object" || !("ACCOUNT_LENDING_STORE" in env))
    return null;
  const store = env.ACCOUNT_LENDING_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).read !== "function"
  )
    throw new TypeError("Invalid native account lending store");
  return store as AccountLendingStore;
}
