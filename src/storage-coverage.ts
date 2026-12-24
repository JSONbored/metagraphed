// Whether the database holds everything the runtime declares.
//
// The runtime names each of its storage items in its own metadata, which the
// store keeps for every version. This lane takes the newest one and asks, for
// each item, where the database holds it, reading the rows rather than a list
// of intentions. An item no row vouches for is looked up on the chain: with
// no key there either, there is nothing to hold. Anything left is named in
// the verdict, so a runtime that adds a storage item this application does
// not read says so within the hour.
//
// Items kept once a subnet are compared subnet by subnet with the chain's own
// keys at the block the last pass read. Recent calls and events that were
// stored without their contents are named too: a runtime whose types the
// producer cannot decode shows there first.

import { gunzipSync } from "node:zlib";
import { chainRpcBatch, type ChainRpcOptions } from "./chain-rpc.ts";
import { chainBlockHash } from "./chain-rpc-read.ts";
import { withEmissionFailover } from "./emission-rpc.ts";
import {
  recordLaneVerdict,
  type LaneHealthDb,
  type LaneVerdict,
} from "./lane-health.ts";
import { recordOrNull } from "./read-store.ts";
import { readRuntimeMetadata } from "./runtime-metadata.ts";
import { bytesToHex, storageMapPrefix } from "./twox-storage-key.ts";

export const STORAGE_COVERAGE_LANE = "storage-coverage";
/** Blocks of calls and events read back: over an hour, the lane's cadence. */
export const COVERAGE_BLOCKS = 400;
const PALLET = "SubtensorModule";
/** A mechanism's storage index is `netuid + mechanism * 4096`. */
const MECHANISM_STRIDE = 4_096;
const KEYS_PER_PAGE = 1_000;
const CALLS_PER_BATCH = 50;
/** Names shown in a verdict; the count is always whole. */
const NAMES_SHOWN = 20;

export interface StorageCoverageStore {
  /** The newest runtime's metadata. */
  runtime(): Promise<{ spec_version: number; gzip: Uint8Array } | null>;
  /** `Pallet.Item` for each item the storage passes last read. */
  items(): Promise<string[]>;
  /** SubtensorModule items the census holds, in snake case. */
  fields(): Promise<string[]>;
  /** Each subnet's fields, and the block the last pass read them at. */
  subnets(): Promise<{
    block: number;
    fields: Map<number, Set<string>>;
  } | null>;
  /** Which of these tables hold a row. */
  filled(tables: readonly string[]): Promise<string[]>;
  /** Calls and events of the last `blocks` blocks stored without contents. */
  undecoded(blocks: number): Promise<string[]>;
}

/** Items a table of their own holds, by table. */
export const TYPED_ITEMS: Readonly<Record<string, readonly string[]>> = {
  "state.stake_shares": ["SubtensorModule.AlphaV2"],
  "state.delegate_takes": ["SubtensorModule.Delegates"],
  "state.childkey_takes": ["SubtensorModule.ChildkeyTake"],
  "state.child_keys": [
    "SubtensorModule.ChildKeys",
    "SubtensorModule.ParentKeys",
  ],
  "state.childkey_thresholds": [
    "SubtensorModule.ChildkeyThresholdChecks",
    "SubtensorModule.ChildkeyThresholdSuspended",
  ],
  "state.neuron_registrations": [
    "SubtensorModule.Keys",
    "SubtensorModule.Uids",
    "SubtensorModule.BlockAtRegistration",
  ],
  "state.metagraph_current": [
    "SubtensorModule.Active",
    "SubtensorModule.Consensus",
    "SubtensorModule.Dividends",
    "SubtensorModule.Emission",
    "SubtensorModule.Incentive",
    "SubtensorModule.LastUpdate",
    "SubtensorModule.ValidatorPermit",
    "SubtensorModule.ValidatorTrust",
  ],
  "state.hotkey_alpha_epochs": [
    "SubtensorModule.TotalHotkeyAlpha",
    "SubtensorModule.TotalHotkeySharesV2",
  ],
  "state.hotkey_owners": ["SubtensorModule.Owner"],
  "state.axons": ["SubtensorModule.Axons"],
  "state.prometheus": ["SubtensorModule.Prometheus"],
  "state.neuron_certificates": ["SubtensorModule.NeuronCertificates"],
  "state.weights": ["SubtensorModule.Weights"],
  "state.bond_epochs": ["SubtensorModule.Bonds"],
  "state.weight_commits": ["SubtensorModule.WeightCommits"],
  "state.epoch_weight_commits": [
    "SubtensorModule.CRV3WeightCommits",
    "SubtensorModule.CRV3WeightCommitsV2",
    "SubtensorModule.TimelockedWeightCommits",
  ],
  "state.stake_locks": ["SubtensorModule.Lock"],
  "state.hotkey_locks": [
    "SubtensorModule.HotkeyLock",
    "SubtensorModule.DecayingHotkeyLock",
  ],
  "state.decaying_locks": ["SubtensorModule.DecayingLock"],
  "state.identities": ["SubtensorModule.IdentitiesV2"],
  "state.evm_associations": ["SubtensorModule.AssociatedEvmAddress"],
  "state.balances": ["System.Account"],
  "state.commitments": [
    "Commitments.CommitmentOf",
    "Commitments.RevealedCommitments",
  ],
  "state.contract_codes": ["EVM.AccountCodes", "EVM.AccountCodesMetadata"],
  "state.contract_storage_changes": ["EVM.AccountStorages"],
  "market.pool_samples": [
    "Swap.BalancerAlphaReservoir",
    "Swap.BalancerTaoReservoir",
    "Swap.FeeRate",
    "Swap.ScrapReservoirAlpha",
    "Swap.SwapBalancer",
  ],
  "chain.blocks": [
    "Aura.CurrentSlot",
    "System.BlockHash",
    "System.Number",
    "System.ParentHash",
    "Timestamp.Now",
  ],
  "chain.events": ["System.EventCount", "System.EventTopics", "System.Events"],
  "chain.extrinsics": [
    "System.AllExtrinsicsLen",
    "System.ExtrinsicCount",
    "System.ExtrinsicData",
  ],
  "chain.evm_transactions": [
    "Ethereum.BlockHash",
    "Ethereum.CurrentBlock",
    "Ethereum.CurrentReceipts",
    "Ethereum.CurrentTransactionStatuses",
    "Ethereum.Pending",
  ],
};

