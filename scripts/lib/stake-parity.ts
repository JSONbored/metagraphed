import { blake2b } from "@noble/hashes/blake2.js";
import { z } from "zod";
import { AccountBalanceHistoryArtifactSchema } from "../../schemas-src/routes/account-balance-history.ts";
import {
  AlphaPoolHoldersArtifactSchema,
  SubnetAlphaPoolsArtifactSchema,
} from "../../schemas-src/routes/subnet-alpha-pools.ts";
import {
  accountInfoBalances,
  systemAccountStorageKey,
} from "../../src/account-balance.ts";
import {
  decode,
  netuidSuffix,
  type Rpc,
} from "../../src/chain-storage-read.ts";
import { accountIdFromSs58 } from "../../src/finney-ss58.ts";
import { raoBigToTao } from "../../src/lib/rao.ts";
import { bytesToHex, storageMapPrefix } from "../../src/twox-storage-key.ts";

interface StakeParityDeps {
  api: (path: string) => Promise<unknown>;
  rpc: Rpc;
  netuid: number;
}

const storageResponse = z.tuple([
  z.object({
    block: z.string(),
    changes: z.array(
      z.tuple([
        z.string(),
        z
          .string()
          .regex(/^0x(?:[\da-f]{2})*$/i)
          .nullable(),
      ]),
    ),
  }),
]);

export function accountKey(address: string): Uint8Array {
  const key = accountIdFromSs58(address);
  if (!key) throw new Error("Invalid account in the served stake sample");
  return key;
}

export function accountSuffix(key: Uint8Array): string {
  return (
    bytesToHex(blake2b(key, { dkLen: 16 })).slice(2) + bytesToHex(key).slice(2)
  );
}

export function stakeKey(item: string, suffix: string): string {
  return bytesToHex(storageMapPrefix("SubtensorModule", item)) + suffix;
}

/** Equality of a 24-byte SCALE SafeFloat and the served exact decimal.
 * Compare normalized coefficients and exponents without expanding an exponent.
 */
function matchesShares(raw: string, served: string): boolean {
  const { mantissa, exponent } = decode(raw, (scale) => ({
    mantissa: scale.uint(16).toString(),
    exponent: BigInt.asIntN(64, scale.uint(8)),
  }));
  const [whole, fraction = ""] = served.split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (mantissa === "0" || !digits) return mantissa === "0" && !digits;
  const base = mantissa.replace(/0+$/, "");
  const coefficient = digits.replace(/0+$/, "");
  return (
    base === coefficient &&
    exponent + BigInt(mantissa.length - base.length) ===
      BigInt(digits.length - coefficient.length - fraction.length)
  );
}

/** Every key's raw value at one block, read in one archive call at that
 * block's hash; a snapshot missing a key, or answering for another block, is
 * refused. */
export async function storageAt(
  rpc: Rpc,
  block: number,
  keys: readonly string[],
): Promise<Map<string, string | null>> {
  const hash = await rpc("chain_getBlockHash", [block]);
  if (typeof hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(hash))
    throw new Error(`Archive has no valid hash for block ${block}`);
  const [snapshot] = storageResponse.parse(
    await rpc("state_queryStorageAt", [keys, hash]),
  );
  const values = new Map(
    snapshot.changes.map(([key, value]) => [key.toLowerCase(), value]),
  );
  if (
    snapshot.block.toLowerCase() !== hash.toLowerCase() ||
    snapshot.changes.length !== keys.length ||
    keys.some((key) => !values.has(key))
  )
    throw new Error(`Incomplete archive snapshot for block ${block}`);
  return values;
}

/** Compare one measured pool, holder and balance history point at their own
 * block stamps. The pool and current holder can come from different passes.
 */
