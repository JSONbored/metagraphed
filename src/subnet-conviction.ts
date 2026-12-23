import { chainRpc } from "./chain-rpc.ts";
import type { FieldSources } from "./field-provenance.ts"; // Live subnet-ownership-contest ("conviction") leaderboard (#6638, part of
// the conviction/ownership-contest tracker epic #4302) -- rolls each
// captured subnet_locks row forward from its own last_update to "now" using
// the CURRENT (live-queried) UnlockRate/MaturityRate, replicating the
// pallet's own ConvictionModel::roll_forward_lock/exp_decay math (verified
// byte-for-byte against pallets/subtensor/src/staking/lock.rs and live
// chain-state samples 2026-07-18 -- see docs/conviction-lock-mechanism.md
// and this module's own tests for the specific reconciliation numbers).
// Pure shaping (buildSubnetConviction) over raw subnet_locks rows + a live
// {unlock_rate, maturity_rate} pair -- mirrors src/subnet-ohlc.ts's own
// "unaggregated rows, shaped in JS" convention. Null-safe: a subnet with no
// captured lock rows yields an empty leaderboard (never throws), matching
// the sibling live tiers.

type Row = Record<string, unknown>;
import { rpcUrlForNetwork } from "./chain-network.ts";

// exp(-dt/tau), matching the pallet's own I64F64::exp with its -40 exponent
// floor (prevents underflow past a threshold; anything below floors to 0).
// dt=0 -> 1 (no time has passed, nothing decayed); tau=0 -> 0 (an
// instantaneous/zero-width decay window, i.e. maximally decayed already).
const EXP_MIN_EXPONENT = -40;
// Finney lock.rs, LockState::is_zero. Both values are in raw units.
const LOCK_STATE_ZERO_THRESHOLD = 100;

function expDecay(dt: number, tau: number): number {
  if (dt === 0) return 1;
  if (tau === 0) return 0;
  const exponent = Math.max(-dt / tau, EXP_MIN_EXPONENT);
  const decay = Math.exp(exponent);
  return decay < 0 ? 0 : decay;
}

// Replicates calculate_decayed_mass_and_conviction (lock.rs): returns the
// rolled-forward {lockedMass, conviction} pair for one sub-aggregate row.
// The three-way branch on unlockRate vs. maturityRate mirrors the pallet's
// own piecewise formula exactly -- do not simplify to a single case, since
// UnlockRate and MaturityRate are independently governance-adjustable and
// have already been observed live to differ (confirmed 2026-07-18:
// MaturityRate=311622 vs UnlockRate=934866 on mainnet).
function decayMassAndConviction(
  lockedMass: number,
  conviction: number,
  dt: number,
  unlockRate: number,
  maturityRate: number,
  isPerpetual: unknown,
): { lockedMass: number; conviction: number } {
  const unlockDecay = expDecay(dt, unlockRate);
  const maturityDecay = expDecay(dt, maturityRate);

  const newLockedMass = isPerpetual
    ? lockedMass
    : Math.floor(unlockDecay * lockedMass);

  const convictionFromExisting = maturityDecay * conviction;

  let convictionFromMass: number;
  if (isPerpetual) {
    convictionFromMass = lockedMass * (1 - maturityDecay);
  } else if (unlockRate === maturityRate) {
    convictionFromMass =
      maturityRate > 0 ? lockedMass * (dt / maturityRate) * maturityDecay : 0;
  } else if (unlockRate === 0 || maturityRate === 0) {
    convictionFromMass = 0;
  } else {
    const gamma =
      (unlockRate * (unlockDecay - maturityDecay)) /
      (unlockRate - maturityRate);
    convictionFromMass = gamma <= 0 ? 0 : lockedMass * gamma;
  }

  return {
    lockedMass: newLockedMass,
    conviction: convictionFromExisting + convictionFromMass,
  };
}

// Replicates roll_forward_lock (lock.rs): rolls one row forward to `now`,
// then applies the current owner's full conviction and per-lock dust rules.
function rollForwardLock(
  row: Row,
  now: number,
  unlockRate: number,
  maturityRate: number,
  ownerHotkey: string | null,
): { lockedMass: number; conviction: number } {
  const lastUpdate = (row.last_update as number) ?? now;
  let lockedMass = row.locked_mass as number;
  let conviction = row.conviction as number;

  if (now > lastUpdate) {
    const dt = now - lastUpdate;
    const rolled = decayMassAndConviction(
      lockedMass,
      conviction,
      dt,
      unlockRate,
      maturityRate,
      row.is_perpetual,
    );
    lockedMass = rolled.lockedMass;
    conviction = rolled.conviction;
  }

  // Finney stores the owner's aggregates in the same maps as challengers.
  // Only legacy rows without a measured owner need the old map flag.
  if (ownerHotkey == null ? row.is_owner : row.hotkey === ownerHotkey) {
    conviction = lockedMass;
  }

  if (
    lockedMass < LOCK_STATE_ZERO_THRESHOLD &&
    conviction < LOCK_STATE_ZERO_THRESHOLD
  ) {
    lockedMass = 0;
    conviction = 0;
  }

  return { lockedMass, conviction };
}

