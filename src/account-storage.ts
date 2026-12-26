// What holds an account's balance and which proxy calls are announced for or
// by it, shaped for /accounts/{ss58}/balance and /accounts/{ss58}/proxies.
// Shared by REST, GraphQL and MCP through those routes' own loaders.
//
// NULL IS "NOT READ"; AN EMPTY LIST IS MEASURED. A stored list that does not
// decode is null too: part of it would read as all of it.

import type { z } from "zod";
import type { BalanceReasonSchema } from "../schemas-src/routes/account-balance.ts";
import type { ProxyAnnouncementSchema } from "../schemas-src/routes/account-proxies.ts";
import {
  selectedAccountStorageStore,
  type BalanceReasonsRead,
  type ProxyAnnouncementsRead,
} from "./account-storage-store.ts";
import { raoBigToTao } from "./lib/rao.ts";

export type BalanceReason = z.infer<typeof BalanceReasonSchema>;
export type ProxyAnnouncement = z.infer<typeof ProxyAnnouncementSchema>;

export interface BalanceHolds {
  holds: BalanceReason[] | null;
  freezes: BalanceReason[] | null;
  holds_block: number | null;
}

export interface ProxyAnnouncements {
  announcements: ProxyAnnouncement[] | null;
  announcements_block: number | null;
}

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};

/** A runtime reason enum: the pallet that placed it and that pallet's own
 * reason, `{"Preimage": "Preimage"}`. */
function reasonOf(entry: unknown): BalanceReason | null {
  const { id, amount } = object(entry);
  const [pallet, reason] =
    typeof id === "string" ? [id] : (Object.entries(object(id))[0] ?? []);
  if (!pallet || !/^\d+$/.test(String(amount))) return null;
  return {
    pallet,
    reason: typeof reason === "string" ? reason : null,
    amount_tao: raoBigToTao(BigInt(String(amount))),
  };
}

export function balanceReasons(
  read: BalanceReasonsRead | null,
): BalanceReason[] | null {
  if (read === null) return null;
  if (read.value === null) return [];
  // The producer stores a list of one as its only entry.
  const entries = Array.isArray(read.value) ? read.value : [read.value];
  const reasons = entries.map(reasonOf);
  return reasons.every((reason) => reason !== null) ? reasons : null;
}

export function proxyAnnouncements(
  read: ProxyAnnouncementsRead,
  ss58: string,
): ProxyAnnouncement[] | null {
  const out: ProxyAnnouncement[] = [];
  for (const { key, value } of read.entries) {
    const delegate = Array.isArray(key) ? key[0] : null;
    const calls = Array.isArray(value) ? value[0] : null;
    if (typeof delegate !== "string" || !Array.isArray(calls)) return null;
    for (const call of calls) {
      const { real, call_hash: callHash, height } = object(call);
      if (
        typeof real !== "string" ||
        typeof callHash !== "string" ||
        !Number.isSafeInteger(height)
      )
        return null;
      // The delegate's other announcements act for other accounts.
      if (delegate === ss58 || real === ss58)
        out.push({
          delegate,
          real,
          call_hash: callHash,
          announced_block: height as number,
        });
    }
  }
  return out.sort((a, b) => b.announced_block - a.announced_block);
}

/** The holds and freezes on one account's balance; every part null when no
 * store answers. */
export async function loadBalanceHolds(
  env: unknown,
  ss58: string,
): Promise<BalanceHolds> {
  const none = { holds: null, freezes: null, holds_block: null };
  const store = selectedAccountStorageStore(env);
  if (!store) return none;
  try {
    const read = await store.holds(ss58);
    return {
      holds: balanceReasons(read.holds),
      freezes: balanceReasons(read.freezes),
      holds_block: (read.holds ?? read.freezes)?.block_number ?? null,
    };
  } catch (error) {
    console.error("balance holds store read failed:", error);
    return none;
  }
}

/** The proxy calls announced by one account or for it; null when no store
 * answers. */
export async function loadProxyAnnouncements(
  env: unknown,
  ss58: string,
): Promise<ProxyAnnouncements> {
  const none = { announcements: null, announcements_block: null };
  const store = selectedAccountStorageStore(env);
  if (!store) return none;
  try {
    const read = await store.announcements(ss58);
    return read === null
      ? none
      : {
          announcements: proxyAnnouncements(read, ss58),
          announcements_block: read.block_number,
        };
  } catch (error) {
    console.error("proxy announcements store read failed:", error);
    return none;
  }
}
