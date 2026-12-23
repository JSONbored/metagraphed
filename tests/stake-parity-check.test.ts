import { describe, expect, it } from "vitest";
import { checkStakeParity } from "../scripts/lib/stake-parity.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const netuid = 1;
const hotkey = encodeAccountId32(new Uint8Array(32).fill(1))!;
const coldkey = encodeAccountId32(new Uint8Array(32).fill(2))!;
const path = `/api/v1/subnets/${netuid}/alpha-pools`;
const balancePath = `/api/v1/accounts/${coldkey}/balance/history?window=90d`;

// Storage keys derived independently from the storage metadata, xxHash64 and
// BLAKE2b-128 for these synthetic account keys.
const pallet = "0x658faa385070e074c85bf6b568cf0555";
const hotSuffix = `c035f853fcd0f0589e30c9e2dc1a0f57${"01".repeat(32)}`;
const coldSuffix = `fdf644cee9f9ba3d82d46809b692ab07${"02".repeat(32)}`;
const storageKeys = {
  alpha: `${pallet}ee25c3b5b1886863480497907f1829e6${hotSuffix}0100`,
  totalShares: `${pallet}e47c637aa82c21537eb9caa511e543c5${hotSuffix}0100`,
  shares: `${pallet}421d8174603a6a6036511a7619b402f0${hotSuffix}${coldSuffix}0100`,
  shareEpoch: `${pallet}7d5f646b6504d6b113791974df342604${hotSuffix}${coldSuffix}0100`,
  poolEpoch: `${pallet}d851552cd35f25e6f62c168db3aa2838${hotSuffix}0100`,
  account: `0x26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9${coldSuffix}`,
};

const u64 = (value: bigint) => {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(value);
  return buffer.toString("hex");
};

const safeFloat = (mantissa: bigint, exponent: bigint) =>
  `0x${u64(mantissa)}${u64(0n)}${u64(BigInt.asUintN(64, exponent))}`;

const hashAt = (block: number) => `0x${block.toString(16).padStart(64, "0")}`;

function fixture({
  stale = false,
  missing = false,
  carried = false,
  unmeasured = false,
} = {}) {
  const pool = { alpha: "1234", shares: "7.500", alpha_per_share: 1234 / 7.5 };
  const captured_at = "2026-01-01T00:00:00Z";
  const routes = new Map<string, unknown>([
    [
      path,
      {
        schema_version: 1,
        netuid,
        observed_block: 100,
        epoch_block: 99,
        captured_at,
        registered_at_block: 10,
        registration_ended_at_block: null,
        pool_count: 1,
        subnet_alpha: pool.alpha,
        pools: [{ hotkey, holder_count: 1, share_of_subnet: 1, ...pool }],
      },
    ],
    [
      `${path}/${hotkey}`,
      {
        schema_version: 1,
        netuid,
        hotkey,
        observed_block: 100,
        captured_at,
        registered_at_block: 10,
        registration_ended_at_block: null,
        pool,
        holder_count: unmeasured ? null : 1,
        holders: [
          {
            coldkey,
            shares: "1.125",
            alpha: "185",
            share_of_pool: 0.15,
            since_block: 101,
          },
        ],
      },
    ],
    [
      balancePath,
      {
        schema_version: 1,
        ss58: coldkey,
        window: "90d",
        captured_from: "2026-01-01",
        since: "2026-01-01",
        through: "2026-04-01",
        next_before: null,
        account_first_day: "2026-01-01",
        account_last_day: "2026-01-01",
        point_count: 1,
        oldest_day: "2026-01-01",
        newest_day: "2026-01-01",
        points: [
          {
            day: "2026-01-01",
            source_day: "2026-01-01",
            free_rao: "2000000000",
            reserved_rao: "1000000000",
            frozen_rao: "0",
            total_rao: "3000000000",
            free_tao: 2,
            reserved_tao: 1,
            frozen_tao: 0,
            total_tao: 3,
            block_number: 102,
            carried,
          },
        ],
      },
    ],
  ]);
  const account = `0x${"00".repeat(16)}${u64(2_000_000_000n)}${u64(1_000_000_000n)}${u64(0n)}${"00".repeat(16)}`;
  const storage = new Map([
    [
      hashAt(100),
      new Map([
        [storageKeys.alpha, `0x${u64(1234n)}`],
        [storageKeys.totalShares, safeFloat(7500n, -3n)],
      ]),
    ],
    [
      hashAt(101),
      new Map([
        [storageKeys.shares, safeFloat(1125n, -3n)],
        [storageKeys.shareEpoch, `0x${u64(stale ? 2n : 3n)}`],
        [storageKeys.poolEpoch, `0x${u64(3n)}`],
      ]),
    ],
    [hashAt(102), new Map([[storageKeys.account, account]])],
  ]);
  const readBlocks: number[] = [];
  return {
    netuid,
    readBlocks,
    api: async (route: string) => routes.get(route),
    rpc: async (method: string, params: unknown[]) => {
      if (method === "chain_getBlockHash") {
        const [block] = params as [number];
        readBlocks.push(block);
        return hashAt(block);
      }
      expect(method).toBe("state_queryStorageAt");
      const [keys, hash] = params as [string[], string];
      const values = storage.get(hash)!;
      expect(keys.toSorted()).toEqual([...values.keys()].toSorted());
      const changes = keys.map((key) => [key, values.get(key)]);
      return [{ block: hash, changes: missing ? changes.slice(1) : changes }];
    },
  };
}

describe("stake archive conformance", () => {
  it("checks the pool, holder and balance at their separately recorded blocks", async () => {
    const sample = fixture();
    await expect(checkStakeParity(sample)).resolves.toEqual({
      pool_block: 100,
      holder_block: 101,
      balance_block: 102,
      checks: 8,
      mismatches: [],
    });
    expect(sample.readBlocks).toEqual([100, 101, 102]);
  });

  it("reports a holder whose share generation was reset at the sampled block", async () => {
    const result = await checkStakeParity(fixture({ stale: true }));
    expect(result.mismatches).toEqual(["AlphaV2 generation at block 101"]);
  });

  it("refuses an incomplete archive response and an unmeasured balance history", async () => {
    await expect(checkStakeParity(fixture({ missing: true }))).rejects.toThrow(
      "Incomplete archive snapshot for block 100",
    );
    await expect(checkStakeParity(fixture({ carried: true }))).rejects.toThrow(
      "no measured balance point",
    );
    await expect(
      checkStakeParity(fixture({ unmeasured: true })),
    ).rejects.toThrow("need measured state");
  });
});