// One raw subnet_locks row -> {lockedMass, conviction} as JS numbers.
// conviction_bits arrives as a Postgres NUMERIC (u128 decimal string) --
// split whole/remainder in BigInt space before dividing (mirrors src/
// network-parameters.ts's u64f64ToFloat, generalized from u64 to u128 --
// same precision reasoning: a naive Number(bits)/Number(2**64) routes the
// numerator through double rounding before dividing at all).
const U64F64_SCALE = 2n ** 64n;

function u64f64BitsToFloat(bitsStr: unknown): number {
  let bits: bigint;
  try {
    bits = BigInt((bitsStr as string) ?? "0");
  } catch {
    return 0;
  }
  const whole = bits / U64F64_SCALE;
  const remainder = bits % U64F64_SCALE;
  return Number(whole) + Number(remainder) / Number(U64F64_SCALE);
}

function toNumbers(row: Row): Row {
  return {
    ...row,
    locked_mass: Number(row.locked_mass) || 0,
    conviction: u64f64BitsToFloat(row.conviction_bits),
  };
}

// Groups the perpetual + decaying sub-aggregate rows for the same
// (netuid, hotkey, is_owner) identity, rolls EACH forward independently
// (they decay -- or don't -- on their own rule; summing raw before rolling
// would be wrong), then sums the rolled results into one leaderboard entry.
function combineSubAggregates(
  rows: Row[],
  now: number,
  unlockRate: number,
  maturityRate: number,
  ownerHotkey: string | null,
): Row[] {
  const byIdentity = new Map<
    string,
    {
      hotkey: unknown;
      is_owner: unknown;
      rolled: { lockedMass: number; conviction: number }[];
    }
  >();
  for (const row of rows) {
    const key = `${row.hotkey}:${row.is_owner}`;
    if (!byIdentity.has(key)) {
      byIdentity.set(key, {
        hotkey: row.hotkey,
        is_owner: row.is_owner,
        rolled: [],
      });
    }
    byIdentity
      .get(key)!
      .rolled.push(
        rollForwardLock(
          toNumbers(row),
          now,
          unlockRate,
          maturityRate,
          ownerHotkey,
        ),
      );
  }
  return [...byIdentity.values()].map((entry) => {
    const lockedMass = entry.rolled.reduce((sum, r) => sum + r.lockedMass, 0);
    const conviction = entry.rolled.reduce((sum, r) => sum + r.conviction, 0);
    return {
      hotkey: entry.hotkey,
      is_owner: entry.is_owner,
      locked_mass: lockedMass,
      conviction,
    };
  });
}

// `rows` are raw subnet_locks rows for one netuid (all is_owner/is_perpetual
// combinations); `unlockRate`/`maturityRate` are the CURRENT live-queried
// governance values (never hardcode -- see module header); `now` is the
// current block height. Empty/absent rows -> the schema-stable empty-
// leaderboard shape, never a 404 -- most subnets have no active challengers.
/**
 * Where each published value came from (#9108).
 *
 * The strongest `reconstructed` case in the catalogue, and the reason this
 * route needed a map more than the all-measured ones. Every leaderboard row is
 * an EXTRAPOLATION: each captured `subnet_locks` row is rolled forward from its
 * own `last_update` to now, replicating the pallet's `roll_forward_lock`, using
 * the live rates below. The chain never published these numbers at this moment
 * -- we computed what it would say.
 *
 * The two rates and the block ARE measured: they are read live, and they are
 * what makes the extrapolation checkable by someone who wants to redo it.
 */
export const SUBNET_CONVICTION_FIELD_SOURCES = {
  queried_at_block: { kind: "measured", storage: "System.Number" },
  unlock_rate: { kind: "measured", storage: "SubtensorModule.UnlockRate" },
  maturity_rate: { kind: "measured", storage: "SubtensorModule.MaturityRate" },
  // Rolled forward to `queried_at_block`, not read at it.
  leaderboard: { kind: "reconstructed", storage: null },
  // The top of that leaderboard, so it inherits the extrapolation.
  king: { kind: "reconstructed", storage: null },
  ownership: { kind: "reconstructed", storage: null },
  ownership_withheld: { kind: "reconstructed", storage: null },
  count: { kind: "reconstructed", storage: null },
  // Read at `queried_at_block` beside the locks, and what each row's
  // `is_subnet_owner_hotkey` is compared against.
  owner_hotkey: {
    kind: "measured",
    storage: "SubtensorModule.SubnetOwnerHotkey",
  },
} as const satisfies FieldSources;

