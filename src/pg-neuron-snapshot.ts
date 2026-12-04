import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import type { createSqliteDocumentDecoder } from "./sqlite-document-decoder.ts";
import type { NeuronSnapshotStore } from "./neuron-snapshot-store.ts";
import { burnOwner } from "./burn-uids.ts";
import { subnetNeuronRowsFromParts } from "./neuron-snapshot-read.ts";

interface NativeSnapshotPart {
  shard: string;
  payload: Uint8Array | null;
  uid: string | null;
  hotkey: string | null;
  coldkey: string | null;
}

/** One statement reads the same document/member snapshot. The existing subnet
 * endpoint parses document objects with last-key semantics; it does not use
 * the first-key SQL view projection. */
export function createPgNeuronSnapshotStore(
  runtime: Pick<PgStoreRuntime, "read">,
  decoder: ReturnType<typeof createSqliteDocumentDecoder>,
): NeuronSnapshotStore {
  return {
    async subnetRows(netuid, validatorsOnly) {
      const parts = await runtime.read.query<NativeSnapshotPart>(
        `SELECT shard::text AS shard,payload,NULL::text AS uid,NULL::text AS hotkey,NULL::text AS coldkey
         FROM app.neurons_documents WHERE netuid=$1 AND day=''
         UNION ALL
         SELECT shard::text,NULL::bytea,uid::text,hotkey,coldkey
         FROM app.neurons_members WHERE netuid=$1`,
        [netuid],
      );
      return subnetNeuronRowsFromParts(
        parts.map((part) => ({
          shard: Number(part.shard),
          payload: part.payload === null ? null : decoder.decode(part.payload),
          uid: part.uid === null ? null : Number(part.uid),
          hotkey: part.hotkey,
          coldkey: part.coldkey,
        })),
        validatorsOnly,
      );
    },
    // The owner's keys alone: the runtime withholds their UIDs' incentive
    // whatever MinerBurned reads (src/burn-uids.ts).
    async burnOwner(netuid) {
      const owner = await runtime.read.first<{
        owner_hotkey: string | null;
        owner_coldkey: string | null;
      }>(
        "SELECT owner_hotkey,owner_coldkey FROM app.subnet_ownership WHERE netuid=$1 ORDER BY captured_at DESC LIMIT 1",
        [netuid],
      );
      return burnOwner(owner?.owner_hotkey, owner?.owner_coldkey);
    },
  };
}
