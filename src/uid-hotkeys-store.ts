// The UID-holder seam: which hotkey held a subnet UID at a block, from the
// state schema's registrations (migration 0070, src/db/state-uid-hotkeys.ts).
// A WeightsSet event names its setter by (subnet, uid) alone, so the weight
// setter leaderboards resolve each pair's hotkey here. Same discipline as the
// other native seams: a key ABSENT from the env means "no store", and a key
// present with the wrong shape is a configuration error worth throwing on.

/** One (subnet, uid) to resolve, at the block its setter last set weights. */
export interface UidAtBlock {
  netuid: number;
  uid: number;
  block: number;
}

export interface UidHotkeysStore {
  /** Each pair's holder as SS58, keyed `${netuid}:${uid}`; a pair whose holder
   * at that block the registrations do not record is absent. */
  hotkeysAt(pairs: readonly UidAtBlock[]): Promise<Map<string, string>>;
}

export const uidKey = (netuid: number, uid: number) => `${netuid}:${uid}`;

export function selectedUidHotkeysStore(env: unknown): UidHotkeysStore | null {
  if (!env || typeof env !== "object" || !("UID_HOTKEYS_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).UID_HOTKEYS_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).hotkeysAt !== "function"
  )
    throw new TypeError("Invalid native UID hotkeys store");
  return store as UidHotkeysStore;
}

type Row = Record<string, unknown>;

const wholeNumber = (value: unknown): number | null => {
  if (
    typeof value !== "number" &&
    typeof value !== "bigint" &&
    typeof value !== "string"
  )
    return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

/**
 * The weight-setter rows with each pair's hotkey, the UID's holder at the
 * block of its last set, and without that block, which is the resolution's
 * input and not the leaderboard's.
 *
 * A WeightsSet event carries [netuid, uid] and no hotkey, so the rows had no
 * hotkey to publish and every setter served `hotkey: null`. A row with no
 * block (the event-table reader's, which the chain core's spans replace), a
 * pair the registrations do not cover, and every row when the store fails
 * keep no hotkey: the failure is logged, and the counts still publish, since
 * they are measured whether or not the name resolves.
 */
export async function withSetterHotkeys(
  store: UidHotkeysStore | null,
  rows: readonly Row[],
): Promise<Row[]> {
  const bare = rows.map(({ last_block: _block, ...row }) => row);
  if (!store) return bare;
  const pairs: UidAtBlock[] = [];
  for (const row of rows) {
    const netuid = wholeNumber(row.netuid);
    const uid = wholeNumber(row.uid);
    const block = wholeNumber(row.last_block);
    if (netuid !== null && uid !== null && block !== null)
      pairs.push({ netuid, uid, block });
  }
  if (pairs.length === 0) return bare;
  let found: Map<string, string>;
  try {
    found = await store.hotkeysAt(pairs);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "weight-setter-hotkeys-unresolved",
        pairs: pairs.length,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return bare;
  }
  return bare.map((row) => {
    const netuid = wholeNumber(row.netuid);
    const uid = wholeNumber(row.uid);
    const hotkey =
      netuid !== null && uid !== null ? found.get(uidKey(netuid, uid)) : null;
    return hotkey ? { ...row, hotkey } : row;
  });
}
