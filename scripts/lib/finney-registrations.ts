import assert from "node:assert/strict";
import {
  ECONOMICS_STORAGE_MAPS,
  LIVE_ECONOMICS_DEFAULT_RPC_URL,
} from "../../src/live-economics-refresh.ts";
import { decodeLeU64 } from "../../src/network-parameters.ts";
import { createSubtensorPinnedStorage } from "../../src/subtensor-pinned-storage.ts";
import { catalogIndex } from "./finney-catalog.ts";

type Pin = { blockNumber: number; blockHash: string };
type Row = Record<string, unknown>;

// The scheduled comparison and the independent acceptance walk must read
// membership and registration heights at exactly the same hash.
export async function finneyRegistrations(
  pin?: Pin,
  archive = createSubtensorPinnedStorage({
    rpcUrl: LIVE_ECONOMICS_DEFAULT_RPC_URL,
  }),
) {
  const { blockHash, blockNumber } = pin ?? (await archive.pinHead(true));
  assert(/^0x[0-9a-f]{64}$/i.test(blockHash), "Invalid Finney block hash");
  assert(Number.isSafeInteger(blockNumber) && blockNumber > 0);
  const active = await archive.activeNetuids(blockHash);
  const registrations = await archive.readNetuidMap(
    ECONOMICS_STORAGE_MAPS.network_registered_at,
    blockHash,
    active,
  );
  const heights = new Map<number, number>();
  for (const id of active) {
    const raw = registrations.get(id);
    const block = raw === undefined && id === 0 ? 0n : decodeLeU64(raw);
    assert(
      block !== null &&
        block <= blockNumber &&
        (id === 0 ? block === 0n : block > 0n),
      `Invalid NetworkRegisteredAt SN${id}`,
    );
    heights.set(id, Number(block));
  }
  return { blockNumber, blockHash, active, registrations, heights };
}

export function directoryHeights(data: Row) {
  const index = catalogIndex(data);
  assert(index.has(0), "Directory missing root");
  const heights = new Map<number, number>();
  for (const [id, row] of index) {
    const block = row.registered_at_block;
    assert(
      id <= 65535 &&
        typeof block === "number" &&
        Number.isSafeInteger(block) &&
        (id === 0 ? block === 0 : block > 0),
      `Invalid directory registration SN${id}`,
    );
    heights.set(id, block);
  }
  return heights;
}

export async function liveDirectory() {
  const res = await fetch("https://api.metagraph.sh/api/v1/subnets", {
    signal: AbortSignal.timeout(30_000),
  });
  assert(res.ok && !res.headers.has("x-metagraph-degraded"), "REST declined");
  const body = (await res.json()) as { ok: boolean; data: Row };
  assert.equal(body.ok, true);
  return directoryHeights(body.data);
}

export function registrationChanges(
  directory: ReadonlyMap<number, number>,
  { heights }: { heights: ReadonlyMap<number, number> },
) {
  const remaining = new Set(directory.keys());
  const changed: number[] = [];
  for (const [id, block] of heights) {
    remaining.delete(id);
    if (directory.get(id) !== block) changed.push(id);
  }
  return [...changed, ...remaining];
}
