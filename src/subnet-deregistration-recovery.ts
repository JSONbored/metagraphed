import { chainRpc } from "./chain-rpc.ts";
import { withEmissionFailover } from "./emission-rpc.ts";
import { recordLaneVerdict } from "./lane-health.ts";
import { laneHealthStore } from "./lane-health-store.ts";
import {
  decodeLeUintNumber,
  decodeMovingPrice,
  ECONOMICS_STORAGE_MAPS,
  ECONOMICS_STORAGE_VALUES,
} from "./live-economics-refresh.ts";
import { selectedNativeWriteRunner } from "./native-producer-store.ts";
import {
  deregistrationDailyBinds,
  deregistrationDailyInsertSql,
  snapshotDateFor,
  SUBNET_DEREGISTRATION_DAILY_LANE,
} from "./subnet-deregistration-daily.ts";
import { DEREGISTRATION_HISTORY_FIRST_DAY } from "./subnet-deregistration-history.ts";
import {
  selectedSubnetStateStore,
  type DeregistrationClose,
} from "./subnet-state-store.ts";
import { createSubtensorPinnedStorage } from "./subtensor-pinned-storage.ts";

function integer(raw: string | null | undefined, width: number) {
  if (!raw || raw.length !== 2 + width * 2 || !/^0x[0-9a-fA-F]+$/.test(raw)) {
    throw new Error("Missing or malformed pruning input");
  }
  const value = decodeLeUintNumber(raw, width)!;
  if (!Number.isSafeInteger(value)) throw new Error("Invalid pruning input");
  return value;
}

// An archive retry starts over at the same close. A default is only safe
// for an explicitly absent moving price. The other inputs must be present.
async function sample(target: DeregistrationClose, url: string) {
  const { day, block, hash, registrations } = target;
  const timeoutMs = 5_000;
  const at = await chainRpc(url, "chain_getBlockHash", [block], { timeoutMs });
  if (at !== hash) throw new Error("Wrong historical block");
  const storage = createSubtensorPinnedStorage({ rpcUrl: url, timeoutMs });
  const ids = (await storage.activeNetuids(hash)).filter((id) => id !== 0);
  if (ids.length !== registrations.size)
    throw new Error("Incomplete historical membership");
  const period = await storage.readValue(
    ECONOMICS_STORAGE_VALUES.network_immunity_period,
    hash,
  );
  const immunity = integer(period, 8);
  const read = (key: string) => storage.readNetuidMap(key, hash, ids);
  const starts = await read(ECONOMICS_STORAGE_MAPS.network_registered_at);
  const mechanisms = await read(ECONOMICS_STORAGE_MAPS.subnet_mechanism);
  const prices = await read(ECONOMICS_STORAGE_MAPS.moving_price);
  return ids.map((netuid) => {
    const start = integer(starts.get(netuid), 8);
    if (start > block || registrations.get(netuid) !== start)
      throw new Error("Wrong historical registration");
    const mechanism = integer(mechanisms.get(netuid), 2);
    if (mechanism > 1) throw new Error("Unknown historical mechanism");
    const raw = prices.get(netuid);
    // readNetuidMap checks every response key. Preserve a ValueQuery
    // absence as null, distinct from a measured zero, for rank replay.
    const price = decodeMovingPrice(raw);
    if (raw !== undefined && price === null)
      throw new Error("Malformed historical price");
    return {
      netuid,
      snapshot_date: day,
      moving_price: price,
      registered_at_block: start,
      subnet_mechanism: mechanism,
      network_immunity_period: immunity,
      pinned_block: block,
      // Backfilling an old block must not refresh today's capture monitor.
      captured_at: target.producedAt,
    };
  });
}

// Recover one missing UTC close per heartbeat. The daily rows themselves
// are the checkpoint. A plain atomic insert refuses a racing capture.
export async function recoverDeregistrationClose(
  env: unknown,
  urls: readonly string[],
) {
  const now = Date.now();
  const run = async () => {
    const store = selectedSubnetStateStore(env);
    const sql = selectedNativeWriteRunner(
      env,
      SUBNET_DEREGISTRATION_DAILY_LANE,
    );
    if (!store?.missingDeregistrationClose || !sql)
      throw new Error("Historical capture store unavailable");
    const target = await store.missingDeregistrationClose(
      DEREGISTRATION_HISTORY_FIRST_DAY,
      snapshotDateFor(now),
    );
    if (!target) return "No missing daily captures";
    const rows = await withEmissionFailover(
      { urls },
      (url) => sample(target, url),
      "Historical pruning inputs",
    );
    await sql.unsafe(
      deregistrationDailyInsertSql(rows.length),
      deregistrationDailyBinds(rows),
    );
    return `${target.day} at ${target.block}, ${rows.length} registrations`;
  };
  const result = await run().then(
    (detail) => ({ verdict: "ok" as const, detail }),
    () => ({
      verdict: "stale" as const,
      detail: "Historical close unconfirmed, retrying on the next pass",
    }),
  );
  const recorded = await recordLaneVerdict(
    laneHealthStore(env),
    {
      lane: "subnet-deregistration-recovery",
      checked_at: now,
      age_ms: null,
      ...result,
    },
    { confirm: true },
  );
  if (!recorded) throw new Error("Missing historical capture verdict");
  return result;
}