/** Items left out on purpose, and why. */
export const NOT_KEPT: Readonly<Record<string, string>> = {
  "System.BlockWeight": "each call's own weight is in its outcome event",
  "System.Digest": "the block's author is kept, the seal is not",
  "System.ExecutionPhase": "cleared before the block ends",
  "System.InherentsApplied": "cleared before the block ends",
  "Timestamp.DidUpdate": "cleared before the block ends",
  "RandomnessCollectiveFlip.RandomMaterial": "the last 81 block hashes",
  "SubtensorModule.AlphaV2MapLastKey": "where the runtime's own sweep stands",
  "SubtensorModule.PendingBasketFlushCursor":
    "where the runtime's own sweep stands",
};

/** The census's spelling of a runtime name: `CRV3WeightCommits` is
 * `crv3_weight_commits`. */
export function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

const prefixOf = (item: string) => {
  const [pallet, name] = item.split(".");
  return bytesToHex(storageMapPrefix(pallet, name));
};

type Ask = (
  calls: { method: string; params: unknown[] }[],
) => Promise<unknown[]>;

/** First keys of each item, at a block or at the head. */
async function firstKeys(
  ask: Ask,
  items: readonly string[],
  count: number,
  hash?: string,
): Promise<string[][]> {
  const answers = await ask(
    items.map((item) => {
      const prefix = prefixOf(item);
      return {
        method: "state_getKeysPaged",
        params: [prefix, count, prefix, ...(hash ? [hash] : [])],
      };
    }),
  );
  return answers.map((keys) => {
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== "string"))
      throw new Error("state_getKeysPaged: response was not a key array");
    return keys as string[];
  });
}

/** Where a subnet's stored fields differ from the chain's keys: the item, and
 * the subnets one side holds and the other does not. */
async function subnetDifferences(
  store: StorageCoverageStore,
  ask: Ask,
  items: readonly string[],
) {
  const held = await store.subnets();
  if (!held) throw new Error("No subnet pass is stored");
  const [answer] = await ask([
    { method: "chain_getBlockHash", params: [held.block] },
  ]);
  const hash = chainBlockHash(answer, "chain_getBlockHash");
  const keys = await firstKeys(ask, items, KEYS_PER_PAGE, hash);
  const differences: string[] = [];
  items.forEach((item, position) => {
    if (keys[position].length === KEYS_PER_PAGE)
      throw new Error(`${item} has more keys than one read answers`);
    const name = snakeCase(item.slice(PALLET.length + 1));
    const chain = new Set<string>();
    for (const key of keys[position]) {
      // Whatever the hasher, a u16 key's own bytes come last.
      const tail = Buffer.from(key.slice(-4), "hex").readUInt16LE();
      const netuid = tail % MECHANISM_STRIDE;
      const mechanism = Math.floor(tail / MECHANISM_STRIDE);
      if (held.fields.has(netuid))
        chain.add(
          `${netuid}:${name}${mechanism ? `_mechanism_${mechanism}` : ""}`,
        );
    }
    const stored = new Set<string>();
    for (const [netuid, fields] of held.fields)
      for (const field of fields)
        if (field === name || field.startsWith(`${name}_mechanism_`))
          stored.add(`${netuid}:${field}`);
    const apart = [
      ...[...chain].filter((entry) => !stored.has(entry)),
      ...[...stored].filter((entry) => !chain.has(entry)),
    ];
    if (apart.length > 0)
      differences.push(
        `${item} on subnet ${[...new Set(apart.map((entry) => entry.split(":")[0]))].join(", ")}`,
      );
  });
  return { differences, subnets: held.fields.size };
}

const listed = (names: readonly string[]) =>
  names.slice(0, NAMES_SHOWN).join(", ") +
  (names.length > NAMES_SHOWN ? ` and ${names.length - NAMES_SHOWN} more` : "");