export function buildSubnetConviction(
  rows: Row[] | null | undefined,
  netuid: unknown,
  {
    now,
    unlockRate,
    maturityRate,
    ownerHotkey,
  }: {
    now?: number | null;
    unlockRate?: number | null;
    maturityRate?: number | null;
    /** SubtensorModule.SubnetOwnerHotkey at `now`, SS58, or null when it
     * could not be read. */
    ownerHotkey?: string | null;
  } = {},
): Row {
  const combined = combineSubAggregates(
    rows ?? [],
    now ?? 0,
    unlockRate ?? 0,
    maturityRate ?? 0,
    ownerHotkey ?? null,
  )
    .filter(
      (entry) =>
        (entry.locked_mass as number) > 0 || (entry.conviction as number) > 0,
    )
    .sort((a, b) => {
      const gap = (b.conviction as number) - (a.conviction as number);
      if (gap !== 0) return gap;
      // BTreeMap::into_iter().max_by returns the greatest AccountId on
      // ties. Fixed-width prefix-42 SS58 strings preserve that byte order.
      const left = String(a.hotkey);
      const right = String(b.hotkey);
      return left === right ? 0 : left < right ? 1 : -1;
    })
    // `is_owner` says which MAP a lock is held in (OwnerLock or
    // DecayingOwnerLock), not whose key holds it: an owner hotkey that locks
    // through HotkeyLock reads `is_owner: false`. This is the key question,
    // answered against SubnetOwnerHotkey, and null when that read is missing
    // rather than a false that would claim the owner holds no lock.
    .map((entry): Row => ({
      ...entry,
      is_subnet_owner_hotkey:
        ownerHotkey == null ? null : entry.hotkey === ownerHotkey,
    }));

  return {
    schema_version: 1,
    netuid,
    // Attached here rather than at a call site: this builder is the one place
    // the artifact exists fully formed, and REST/GraphQL/MCP all go through it.
    field_sources: SUBNET_CONVICTION_FIELD_SOURCES,
    queried_at_block: now ?? null,
    unlock_rate: unlockRate ?? null,
    maturity_rate: maturityRate ?? null,
    king: combined[0]?.hotkey ?? null,
    owner_hotkey: ownerHotkey ?? null,
    count: combined.length,
    leaderboard: combined,
  };
}

// ─── Live UnlockRate / MaturityRate + current block (RPC) ──────────────────
//
// Both are plain StorageValues -- twox128("SubtensorModule") ++
// twox128(<item name>), no further hashing, hardcoded below (mirrors
// sudo-key.ts/network-parameters.ts's own precedent, since twox128 needs
// XXHash64, not in Node's built-in crypto). Both declared `ValueQuery` with
// a compiled-in default (`StorageValue<_, u64, ValueQuery, DefaultXxxRate<T>>`
// in lib.rs) -- IMPORTANT, confirmed live 2026-07-18: a raw state_getStorage
// read on UnlockRate returns null (never explicitly governance-set on
// mainnet), which is NOT the same as "unset means 0" the way an OptionQuery
// item like Burn(netuid) works elsewhere in this codebase -- ValueQuery
// means the runtime falls back to the compiled default instead. Confirmed
// via substrate-interface's high-level query() (which correctly applies
// this fallback from the chain's own metadata): the effective UnlockRate is
// 934866. MaturityRate's raw storage IS explicitly set (311622, genuinely
// different from UnlockRate -- exactly why both are live-queried on every
// call, never hardcoded as a single shared "default"), so it decodes
// directly with no fallback needed today -- but the same fallback constant
// is applied defensively in case it's ever cleared back to unset.
export const CONVICTION_RATES_RPC_TIMEOUT_MS = 5000;
// The compiled DefaultUnlockRate/DefaultMaturityRate value, used ONLY when
// raw storage is unset (see comment above) -- not a live value itself.
const RATE_VALUE_QUERY_DEFAULT = 934_866;

// twox128("SubtensorModule") ++ twox128("UnlockRate").
const UNLOCK_RATE_STORAGE_KEY =
  "0x658faa385070e074c85bf6b568cf05554c758f6a2be5bef862df918db3e8cadb";
// twox128("SubtensorModule") ++ twox128("MaturityRate").
const MATURITY_RATE_STORAGE_KEY =
  "0x658faa385070e074c85bf6b568cf0555fee4fedba075f0cd6daea164181ed3cb";