export async function checkStakeParity({ api, rpc, netuid }: StakeParityDeps) {
  if (!Number.isInteger(netuid) || netuid < 1 || netuid > 65_535)
    throw new Error("Stake parity requires a non-root subnet ID");
  const path = `/api/v1/subnets/${netuid}/alpha-pools`;
  const pools = SubnetAlphaPoolsArtifactSchema.parse(await api(path));
  const candidate = pools.pools.find((pool) => pool.holder_count > 0);
  if (
    pools.netuid !== netuid ||
    pools.observed_block === null ||
    pools.pool_count === null ||
    pools.pool_count < pools.pools.length ||
    !candidate
  )
    throw new Error("The subnet has no measured pool with holders");

  const holders = AlphaPoolHoldersArtifactSchema.parse(
    await api(`${path}/${encodeURIComponent(candidate.hotkey)}`),
  );
  const { observed_block: poolBlock, pool } = holders;
  const holder = holders.holders[0];
  if (
    holders.netuid !== netuid ||
    holders.hotkey !== candidate.hotkey ||
    poolBlock === null ||
    holders.holder_count === null ||
    holders.holder_count < holders.holders.length ||
    !pool ||
    !/[1-9]/.test(pool.shares) ||
    !holder ||
    !/[1-9]/.test(holder.shares)
  )
    throw new Error("The sampled pool and holder need measured state");

  const { since_block: holderBlock } = holder;
  const holderAddress = holder.coldkey;
  const history = AccountBalanceHistoryArtifactSchema.parse(
    await api(
      `/api/v1/accounts/${encodeURIComponent(holderAddress)}/balance/history?window=90d`,
    ),
  );
  const point = history.points.findLast((entry) => !entry.carried);
  if (
    history.ss58 !== holderAddress ||
    history.degraded ||
    history.captured_from === null ||
    history.point_count !== history.points.length ||
    !point
  )
    throw new Error("The holder has no measured balance point in the window");
  const { block_number: balanceBlock } = point;

  const hotkey = accountSuffix(accountKey(holders.hotkey));
  const holderKey = accountKey(holderAddress);
  const suffix = netuidSuffix(netuid);
  const poolSuffix = hotkey + suffix;
  const shareSuffix = hotkey + accountSuffix(holderKey) + suffix;
  const poolAlpha = stakeKey("TotalHotkeyAlpha", poolSuffix);
  const poolShares = stakeKey("TotalHotkeySharesV2", poolSuffix);
  const alphaV2 = stakeKey("AlphaV2", shareSuffix);
  const shareEpoch = stakeKey("AlphaShareEpoch", shareSuffix);
  const poolEpoch = stakeKey("AlphaSharePoolEpoch", poolSuffix);
  const account = systemAccountStorageKey(holderKey);

  const requested = new Map<number, string[]>();
  for (const [block, keys] of [
    [poolBlock, [poolAlpha, poolShares]],
    [holderBlock, [alphaV2, shareEpoch, poolEpoch]],
    [balanceBlock, [account]],
  ] as const) {
    requested.set(block, [...(requested.get(block) ?? []), ...keys]);
  }
  const state = new Map<number, Map<string, string | null>>();
  for (const [block, keys] of requested)
    state.set(block, await storageAt(rpc, block, keys));

  const alpha = state.get(poolBlock)?.get(poolAlpha);
  const shares = state.get(poolBlock)?.get(poolShares);
  const position = state.get(holderBlock)?.get(alphaV2);
  if (!alpha || !shares || !position)
    throw new Error("Archive is missing a measured stake row");
  const epoch = (key: string) =>
    decode(state.get(holderBlock)?.get(key) ?? "0x0000000000000000", (s) =>
      s.uint(8),
    );
  const generation = epoch(poolEpoch);
  const balances = accountInfoBalances(state.get(balanceBlock)?.get(account));
  if (!balances || balances.frozen === null)
    throw new Error("Archive returned an unknown System.Account layout");

  const checks = [
    [
      "TotalHotkeyAlpha",
      poolBlock,
      decode(alpha, (s) => s.uint(8)) === BigInt(pool.alpha),
    ],
    ["TotalHotkeySharesV2", poolBlock, matchesShares(shares, pool.shares)],
    ["AlphaV2", holderBlock, matchesShares(position, holder.shares)],
    [
      "AlphaV2 generation",
      holderBlock,
      generation === 0n || generation === epoch(shareEpoch),
    ],
    [
      "System.Account free",
      balanceBlock,
      raoBigToTao(balances.free) === point.free_tao,
    ],
    [
      "System.Account reserved",
      balanceBlock,
      raoBigToTao(balances.reserved) === point.reserved_tao,
    ],
    [
      "System.Account frozen",
      balanceBlock,
      raoBigToTao(balances.frozen) === point.frozen_tao,
    ],
    [
      "System.Account total",
      balanceBlock,
      raoBigToTao(balances.free + balances.reserved) === point.total_tao,
    ],
  ] as const;
  return {
    pool_block: poolBlock,
    holder_block: holderBlock,
    balance_block: balanceBlock,
    checks: checks.length,
    mismatches: checks
      .filter(([, , passing]) => !passing)
      .map(([field, block]) => `${field} at block ${block}`),
  };
}
