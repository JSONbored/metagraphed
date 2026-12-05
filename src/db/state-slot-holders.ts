// Each slot's holder before a block, from the state schema (ADR 0029 phase 3,
// migration 0070), behind src/slot-holder-store.ts.
//
// state.neuron_registrations keeps one row per holder of a (netuid, uid),
// opened at the walk that first saw it (`valid_from`) and closed when the slot
// changed hands, with the chain's BlockAtRegistration. The holder a
// registration at block B displaced is the newest row opened before B: the
// row the registration itself opens starts at or after B, since a walk can
// only see a holder once it has registered. One statement answers a batch of
// slots on the (netuid, uid, valid_from) primary key.

import { ss58FromKeyHex } from "../state-account-keys.ts";
import type {
  SlotAtBlock,
  SlotHolder,
  SlotHolderStore,
} from "../slot-holder-store.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The most slots one statement asks about; a larger ask is split. */
export const SLOT_HOLDER_BATCH = 5000;

const PREDECESSORS =
  "SELECT DISTINCT ON (q.netuid, q.uid) q.netuid, q.uid, " +
  "encode(r.hotkey, 'hex') AS hotkey, r.registered_at_block::text AS registered_at_block " +
  "FROM unnest(?::integer[], ?::integer[], ?::bigint[]) AS q(netuid, uid, block) " +
  "JOIN neuron_registrations r ON r.netuid = q.netuid AND r.uid = q.uid " +
  "AND r.valid_from < q.block " +
  "ORDER BY q.netuid, q.uid, r.valid_from DESC";

function validSlot(slot: SlotAtBlock): boolean {
  return (
    Number.isInteger(slot?.netuid) &&
    slot.netuid >= 0 &&
    slot.netuid <= 65535 &&
    Number.isInteger(slot.uid) &&
    slot.uid >= 0 &&
    slot.uid <= 65535 &&
    Number.isSafeInteger(slot.block_number) &&
    slot.block_number > 0
  );
}

export function createStateSlotHoldersStore(state: Query): SlotHolderStore {
  return {
    async predecessors(slots) {
      if (!Array.isArray(slots))
        throw new TypeError("Invalid native slot holder query");
      const asked = slots.filter(validSlot);
      const out: SlotHolder[] = [];
      for (let at = 0; at < asked.length; at += SLOT_HOLDER_BATCH) {
        const batch = asked.slice(at, at + SLOT_HOLDER_BATCH);
        const rows = await state.query<{
          netuid: number;
          uid: number;
          hotkey: string;
          registered_at_block: string;
        }>(PREDECESSORS, [
          batch.map((slot) => slot.netuid),
          batch.map((slot) => slot.uid),
          batch.map((slot) => String(slot.block_number)),
        ]);
        for (const row of rows) {
          const hotkey = ss58FromKeyHex(row.hotkey);
          const registered = Number(row.registered_at_block);
          if (hotkey === null || !Number.isSafeInteger(registered)) continue;
          out.push({
            netuid: Number(row.netuid),
            uid: Number(row.uid),
            hotkey,
            registered_at_block: registered,
          });
        }
      }
      return out;
    },
  };
}
