// The emission-gate chain sampler, run by the application's 10-minute cron.
// The cadence belongs with the rest of the lane -- the persistence route, the
// store state and the differs live in the same application, so a third-party
// trigger hop would buy nothing but a failure mode.
//
// Everything here is chain I/O and assembly. All "what counts as a change"
// judgement stays in src/emission-gate-history.ts and
// src/emission-flow-monitor.ts, unit-tested without a chain; this module's
// contract is to hand the sync route one complete observation.
//
// The extraction is verbatim on the parts that already bit once:
//   - state_getKeysPaged REQUIRES params[2] to be OMITTED, not null (a null
//     makes the RPC proxy 400) -- hence the conditional spread.
//   - TotalIssuance is a u64, NOT a u128 like the three gate parameters;
//     decodeLeU128 rejects its 16-hex value and the halving count silently
//     read as "unknown" on the first live run.
//   - An ABSENT enablement key means ENABLED; only present keys are claimed
//     either way.

import {
  EMISSION_BAR_QUANTILE_STORAGE_KEY,
  EMISSION_GATE_BAR_STORAGE_KEY,
  EMISSION_GATE_EXPONENT_STORAGE_KEY,
  TOTAL_ISSUANCE_STORAGE_KEY,
  decodeLeU16,
  decodeLeU128,
  decodeLeU64,
  u64f64U128ToFloat,
} from "./network-parameters.ts";
import {
  FLOW_PARAM_ITEMS,
  decodeSubnetEmaTaoFlow,
  type FlowParamItem,
  type FlowParamObservation,
} from "./emission-flow-monitor.ts";
import {
  EMISSION_BAR_RANK_KEY,
  PRICE_GATE_ENABLED_KEY,
  FLOW_GATE_ENABLED_KEY,
  FLOW_PRICE_MATURITY_LAMBDA_KEY,
} from "./emission-pipeline.ts";
import type { GateParamReading } from "./emission-gate-history.ts";
import { blockEmissionForIssuance } from "./block-emission.ts";
import { chainRpc } from "./chain-rpc.ts";
import {
  chainBlockHash,
  chainHeaderNumber,
  chainStorageChanges,
  chainStorageKeys,
} from "./chain-rpc-read.ts";

const MODULE_PREFIX = "0x658faa385070e074c85bf6b568cf0555";
const RANK = MODULE_PREFIX + EMISSION_BAR_RANK_KEY;
const PRICE_GATE = MODULE_PREFIX + PRICE_GATE_ENABLED_KEY;
const FLOW_GATE = MODULE_PREFIX + FLOW_GATE_ENABLED_KEY;
const MATURITY = MODULE_PREFIX + FLOW_PRICE_MATURITY_LAMBDA_KEY;

// The log records storage overrides. A missing word is distinct from an
// explicit false or zero. A malformed word must never look like a reset.
function storedFlag(raw: string | null): number | null {
  if (raw === null) return null;
  if (raw === "0x00") return 0;
  if (raw === "0x01") return 1;
  throw new Error("Invalid emission gate flag");
}

export const SUBNET_EMISSION_ENABLED_PREFIX =
  "0x658faa385070e074c85bf6b568cf0555c97bb5c5631e5f593b5bd2da84a5fa16";
export const SUBNET_EMA_TAO_FLOW_PREFIX =
  "0x658faa385070e074c85bf6b568cf05559f25bd6b257310b72a9310520b27a626";

/**
 * The archive endpoints a sample may run against, in preference order.
 *
 * BOTH SERVE ARCHIVE STATE, which is what this lane needs -- the lite and
 * entrypoint endpoints prune, and a pruned node cannot answer a finalized-block
 * read that is more than a few blocks old.
 *
 * ROTATION IS PER SAMPLE, NEVER PER CALL, and that distinction is the whole
 * lesson of #10742. A sample is a dozen RPC calls that must agree on one block;
 * spreading those calls across two nodes is precisely how one node ends up
 * asked about a block the other one reported. Rotating the WHOLE sample gets
 * the load spreading without ever splitting a sample's reads.
 */