// Decode a "0x"-prefixed, 16-hex-char (8-byte) little-endian u64 into a
// plain Number (both rates are small block-count integers, well under
// Number.MAX_SAFE_INTEGER -- no BigInt needed for these two specifically).
function decodeLeU64Number(hex: unknown): number | null {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]{16}$/.test(hex)) {
    return null;
  }
  let value = 0n;
  for (let i = hex.length - 2; i >= 2; i -= 2) {
    value = (value << 8n) | BigInt(parseInt(hex.slice(i, i + 2), 16));
  }
  return Number(value);
}

/**
 * One JSON-RPC call, distinguishing "the chain answered" from "we never got an
 * answer".
 *
 * This used to return a bare `unknown`, collapsing both cases to `null` — and
 * the caller below reads `null` as "storage is unset, use the compiled
 * default". So a 502, a timeout or a dropped connection published
 * RATE_VALUE_QUERY_DEFAULT as though the chain had returned it, with no signal
 * anywhere that the value was invented. That is the same class of error the
 * module header warns about for a zero rate, just in the other direction:
 * silently substituting a plausible constant for a value we do not have.
 *
 * `ok: false` now means the call failed and the caller must degrade to null;
 * `ok: true, value: null` means the chain genuinely has no value stored, which
 * is the only case where the ValueQuery default is the right answer.
 */
async function rpcCall(
  method: string,
  params: unknown[],
  timeoutMs: number,
): Promise<{ ok: boolean; value: unknown }> {
  try {
    // `ok` is this reader's contract: a ValueQuery item that is genuinely unset
    // must be distinguishable from a read that failed, because the compiled
    // default applies only to the first. chainRpc throws on both a bad
    // transport and an error envelope, which is exactly the `ok: false` case.
    const value = await chainRpc(rpcUrlForNetwork(), method, params, {
      timeoutMs,
    });
    return { ok: true, value: value ?? null };
  } catch {
    return { ok: false, value: undefined };
  }
}

// Unlike an OptionQuery item elsewhere in this codebase (e.g. Burn(netuid)
// in subnet-burn.ts, where "unset" is a real, meaningful 0), both
// UnlockRate and MaturityRate are ValueQuery -- raw-unset storage means
// "use the compiled default", not "the value is zero" (see module header).
// A zero decay-rate constant would be a serious correctness bug here: it
// would make exp_decay(dt, 0) evaluate to 0 for every roll-forward, treating
// every lock as already fully decayed to nothing on every single call.
async function fetchStorageU64Number(
  storageKey: string,
  timeoutMs: number,
): Promise<number | null> {
  const result = await rpcCall("state_getStorage", [storageKey], timeoutMs);
  // A failed call is NOT an unset key. Returning the compiled default here
  // would publish an invented rate during an RPC outage.
  if (!result.ok) return null;
  const value = decodeLeU64Number(result.value);
  if (value != null) return value;
  if (result.value === null) return RATE_VALUE_QUERY_DEFAULT;
  return null;
}

// chain_getHeader's `number` field is a plain hex-string block height (NOT
// a SCALE-encoded storage blob -- no byte-reversal, unlike decodeLeU64Number
// above), e.g. "0x83f1ad". Used as "now" for the roll-forward math -- a
// live tip within the last few seconds is comfortably fresh enough given
// UnlockRate/MaturityRate's decay time constants are on the order of
// hundreds of thousands of blocks.
async function fetchCurrentBlock(timeoutMs: number): Promise<number | null> {
  const result = await rpcCall("chain_getHeader", [], timeoutMs);
  if (!result.ok) return null;
  const header = result.value as Row | null;
  const hex = header?.number;
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]+$/.test(hex)) return null;
  const n = parseInt(hex, 16);
  return Number.isFinite(n) ? n : null;
}

// The three live values buildSubnetConviction's `now`/`unlockRate`/
// `maturityRate` options need, fetched in parallel. Each is independently
// null on its own RPC failure (schema-stable, never throws) -- mirrors
// network-parameters.ts's own loadNetworkParameters shape.
export async function fetchConvictionRates(
  timeoutMs: number = CONVICTION_RATES_RPC_TIMEOUT_MS,
): Promise<{
  unlockRate: number | null;
  maturityRate: number | null;
  now: number | null;
}> {
  const [unlockRate, maturityRate, now] = await Promise.all([
    fetchStorageU64Number(UNLOCK_RATE_STORAGE_KEY, timeoutMs),
    fetchStorageU64Number(MATURITY_RATE_STORAGE_KEY, timeoutMs),
    fetchCurrentBlock(timeoutMs),
  ]);
  return { unlockRate, maturityRate, now };
}
