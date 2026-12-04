// One storage read pinned to the finalized head (#13609).
//
// An unpinned `state_getStorage` answers at whatever block the endpoint's best
// head is, so a value that moves every block (Burn) or with every registration
// (RAORecycledForRegistration) cannot be attributed to a block, and a reader
// comparing it against the chain cannot tell a wrong value from a newer one.
// This takes `chain_getFinalizedHead`, that block's header for its number, and
// the storage at that hash, under one deadline, and returns the three together.
// A pin that cannot be established returns null, so a caller serves null rather
// than an unattributed value.
//
// The pin (head and number) is shared. Concurrent readers wait on one lookup,
// and a pin that succeeded is reused for PIN_REUSE_MS, so a burst of reads costs
// the public endpoint one storage call each rather than three. Measured
// 2026-12-04: a parity pass across 132 subnets read /burn and /recycled about
// eight at a time; entrypoint-finney dropped 3 of 40 concurrent calls in a probe,
// and with three calls a read, 12 /recycled and 6 /burn reads served null.
// Reuse never makes a value unattributed: the storage is read at the pinned
// hash, and the payload names that block, which is at most one finalized block
// behind the newest. A failed lookup is never reused, so the next reader asks
// again.

import { chainRpcResult } from "./chain-rpc.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";

const BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;

/** How long a successful pin is reused: a third of Finney's 12 s block. */
export const PIN_REUSE_MS = 4_000;

/** A header's block number: a "0x"-prefixed hex string, as Substrate's
 * `chain_getHeader` returns it, or null for anything else. */
function headerNumber(header: unknown): number | null {
  const number =
    header && typeof header === "object"
      ? (header as { number?: unknown }).number
      : null;
  if (typeof number !== "string" || !/^0x[0-9a-fA-F]{1,13}$/.test(number))
    return null;
  return Number.parseInt(number.slice(2), 16);
}

/** `undefined` for a non-ok call; the decoded result otherwise. */
async function call(
  url: string,
  method: string,
  params: unknown[],
  signal: AbortSignal,
): Promise<unknown> {
  const rpcResp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return rpcResp.ok ? chainRpcResult(await rpcResp.json()) : undefined;
}

interface Pin {
  blockNumber: number;
  blockHash: string;
}

/** Each endpoint's newest pin lookup: in flight, or succeeded at `at`. */
const pins = new Map<string, { at: number; pin: Promise<Pin | null> }>();

registerModuleStateReset("src/finalized-storage.ts", () => {
  pins.clear();
});

/** Drop every held pin, so the next read looks the head up again. Exported for
 * tests whose stubs answer a different head per test. */
export function resetFinalizedPins(): void {
  pins.clear();
}

/**
 * The endpoint's finalized head and its number. A lookup still in flight, or
 * one that succeeded less than PIN_REUSE_MS ago, is shared; anything else
 * starts a new one under its own `timeoutMs` deadline, which ends no later
 * than the caller's, since the caller's deadline started first.
 */
function finalizedPin(url: string, timeoutMs: number): Promise<Pin | null> {
  const now = Date.now();
  const held = pins.get(url);
  if (held && now - held.at < PIN_REUSE_MS) return held.pin;
  const signal = AbortSignal.timeout(timeoutMs);
  const pin = (async (): Promise<Pin | null> => {
    const blockHash = await call(url, "chain_getFinalizedHead", [], signal);
    if (typeof blockHash !== "string" || !BLOCK_HASH.test(blockHash))
      return null;
    const blockNumber = headerNumber(
      await call(url, "chain_getHeader", [blockHash], signal),
    );
    return blockNumber === null ? null : { blockNumber, blockHash };
  })();
  const entry = { at: now, pin };
  pins.set(url, entry);
  const forget = () => {
    if (pins.get(url) === entry) pins.delete(url);
  };
  // A failed lookup is not reused; the readers sharing it see its failure.
  pin.then((value) => {
    if (value === null) forget();
  }, forget);
  return pin;
}

export interface FinalizedStorage {
  /** The storage call's decoded result: the SCALE hex, or null when unset. */
  raw: unknown;
  blockNumber: number;
  blockHash: string;
}

/**
 * Read `storageKey` at the finalized head. Null when the head, its header or
 * the storage call fails or answers malformed; throws only what `fetch` throws
 * (a network failure or the deadline), which callers already catch.
 */
export async function readAtFinalizedHead(
  url: string,
  storageKey: string,
  timeoutMs: number,
): Promise<FinalizedStorage | null> {
  const signal = AbortSignal.timeout(timeoutMs);
  const pin = await finalizedPin(url, timeoutMs);
  if (pin === null) return null;
  const raw = await call(
    url,
    "state_getStorage",
    [storageKey, pin.blockHash],
    signal,
  );
  return raw === undefined ? null : { raw, ...pin };
}
