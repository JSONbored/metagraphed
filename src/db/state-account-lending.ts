import type {
  AccountLendingRead,
  AccountLendingStore,
} from "../account-lending-store.ts";
import { accountIdFromSs58, isFinneySs58Address } from "../finney-ss58.ts";
import { encodeAccountId32 } from "../ss58.ts";
import { u64TextOrNull } from "../subnet-alpha-dividends.ts";
import { u128TextOrNull } from "../subnet-gamma.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

const ITEMS = [
  "ShortRootCollateral",
  "RootStakeLockedTotal",
  "ShortFlowOpened",
  "LongFlowOpened",
] as const;
const ROW_CAP = 4096;

interface StorageRow {
  item: (typeof ITEMS)[number];
  block: string;
  netuid: number | null;
  hotkey: string | null;
  value: string | null;
}

// A map advances on its first chunk. Only the completed observation makes
// all four maps comparable. Preserve an empty map with a left join. The GIN
// predicate includes both roles, so require the coldkey in the first slot.
const READ_SQL =
  "SELECT i.item, i.block_number::text AS block, v.netuid, " +
  "'0x' || encode(v.accounts[2], 'hex') AS hotkey, v.value::text AS value " +
  "FROM storage_items i JOIN observations o ON o.family = 'storage_values' " +
  "AND i.block_number = o.block_number " +
  "LEFT JOIN storage_values v ON v.item = i.id AND v.valid_to IS NULL " +
  "AND v.accounts @> ARRAY[decode(?, 'hex')] AND v.accounts[1] = decode(?, 'hex') " +
  `WHERE i.pallet = 'Lending' AND i.item IN ('${ITEMS.join("', '")}') ` +
  `ORDER BY v.netuid, i.item, v.accounts[2] LIMIT ${ROW_CAP + 1}`;

function account(value: unknown): string {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/.test(value))
    throw new TypeError("Invalid lending hotkey");
  return encodeAccountId32(Buffer.from(value.slice(2), "hex"))!;
}

function amount(value: unknown): string {
  const rao = u64TextOrNull(value);
  if (rao === null) throw new TypeError("Invalid lending collateral");
  return rao;
}

type Clock = AccountLendingRead["flow_clocks"][number];

function decode(rows: StorageRow[]): AccountLendingRead | null {
  // A truncated reading could hide a clock or understate the totals.
  if (rows.length > ROW_CAP) return null;
  const items = new Set(rows.map((row) => row.item));
  if (!ITEMS.every((item) => items.has(item))) return null;
  const block = Number(rows[0].block);
  if (!Number.isSafeInteger(block) || block < 0)
    throw new TypeError("Invalid lending observation");
  const collateral: AccountLendingRead["short_root_collateral"] = [];
  const totals: AccountLendingRead["root_stake_locked_totals"] = [];
  const clocks = new Map<number, Clock>();
  const byHotkey = new Map<string, bigint>();
  const keys = new Set<string>();
  for (const row of rows) {
    if (Number(row.block) !== block) return null;
    if (row.value === null) continue;
    const value = JSON.parse(row.value);
    const key = row.item === "RootStakeLockedTotal" ? row.hotkey : row.netuid;
    const id = `${row.item}:${key}`;
    if (keys.has(id)) throw new TypeError("Duplicate lending entry");
    keys.add(id);

    if (row.item === "RootStakeLockedTotal") {
      totals.push({ hotkey: account(row.hotkey), locked_rao: amount(value) });
      continue;
    }
    const { netuid } = row;
    if (
      netuid === null ||
      !Number.isInteger(netuid) ||
      netuid < 0 ||
      netuid > 65535
    )
      throw new TypeError("Invalid lending subnet");
    if (row.item === "ShortRootCollateral") {
      const hotkey = account(value?.hotkey);
      const locked_rao = amount(value.locked);
      collateral.push({ netuid, hotkey, locked_rao });
      byHotkey.set(hotkey, (byHotkey.get(hotkey) ?? 0n) + BigInt(locked_rao));
      continue;
    }

    // U64F64 is a named composite. Preserve all 128 bits, including zero.
    const bits = u128TextOrNull(value?.bits);
    if (bits === null) throw new TypeError("Invalid lending flow clock");
    const clock = clocks.get(netuid) ?? {
      netuid,
      short_opened_u64f64_bits: null,
      long_opened_u64f64_bits: null,
    };
    if (row.item === "ShortFlowOpened") clock.short_opened_u64f64_bits = bits;
    else clock.long_opened_u64f64_bits = bits;
    clocks.set(netuid, clock);
  }

  // RootStakeLockedTotal is a ValueQuery. A missing key means zero only
  // after verifying that the pass read the entire map.
  for (const { hotkey, locked_rao } of totals) {
    if ((byHotkey.get(hotkey) ?? 0n) !== BigInt(locked_rao)) return null;
    byHotkey.delete(hotkey);
  }
  if ([...byHotkey.values()].some((sum) => sum !== 0n)) return null;
  return {
    block_number: block,
    short_root_collateral: collateral,
    root_stake_locked_totals: totals,
    flow_clocks: [...clocks.values()],
  };
}

export function createStateAccountLendingStore(
  state: Query,
): AccountLendingStore {
  return Object.freeze({
    async read(coldkey: string) {
      if (!isFinneySs58Address(coldkey))
        throw new TypeError("Invalid native lending coldkey");
      const hex = Buffer.from(accountIdFromSs58(coldkey)!).toString("hex");
      return decode(await state.query<StorageRow>(READ_SQL, [hex, hex]));
    },
  });
}
