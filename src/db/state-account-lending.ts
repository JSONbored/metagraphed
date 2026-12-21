import type {
  AccountLendingRead,
  AccountLendingStore,
  AccountPositionsRead,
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
const POSITION_ITEMS = [
  "Positions",
  "LongPositions",
  "BuyLongPositions",
  "HolderPositions",
] as const;
const ROW_CAP = 4096;

interface StorageRow {
  item: (typeof ITEMS)[number] | (typeof POSITION_ITEMS)[number];
  block: string;
  netuid: number | null;
  hotkey: string | null;
  value: string | null;
}

// A map advances on its first chunk. Only the completed observation makes
// the maps comparable. Preserve an empty map with a left join. The GIN
// predicate includes both roles, so require the coldkey in the first slot.
const readSql = (items: readonly string[]) =>
  "SELECT i.item, i.block_number::text AS block, v.netuid, " +
  "'0x' || encode(v.accounts[2], 'hex') AS hotkey, v.value::text AS value " +
  "FROM storage_items i JOIN observations o ON o.family = 'storage_values' " +
  "AND i.block_number = o.block_number " +
  "LEFT JOIN storage_values v ON v.item = i.id AND v.valid_to IS NULL " +
  "AND v.accounts @> ARRAY[decode(?, 'hex')] AND v.accounts[1] = decode(?, 'hex') " +
  `WHERE i.pallet = 'Lending' AND i.item IN ('${items.join("', '")}') ` +
  `ORDER BY v.netuid, i.item, v.accounts[2] LIMIT ${ROW_CAP + 1}`;

const READ_SQL = readSql(ITEMS);
const CARD_SQL = readSql([...ITEMS, ...POSITION_ITEMS]);

function account(value: unknown): string {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/.test(value))
    throw new TypeError("Invalid lending hotkey");
  return encodeAccountId32(Buffer.from(value.slice(2), "hex"))!;
}

function amount(value: unknown): string {
  const rao = u64TextOrNull(value);
  if (rao === null) throw new TypeError("Invalid lending amount");
  return rao;
}

type Clock = AccountLendingRead["flow_clocks"][number];

function completed(
  rows: StorageRow[],
  required: readonly string[],
): number | null {
  // A truncated reading could hide a position or understate the totals.
  if (rows.length > ROW_CAP) return null;
  const items = new Set<string>(rows.map((row) => row.item));
  if (!required.every((item) => items.has(item))) return null;
  const block = Number(rows[0].block);
  if (!Number.isSafeInteger(block) || block < 0)
    throw new TypeError("Invalid lending observation");
  if (rows.some((row) => Number(row.block) !== block)) return null;
  return block;
}

function decode(rows: StorageRow[]): AccountLendingRead | null {
  const block = completed(rows, ITEMS);
  if (block === null) return null;
  const collateral: AccountLendingRead["short_root_collateral"] = [];
  const totals: AccountLendingRead["root_stake_locked_totals"] = [];
  const clocks = new Map<number, Clock>();
  const byHotkey = new Map<string, bigint>();
  const keys = new Set<string>();
  for (const row of rows) {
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

// The storage projection unwraps singleton composites, including a vector
// holding just one (Side, NetUid) pair. A missing ValueQuery key means [].
function holderIndex(value: unknown): Set<string> {
  if (!Array.isArray(value)) throw new TypeError("Invalid holder index");
  const entries = typeof value[0] === "string" ? [value] : value;
  const index = new Set<string>();
  for (const pair of entries) {
    if (!Array.isArray(pair) || pair.length !== 2)
      throw new TypeError("Invalid holder entry");
    const [side, netuid] = pair;
    if (typeof side !== "string" || u64TextOrNull(netuid) === null)
      throw new TypeError("Invalid holder key");
    const key = side + ":" + netuid;
    if (index.has(key)) throw new TypeError("Repeated holder key");
    index.add(key);
  }
  return index;
}

function positionBlock(value: unknown): number {
  const block = Number(amount(value));
  if (block > 0xffff_ffff) throw new TypeError("Invalid position block");
  return block;
}

function positions(rows: StorageRow[]): AccountPositionsRead | null {
  const block = completed(rows, POSITION_ITEMS);
  if (block === null) return null;
  const holders = rows.filter((row) => row.item === "HolderPositions");
  if (holders.length !== 1) return null;
  const index = holderIndex(JSON.parse(holders[0].value ?? "[]"));
  const result: AccountPositionsRead = {
    block_number: block,
    shorts: [],
    longs: [],
    buy_longs: [],
  };
  for (const { item, netuid, value } of rows) {
    if (item === "HolderPositions" || value === null) continue;
    if (
      netuid === null ||
      !Number.isInteger(netuid) ||
      netuid < 1 ||
      netuid > 65535
    )
      return null;
    const side =
      item === "Positions"
        ? "Short"
        : item === "LongPositions"
          ? "Long"
          : "BuyLong";
    if (!index.delete(side + ":" + netuid)) return null;
    const raw = JSON.parse(value);
    const common = {
      netuid,
      opened_at_block: positionBlock(raw.opened_at),
      charge_by_block: positionBlock(raw.charge_by),
      lifted_tao_rao: amount(raw.lifted_tao),
    };
    if (
      common.opened_at_block > block ||
      common.charge_by_block < common.opened_at_block
    )
      return null;
    if (side === "Short") {
      if (raw.kind !== "Lift" && raw.kind !== "Mint") return null;
      result.shorts.push({
        ...common,
        funding: raw.kind === "Lift" ? "lift" : "mint",
        owed_alpha_rao: amount(raw.q),
        proceeds_tao_rao: amount(raw.proceeds),
        collateral_tao_rao: amount(raw.collateral),
        interest_base_tao_rao:
          raw.interest_base === "None" ? null : amount(raw.interest_base.Some),
      });
    } else {
      const longs = side === "Long" ? result.longs : result.buy_longs;
      longs.push({
        ...common,
        hotkey: account(raw.hotkey),
        lifted_alpha_rao: amount(raw.lifted_alpha),
        collateral_alpha_rao: amount(raw.collateral),
      });
    }
  }
  return index.size === 0 ? result : null;
}

function observation<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    console.error("account lending observation failed:", error);
    return null;
  }
}

export function createStateAccountLendingStore(
  state: Query,
): AccountLendingStore {
  function readRows(coldkey: string, sql: string) {
    if (!isFinneySs58Address(coldkey))
      throw new TypeError("Invalid native lending coldkey");
    const hex = Buffer.from(accountIdFromSs58(coldkey)!).toString("hex");
    return state.query<StorageRow>(sql, [hex, hex]);
  }
  return Object.freeze({
    async read(coldkey: string) {
      return decode(await readRows(coldkey, READ_SQL));
    },
    async readCard(coldkey: string) {
      const rows = await readRows(coldkey, CARD_SQL);
      if (rows.length > ROW_CAP)
        return { lending: null, lending_positions: null };
      const keys = new Set<string>(POSITION_ITEMS);
      return {
        lending: observation(() =>
          decode(rows.filter((row) => !keys.has(row.item))),
        ),
        lending_positions: observation(() =>
          positions(rows.filter((row) => keys.has(row.item))),
        ),
      };
    },
  });
}