export { EMISSION_SAMPLER_ARCHIVE_URLS } from "./emission-rpc.ts";
import {
  withEmissionFailover,
  type EmissionFailoverOptions,
} from "./emission-rpc.ts";

export interface EmissionGateSamplerOptions {
  rpcUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

/** The exact body POSTed to /api/v1/internal/emission-gate-sync. Maps travel
 * as [key, value] pair arrays because JSON has no Map; the route rebuilds
 * them. */
export interface EmissionGateSample {
  block_number: number;
  observed_at: number;
  current: GateParamReading;
  current_enabled: [number, boolean][];
  flow_observations: FlowParamObservation[];
  current_ema: [number, { block: number } | null][];
}

/**
 * Storage keys per `state_queryStorageAt` request.
 *
 * Comfortably above the ~72 `SubnetEmissionEnabled` and ~124 `SubnetEmaTaoFlow`
 * keys the chain holds today (measured live 2026-08-05), so both are one call
 * now, while still bounding the request body if the subnet count grows by an
 * order of magnitude. Exported so a test can assert the chunking loop actually
 * runs more than once rather than trusting a single-chunk happy path.
 */
export const STORAGE_BATCH_SIZE = 200;

/** The maps key on `prefix ++ netuid as u16 little-endian`, Identity-hashed
 * (no hasher prefix), so the netuid is simply the last 4 hex chars. */
export function netuidFromKey(key: string, prefix: string): number | null {
  if (!key.startsWith(prefix) || key.length !== prefix.length + 4) return null;
  const le = key.slice(-4);
  return parseInt(le.slice(2, 4) + le.slice(0, 2), 16);
}

/**
 * Read the gate parameters, the per-subnet enablement map, and the flow EMAs
 * from the chain. Throws on any RPC failure -- the caller decides whether
 * that is a skipped tick; a partial
 * sample must never be handed to the differs as though it were complete.
 */
export async function sampleEmissionGate(
  options: EmissionGateSamplerOptions,
): Promise<EmissionGateSample> {
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const now = options.now ?? Date.now;

  async function rpc<T>(method: string, params: unknown[]): Promise<T> {
    // THE FIFTH CALL SITE (#11194). #11214 and #11216 routed the other four
    // through the shared client and this one was missed -- it declared its own
    // `{ result?: T; error?: { message?: string } }` and cast the body to it,
    // which is the pattern the shared client exists to end. Same throws, same
    // method-prefixed messages, and now the same parse: a proxy answering 200
    // with an HTML error page is a decline here rather than a `result` read off
    // a string.
    //
    // `as T` at the seam is the client's documented contract: it guarantees an
    // ENVELOPE arrived and that an `error` member was raised, and leaves the
    // result's shape to the caller that knows the method -- see
    // subtensor-pinned-storage.ts, which does the same.
    return (await chainRpc(options.rpcUrl, method, params, {
      fetchImpl: doFetch,
      timeoutMs,
    })) as T;
  }

  async function keysPaged(prefix: string, at: string): Promise<string[]> {
    const keys: string[] = [];
    let startKey: string | undefined;
    for (;;) {
      // THE PREFIX IS THE FIRST PAGE'S startKey, and that is not a trick for
      // its own sake. `at` is params[3], so params[2] has to be occupied to
      // reach it -- and it cannot be `null`, which 400s the RPC proxy (the
      // constraint this module's header already records, and which the old
      // conditional spread existed to honour).
      //
      // The prefix is a strict prefix of every key under it, so it sorts
      // BEFORE all of them: `state_getKeysPaged` returns keys strictly greater
      // than startKey, which is exactly the full set. It is the one value that
      // is both a legal key-shaped argument and guaranteed to skip nothing.
      const page = chainStorageKeys(
        await rpc<unknown>("state_getKeysPaged", [
          prefix,
          500,
          startKey ?? prefix,
          at,
        ]),
      );
      if (!page.length) break;
      keys.push(...page);
      if (page.length < 500) break;
      startKey = page[page.length - 1];
    }
    return keys;
  }

  /**
   * Read many storage values in ONE request, chunked.
   *
   * `state_getStorage` fetches a single value, so asking for it per subnet cost
   * this sampler ~207 calls a tick against an endpoint that serves 100 per
   * client per minute (`RPC_REQUESTS_PER_MINUTE_LIMIT`, measured in #9378).
   * It spent that allowance about six seconds in, threw, and lost the whole
   * sample every ten minutes -- while also spending the raw-capture lanes'
   * share of the same per-client budget (#9477).
   *
   * Chunked rather than one unbounded request: 72 keys is what the chain has
   * today, and a body sized by the subnet count is the kind of thing that works
   * until it abruptly does not.
   */
  async function queryStorage(
    keys: string[],
    at: string,
  ): Promise<Map<string, string | null>> {
    const values = new Map<string, string | null>();
    for (let i = 0; i < keys.length; i += STORAGE_BATCH_SIZE) {
      const chunk = keys.slice(i, i + STORAGE_BATCH_SIZE);
      const pages = await rpc<unknown>("state_queryStorageAt", [chunk, at]);
      for (const [key, value] of chainStorageChanges(pages, at)) {
        values.set(key, value);
      }
    }
    // A key the node simply omits is UNSET, which is a real reading, not a
    // missing one -- record it so a caller reading this map cannot mistake
    // "absent from the response" for "never asked for". Same reason
    // state_getStorage's own `null` was never treated as a failure.
    for (const key of keys) if (!values.has(key)) values.set(key, null);
    return values;
  }

  function u64f64At(
    values: Map<string, string | null>,
    storageKey: string,
  ): number | null {
    const raw = values.get(storageKey) ?? null;
    if (raw === null) return null;
    const bits = decodeLeU128(raw);
    return bits === null ? null : u64f64U128ToFloat(bits);
  }

  // THE WHOLE SAMPLE IS PINNED TO ONE FINALIZED BLOCK, and both halves of that
  // matter.
  //
  // ONE: a sample is a dozen RPC calls. Unpinned, each resolves "best block"
  // independently, so `block_number` came from one call's head and the storage
  // values from another's -- and this lane's entire job is to say WHEN a
  // governance parameter changed. Attributing a change to a block it was not
  // read at is a wrong answer in the one field the lane exists to produce.
  //
  // TWO: the public archive endpoints are a rotating pool. Two calls in one
  // sample can land on different nodes, and a node that has not yet imported
  // the head another node just reported answers
  // "UnknownBlock: Header was not found in the database" -- which is exactly
  // what production was throwing (#10742). FINALIZED rather than best head is
  // what makes the hash safe to hand to any node in the pool: a finalized block
  // does not reorg. A provider's internal backends can still lag; explicit
  // unavailability restarts the WHOLE sample, never individual storage reads.
  const at = chainBlockHash(
    await rpc<unknown>("chain_getFinalizedHead", []),
    "chain_getFinalizedHead",
  );
  const blockNumber = chainHeaderNumber(
    await rpc<unknown>("chain_getHeader", [at]),
  );
  const observedAt = now();

  const paramValues = await queryStorage(
    [
      EMISSION_GATE_BAR_STORAGE_KEY,
      EMISSION_BAR_QUANTILE_STORAGE_KEY,
      EMISSION_GATE_EXPONENT_STORAGE_KEY,
      RANK,
      PRICE_GATE,
      FLOW_GATE,
      MATURITY,
      TOTAL_ISSUANCE_STORAGE_KEY,
    ],
    at,
  );
  const bar = u64f64At(paramValues, EMISSION_GATE_BAR_STORAGE_KEY);
  const quantile = u64f64At(paramValues, EMISSION_BAR_QUANTILE_STORAGE_KEY);
  const exponent = u64f64At(paramValues, EMISSION_GATE_EXPONENT_STORAGE_KEY);
  const totalIssuanceRaw = paramValues.get(TOTAL_ISSUANCE_STORAGE_KEY) ?? null;

  // Halvings, not the emission itself: the TAO-per-block figure drifts with
  // issuance, but the HALVING COUNT is a step function that moves a handful
  // of times in the network's life -- which is what belongs in a change log.
  const issuanceBits = decodeLeU64(totalIssuanceRaw);
  const halvings = blockEmissionForIssuance(issuanceBits)?.halvings ?? null;

  const rankRaw = paramValues.get(RANK)!;
  const rank = decodeLeU16(rankRaw);
  if (rankRaw !== null && rank === null)
    throw new Error("Invalid EmissionBarRank");
  const maturity = u64f64At(paramValues, MATURITY);
  if (paramValues.get(MATURITY) !== null && maturity === null) {
    throw new Error("Invalid FlowPriceMaturityLambda");
  }
  const current: GateParamReading = {
    emission_bar_rank: rank,
    price_gate_enabled: storedFlag(paramValues.get(PRICE_GATE)!),
    flow_gate_enabled: storedFlag(paramValues.get(FLOW_GATE)!),
    flow_price_maturity_lambda: maturity,
    emission_gate_bar: bar,
    emission_bar_quantile: quantile,
    // Raw, NOT the effective value: `h` unset means the runtime default 3,
    // and collapsing the two here would record a governance change the
    // moment someone explicitly sets it TO 3.
    emission_gate_exponent: exponent,
    block_emission_halvings: halvings,
  };

  const enabledKeys = await keysPaged(SUBNET_EMISSION_ENABLED_PREFIX, at);
  const enabledValues = await queryStorage(enabledKeys, at);
  const currentEnabled = new Map<number, boolean>();
  for (const key of enabledKeys) {
    const netuid = netuidFromKey(key, SUBNET_EMISSION_ENABLED_PREFIX);
    if (netuid === null) continue;
    const raw = enabledValues.get(key) ?? null;
    // 0x00 is disabled; anything else present is enabled.
    currentEnabled.set(netuid, raw !== "0x00");
  }

  const flowEntries = Object.entries(FLOW_PARAM_ITEMS) as [
    FlowParamItem,
    string,
  ][];
  const flowValues = await queryStorage(
    flowEntries.map(([, key]) => key),
    at,
  );
  const flowObservations: FlowParamObservation[] = flowEntries.map(
    ([item, key]) => ({ item, raw: flowValues.get(key) ?? null }),
  );

  const emaKeys = await keysPaged(SUBNET_EMA_TAO_FLOW_PREFIX, at);
  const emaValues = await queryStorage(emaKeys, at);
  const currentEma = new Map<number, { block: number } | null>();
  for (const key of emaKeys) {
    const netuid = netuidFromKey(key, SUBNET_EMA_TAO_FLOW_PREFIX);
    if (netuid === null) continue;
    currentEma.set(netuid, decodeSubnetEmaTaoFlow(emaValues.get(key) ?? null));
  }

  return {
    block_number: blockNumber,
    observed_at: observedAt,
    current,
    current_enabled: [...currentEnabled],
    flow_observations: flowObservations,
    current_ema: [...currentEma],
  };
}

/**
 * Sample against the archive pool, rotating the ENDPOINT and failing over.
 *
 * The rotation offset is the caller's, not this module's: a Worker isolate that
 * kept its own counter would restart at zero on every cold start and hammer the
 * first endpoint, which is the opposite of spreading load. Ticks are what
 * actually alternate, so the tick supplies the offset.
 *
 * FAILOVER RE-RUNS THE WHOLE SAMPLE, never a single call. A half-sample from one
 * node completed against another is the split this lane just stopped doing.
 */
export async function sampleEmissionGateWithFailover(
  options: Omit<EmissionGateSamplerOptions, "rpcUrl"> &
    EmissionFailoverOptions = {},
): Promise<EmissionGateSample> {
  return withEmissionFailover(
    options,
    (rpcUrl) => sampleEmissionGate({ ...options, rpcUrl }),
    "emission-gate sample",
  );
}
