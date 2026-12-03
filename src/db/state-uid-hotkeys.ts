// Which hotkey held each (subnet, uid) at a block, from
// state.neuron_registrations (migration 0070), behind src/uid-hotkeys-store.ts.
//
// THE HOLDER AT A BLOCK. A registration row is valid between two observation
// blocks, so its valid_from is when the producer first SAW it, which can be
// long after the chain registered it; registered_at_block is the chain's own
// stamp (BlockAtRegistration). The holder at block B is therefore the row
// registered at or before B that had not been replaced by B, and of two such
// rows the later registration: a UID re-registered before B but observed only
// after it is the new holder's. Two rows with one registration are a hotkey
// swap, and the earlier-observed one is taken, the holder until the swap was
// seen. A pair no row covers (a block older than the registrations recorded)
// resolves to nothing rather than to whoever holds the UID today.

import { encodeAccountId32 } from "../ss58.ts";
import {
  uidKey,
  type UidAtBlock,
  type UidHotkeysStore,
} from "../uid-hotkeys-store.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The most pairs one read resolves: the setter population is bounded by
 * IDENTITY_POPULATION_BOUND (16,384), so a read never exceeds this. */
export const UID_HOTKEYS_READ_CAP = 16_384;

export const UID_HOTKEYS_SQL =
  "SELECT q.netuid, q.uid, encode(h.hotkey, 'hex') AS hotkey " +
  "FROM unnest(?::int[], ?::int[], ?::bigint[]) AS q(netuid, uid, block) " +
  "CROSS JOIN LATERAL (SELECT r.hotkey FROM neuron_registrations r " +
  "WHERE r.netuid = q.netuid AND r.uid = q.uid AND r.registered_at_block <= q.block " +
  "AND (r.valid_to IS NULL OR r.valid_to > q.block) " +
  "ORDER BY r.registered_at_block DESC, r.valid_from ASC LIMIT 1) h";

const u16 = (n: number) => Number.isInteger(n) && n >= 0 && n <= 65535;

export function createStateUidHotkeysStore(state: Query): UidHotkeysStore {
  return Object.freeze({
    async hotkeysAt(pairs: readonly UidAtBlock[]) {
      const wanted = pairs.filter(
        (pair) =>
          u16(pair.netuid) &&
          u16(pair.uid) &&
          Number.isSafeInteger(pair.block) &&
          pair.block >= 0,
      );
      if (wanted.length > UID_HOTKEYS_READ_CAP)
        throw new TypeError("Too many native UID hotkey pairs");
      const found = new Map<string, string>();
      if (wanted.length === 0) return found;
      const rows = await state.query<{
        netuid: number;
        uid: number;
        hotkey: string;
      }>(UID_HOTKEYS_SQL, [
        wanted.map((pair) => pair.netuid),
        wanted.map((pair) => pair.uid),
        wanted.map((pair) => pair.block),
      ]);
      for (const row of rows) {
        const hotkey = encodeAccountId32(
          Uint8Array.from(Buffer.from(row.hotkey, "hex")),
        );
        if (typeof hotkey === "string")
          found.set(uidKey(Number(row.netuid), Number(row.uid)), hotkey);
      }
      return found;
    },
  });
}
