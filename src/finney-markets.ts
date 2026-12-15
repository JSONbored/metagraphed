import type { SubtensorPinnedStorage } from "./subtensor-pinned-storage.ts";
import { MARKET_FIELDS } from "./finney-market-fields.ts";
import {
  bytesToHex,
  storageMapPrefix,
  u16LeBytes,
} from "./twox-storage-key.ts";

// The 506 storage layout is present in the upgrade block's post-state.
// The first coinbase executed by the new runtime comes one block later.
const FIRST_STATE = 9_729_425;
const SETTINGS = {
  shorting_enabled: "IsShortingEnabled",
  longing_enabled: "IsLongingEnabled",
  buy_longing_enabled: "IsBuyLongingEnabled",
  short_funding: "ShortFunding",
  total_positions: "TotalPositions",
  short_yield_multiplier: "ShortYieldPerRootProportion",
  long_yield_multiplier: "LongYieldPerRootProportion",
} as const;

function unsigned(raw: string, width: number) {
  if (raw.length !== 2 + width * 2 || !/^0x[0-9a-f]+$/i.test(raw)) {
    throw new Error("Invalid Finney market word");
  }
  let value = 0n;
  for (let i = raw.length - 2; i >= 2; i -= 2) {
    value = (value << 8n) + BigInt(parseInt(raw.slice(i, i + 2), 16));
  }
  return value;
}

// A ValueQuery default applies only to an explicit null at a supported
// block. readKeys rejects omitted entries before we decode any of them.
function flag(raw: string | null) {
  if (raw === null || raw === "0x00") return false;
  if (raw === "0x01") return true;
  throw new Error("Invalid Lending flag or funding variant");
}

async function lendingSettings(
  storage: Pick<SubtensorPinnedStorage, "readKeys">,
  hash: string,
) {
  const keys = Object.values(SETTINGS).map((item) =>
    bytesToHex(storageMapPrefix("Lending", item)),
  );
  const values = await storage.readKeys(keys, hash);
  const get = (name: keyof typeof SETTINGS) =>
    values.get(bytesToHex(storageMapPrefix("Lending", SETTINGS[name])))!;
  const count = (name: keyof typeof SETTINGS, fallback: number) => {
    const raw = get(name);
    return raw === null ? fallback : Number(unsigned(raw, 4));
  };
  return {
    shorting_enabled: flag(get("shorting_enabled")),
    longing_enabled: flag(get("longing_enabled")),
    buy_longing_enabled: flag(get("buy_longing_enabled")),
    short_funding: flag(get("short_funding")) ? "mint" : "lift",
    total_positions: count("total_positions", 0),
    short_yield_multiplier: count("short_yield_multiplier", 2),
    long_yield_multiplier: count("long_yield_multiplier", 2),
  };
}

export async function readFinneyMarkets(
  storage: Pick<SubtensorPinnedStorage, "readKeys" | "runtimeSpec">,
  block: number,
  hash: string,
  netuids: number[],
) {
  if (block < FIRST_STATE || (await storage.runtimeSpec(hash)) !== 506) {
    return null;
  }
  const lending = await lendingSettings(storage, hash);
  const fields = Object.entries(MARKET_FIELDS).map(([field, source]) => {
    const [pallet, item] = source.split(".");
    const prefix = bytesToHex(storageMapPrefix(pallet!, item!));
    const width = field === "basket_sell_rate_u64f64" ? 16 : 8;
    return { field, prefix, width };
  });
  const rows = new Map<number, Record<string, string>>();
  const ids = netuids.filter((id) => id !== 0);
  // Cap each query at 384 keys even as the directory grows.
  for (let start = 0; start < ids.length; start += 32) {
    const batch = ids.slice(start, start + 32).flatMap((id) => {
      const row: Record<string, string> = {};
      rows.set(id, row);
      const suffix = bytesToHex(u16LeBytes(id)).slice(2);
      return fields.map(({ field, prefix, width }) => ({
        row,
        field,
        width,
        key: prefix + suffix,
      }));
    });
    const values = await storage.readKeys(
      batch.map(({ key }) => key),
      hash,
    );
    for (const { row, field, width, key } of batch) {
      const raw = values.get(key)!;
      row[field] = raw === null ? "0" : unsigned(raw, width).toString();
    }
  }
  return { lending, rows };
}
