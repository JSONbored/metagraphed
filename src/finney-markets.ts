import type { SubtensorPinnedStorage } from "./subtensor-pinned-storage.ts";
import { MARKET_FIELDS } from "./finney-market-fields.ts";
import {
  bytesToHex,
  storageMapPrefix,
  u16LeBytes,
} from "./twox-storage-key.ts";

// Each reviewed runtime with the first block whose post-state it wrote. The
// 506 storage layout is present in the upgrade block's post-state; the first
// coinbase executed by a new runtime comes one block later.
//
// 508 to 602 are listed because every item read here was checked
// against them: the same Lending settings and per-subnet maps exist, with the
// same widths and field order, in Finney's metadata, and in its stored bytes at 600.
// What those upgrades added (root-collateral shorts, the pool liquidity tax,
// credited flow, locked buy-long collateral) lives in other items and is not
// read here. A runtime that is
// not listed is still refused.
const REVIEWED_STATES = [
  [9_729_425, 506],
  [9_730_747, 507],
  [9_737_440, 508],
  [9_750_433, 509],
  [9_751_811, 600],
  [9_773_892, 601],
  [9_781_144, 602],
] as const;
const SETTINGS = {
  shorting_enabled: "IsShortingEnabled",
  longing_enabled: "IsLongingEnabled",
  buy_longing_enabled: "IsBuyLongingEnabled",
  short_funding: "ShortFunding",
  total_positions: "TotalPositions",
  short_yield_multiplier: "ShortYieldPerRootProportion",
  long_yield_multiplier: "LongYieldPerRootProportion",
  short_params: "ShortParamsStore",
  long_params: "LongParamsStore",
  lending_params: "LendingParamsStore",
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

// SCALE encodes the three fixed-size groups in field order. The fallback
// bytes are the ValueQuery defaults of every reviewed runtime. A stored group replaces all of
// them, including any explicit zeros.
function lendingTerms(
  short: string | null,
  long: string | null,
  common: string | null,
) {
  const shorts = unsigned(short ?? "0x409c000064000000e0c40000", 12);
  const longs = unsigned(
    long ?? "0x1027000064000000e0c4000008070000204e0000",
    20,
  );
  const shared = unsigned(
    common ?? "0x00e40b540200000008070000f4010000204e000008070000",
    24,
  );
  const u32 = (group: bigint, index: number) =>
    Number((group >> BigInt(index * 32)) & 0xffff_ffffn);
  return {
    short_cover_bps: u32(shorts, 0),
    max_short_share_bps: u32(shorts, 1),
    max_short_duration_blocks: u32(shorts, 2),
    long_dump_cover_bps: u32(longs, 0),
    max_long_share_bps: u32(longs, 1),
    max_long_duration_blocks: u32(longs, 2),
    long_apr_bps: u32(longs, 3),
    long_rate_cap_bps: u32(longs, 4),
    min_notional_rao: (shared & 0xffff_ffff_ffff_ffffn).toString(),
    short_apr_bps: u32(shared, 2),
    deprecated_yield_margin_bps: u32(shared, 3),
    short_rate_cap_bps: u32(shared, 4),
    charge_interval_blocks: u32(shared, 5),
  };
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
    terms: lendingTerms(
      get("short_params"),
      get("long_params"),
      get("lending_params"),
    ),
  };
}

export async function readFinneyMarkets(
  storage: Pick<SubtensorPinnedStorage, "readKeys" | "runtimeSpec">,
  block: number,
  hash: string,
  netuids: number[],
) {
  let expectedSpec: number | null = null;
  for (const [first, spec] of REVIEWED_STATES) {
    if (block >= first) expectedSpec = spec;
  }
  if (expectedSpec === null) return null;
  if ((await storage.runtimeSpec(hash)) !== expectedSpec) return null;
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