export async function compareStorageCoverage(
  store: StorageCoverageStore,
  ask: Ask,
): Promise<{ verdict: LaneVerdict; detail: string }> {
  const runtime = await store.runtime();
  if (!runtime) throw new Error("No runtime metadata is stored");
  const declared = readRuntimeMetadata(gunzipSync(runtime.gzip)).items;
  const storage = declared.filter((item) => item.kind === "storage");
  const names = storage.map((item) => `${item.pallet}.${item.name}`);
  // A plain subnet key, or a mechanism's index over one.
  const perSubnet = storage
    .filter(
      (item) =>
        item.pallet === PALLET &&
        / (NetUid|NetUidStorageIndex) -> /.test(` ${item.text}`),
    )
    .map((item) => `${item.pallet}.${item.name}`);

  const tables = Object.keys(TYPED_ITEMS);
  const [items, fields, filled, undecoded] = await Promise.all([
    store.items(),
    store.fields(),
    store.filled(tables),
    store.undecoded(COVERAGE_BLOCKS),
  ]);
  const held = new Set([
    ...items,
    ...filled.flatMap((table) => TYPED_ITEMS[table]),
  ]);
  const census = new Set(fields);
  const typed = new Set(Object.values(TYPED_ITEMS).flat());
  const subnetItems = perSubnet.filter((name) => !typed.has(name));
  const checked = new Set(subnetItems);
  const unproved = names.filter(
    (name) =>
      !held.has(name) &&
      !checked.has(name) &&
      !(name in NOT_KEPT) &&
      !(
        name.startsWith(`${PALLET}.`) &&
        census.has(snakeCase(name.slice(PALLET.length + 1)))
      ),
  );
  const present = await firstKeys(ask, unproved, 1);
  const missing = unproved.filter((_, index) => present[index].length > 0);

  // A pass can land between the two reads, so a difference is read again.
  let subnets = await subnetDifferences(store, ask, subnetItems);
  if (subnets.differences.length > 0)
    subnets = await subnetDifferences(store, ask, subnetItems);

  // An event that declares no field has no contents to keep.
  const empty = new Set(
    declared
      .filter((item) => item.kind === "event" && item.text === "()")
      .map((item) => `event ${item.pallet}.${item.name}`),
  );
  const unread = undecoded.filter((name) => !empty.has(name));

  const problems = [
    missing.length > 0 && `Not stored: ${listed(missing)}`,
    subnets.differences.length > 0 &&
      `Differs from the chain: ${listed(subnets.differences)}`,
    unread.length > 0 && `Stored without contents: ${listed(unread)}`,
  ].filter((problem) => problem !== false);
  const skipped = names.filter((name) => name in NOT_KEPT).length;
  const nothing = unproved.length - missing.length;
  const summary =
    `Spec ${runtime.spec_version}: ${names.length} storage items, ` +
    `${names.length - skipped - unproved.length} stored, ${nothing} empty on the chain, ` +
    `${skipped} left out, ${missing.length} missing; ` +
    `${subnetItems.length} per-subnet items on ${subnets.subnets} subnets, ` +
    `${subnets.differences.length} different`;
  return {
    verdict: problems.length > 0 ? "stale" : "ok",
    detail: [summary, ...problems].join(". "),
  };
}

export function selectedStorageCoverageStore(
  env: unknown,
): StorageCoverageStore | null {
  const bound = recordOrNull(env)?.STORAGE_COVERAGE_STORE;
  return bound === undefined ? null : (bound as StorageCoverageStore);
}

export async function runStorageCoverageWatchdog(
  db: LaneHealthDb | undefined,
  store: StorageCoverageStore | null,
  urls: readonly string[],
  options: ChainRpcOptions = {},
) {
  if (!db?.insert)
    throw new Error("Storage coverage verdict store unavailable");
  const settings = { timeoutMs: 20_000, ...options };
  const compare = async (url: string) => {
    if (!store) throw new Error("Storage coverage store unavailable");
    return compareStorageCoverage(store, async (calls) => {
      const results: unknown[] = [];
      for (let from = 0; from < calls.length; from += CALLS_PER_BATCH)
        for (const answer of await chainRpcBatch(
          url,
          calls.slice(from, from + CALLS_PER_BATCH),
          settings,
        )) {
          if (!answer.ok) throw new Error(answer.error);
          results.push(answer.result);
        }
      return results;
    });
  };
  // The verdict is public, so what a node or the database said stays out of
  // it; the lane fails with the original.
  let failure: unknown;
  const result = await withEmissionFailover(
    { urls },
    compare,
    "Storage coverage",
  ).catch((error: unknown) => {
    failure = error;
    return {
      verdict: "unknown" as const,
      detail: "Storage coverage could not be compared",
    };
  });
  const recorded = await recordLaneVerdict(
    db,
    {
      lane: STORAGE_COVERAGE_LANE,
      checked_at: Date.now(),
      age_ms: null,
      ...result,
    },
    { confirm: true },
  );
  if (!recorded)
    throw new Error("Storage coverage verdict was not acknowledged");
  if (failure !== undefined) throw failure;
  return result;
}
