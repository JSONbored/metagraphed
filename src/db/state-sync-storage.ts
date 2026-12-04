// The state-sync writer's families for every storage item no other family
// holds (migration 0077): each item's entries as validity ranges in
// state.storage_values, named by state.storage_items, and System.Account's
// nonce, reference counts and flags in state.account_info. The walk, its
// lock and its observation are src/db/state-sync.ts's; these land a chunk's
// rows, and close what a completed pass no longer reads.

import type { z } from "zod";
import type {
  AccountInfoSyncSchema,
  GammaDepositSeedSyncSchema,
  StorageValuesSyncSchema,
} from "../../schemas-src/state-sync.ts";
import type { StateSyncQuery } from "../state-sync-store.ts";
import {
  add,
  applyRanges,
  type Applied,
  countOf,
  type Counted,
  distinct,
  key,
  keyIn,
  keyScope,
  NONE,
} from "./state-sync-sql.ts";

/** Whether a storage key lies in a chunk's [from, to): lowercase hex orders
 * as the bytes it spells. */
const storageKeyIn =
  (range: { from: string | null; to: string | null }) => (value: string) =>
    (range.from === null || value >= range.from) &&
    (range.to === null || value < range.to);

/** The item's dimension id, recording that this pass read it whole. */
async function itemId(
  tx: StateSyncQuery,
  body: z.infer<typeof StorageValuesSyncSchema>,
): Promise<number> {
  const [row] = await tx.query<{ id: number }>(
    "INSERT INTO storage_items (id, pallet, item, block_number, entries) " +
      "VALUES ((SELECT coalesce(max(id), 0) + 1 FROM storage_items), ?, ?, ?, ?) " +
      "ON CONFLICT (pallet, item) DO UPDATE SET block_number = EXCLUDED.block_number, " +
      "entries = EXCLUDED.entries RETURNING id",
    [body.pallet, body.item, body.block_number, body.total],
  );
  return Number(row.id);
}

export async function writeStorageValues(
  tx: StateSyncQuery,
  body: z.infer<typeof StorageValuesSyncSchema>,
): Promise<Applied> {
  const inRange = storageKeyIn(body.range);
  distinct(
    `${body.family} ${body.pallet}.${body.item}`,
    body.entries.map((entry) => entry.key),
    (index) => inRange(body.entries[index].key),
  );
  const item = await itemId(tx, body);
  return add(
    NONE,
    await applyRanges(
      tx,
      {
        table: "storage_values",
        record:
          "item smallint, key text, netuid integer, accounts jsonb, key_parts jsonb, value jsonb",
        keys: [
          ["item", "r.item"],
          ["key", key("key")],
        ],
        values: [["value", "r.value"]],
        // Derived from the key: written when a row opens, never compared.
        extra: [
          ["netuid", "r.netuid"],
          [
            "accounts",
            "ARRAY(SELECT decode(substr(e.v, 3), 'hex') FROM " +
              "jsonb_array_elements_text(r.accounts) WITH ORDINALITY AS e(v, o) ORDER BY e.o)",
          ],
          ["key_parts", "r.key_parts"],
        ],
        scope:
          "t.item = ?::smallint " +
          "AND (?::text IS NULL OR t.key >= decode(substr(?::text, 3), 'hex')) " +
          "AND (?::text IS NULL OR t.key < decode(substr(?::text, 3), 'hex'))",
        scopeValues: [
          item,
          body.range.from,
          body.range.from,
          body.range.to,
          body.range.to,
        ],
      },
      body.entries.map((entry) => ({ ...entry, item })),
      body.block_number,
    ),
  );
}

/** Once a pass has landed whole, an item it did not read is no longer in
 * the runtime: its entries close at the pass's block. */
export async function finishStorageValues(
  tx: StateSyncQuery,
  block: number,
): Promise<Applied> {
  const closed = await tx.query<Counted>(
    "WITH closed AS (UPDATE storage_values t SET valid_to = ? " +
      "WHERE t.valid_to IS NULL AND t.valid_from < ? AND t.item IN " +
      "(SELECT id FROM storage_items WHERE block_number < ?) RETURNING 1) " +
      "SELECT count(*)::integer AS n FROM closed",
    [block, block, block],
  );
  return add(NONE, { closed: countOf(closed) });
}

export async function writeAccountInfo(
  tx: StateSyncQuery,
  body: z.infer<typeof AccountInfoSyncSchema>,
): Promise<Applied> {
  const inRange = keyIn(body.range);
  distinct(
    body.family,
    body.rows.map((row) => row.account),
    (index) => inRange(body.rows[index].account),
  );
  return add(
    NONE,
    await applyRanges(
      tx,
      {
        table: "account_info",
        record:
          "account text, nonce bigint, consumers bigint, providers bigint, " +
          "sufficients bigint, flags text",
        keys: [["account", key("account")]],
        values: [
          ["nonce", "r.nonce"],
          ["consumers", "r.consumers"],
          ["providers", "r.providers"],
          ["sufficients", "r.sufficients"],
          ["flags", "r.flags::numeric"],
        ],
        ...keyScope("account", body.range),
      },
      body.rows,
      body.block_number,
    ),
  );
}

/** GammaDeposits at spec 498's first block, the deposit history's starting
 * state (migration 0116). The schema admits that block alone, and the walk
 * records the pass once, so the rows are inserted and never closed. */
export async function writeGammaDepositSeed(
  tx: StateSyncQuery,
  body: z.infer<typeof GammaDepositSeedSyncSchema>,
): Promise<Applied> {
  distinct(
    body.family,
    body.rows.map((row) => `${row.netuid}:${row.hotkey}`),
    () => true,
  );
  const written = await tx.query<Counted>(
    "WITH written AS (INSERT INTO gamma_deposit_seed (netuid, hotkey, coldkey, balance) " +
      `SELECT r.netuid, ${key("hotkey")}, ${key("coldkey")}, r.balance::numeric ` +
      "FROM jsonb_to_recordset(?::jsonb) AS r(netuid integer, hotkey text, coldkey text, balance text) " +
      "ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM written",
    [JSON.stringify(body.rows)],
  );
  return add(NONE, { written: countOf(written) });
}
