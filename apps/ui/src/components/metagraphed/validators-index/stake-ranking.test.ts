import { describe, expect, it } from "vitest";
import type { GlobalValidator } from "@/lib/metagraphed/types";
import { stakeRankingName, stakeRankingRows } from "./stake-ranking";

const validator = (over: Partial<GlobalValidator> & { hotkey: string }): GlobalValidator =>
  ({
    featured: false,
    coldkey: null,
    coldkey_identity: null,
    coldkey_count: 1,
    subnet_count: 1,
    uid_count: 1,
    take: null,
    total_stake_tao: null,
    root_stake_tao: null,
    alpha_stake_tao: null,
    total_emission_tao: 0,
    nominator_count: null,
    apy_estimate: null,
    apy_estimate_eligible_subnet_count: 0,
    avg_validator_trust: null,
    max_validator_trust: null,
    stake_dominance: null,
    latest_captured_at: null,
    latest_block_number: null,
    subnets: [],
    ...over,
  }) as GlobalValidator;

describe("stakeRankingRows", () => {
  it("ranks known stake largest first and drops unknown stake", () => {
    const rows = stakeRankingRows([
      validator({ hotkey: "small", total_stake_tao: 5 }),
      validator({ hotkey: "unknown" }),
      validator({ hotkey: "large", total_stake_tao: 500 }),
      validator({ hotkey: "zero", total_stake_tao: 0 }),
    ]);
    expect(rows.map((row) => row.hotkey)).toEqual(["large", "small", "zero"]);
  });

  it("keeps the API's order for equal stake", () => {
    const rows = stakeRankingRows([
      validator({ hotkey: "first", total_stake_tao: 7 }),
      validator({ hotkey: "second", total_stake_tao: 7 }),
    ]);
    expect(rows.map((row) => row.hotkey)).toEqual(["first", "second"]);
  });
});

describe("stakeRankingName", () => {
  it("prefers a declared identity and falls back to the short hotkey", () => {
    const hotkey = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
    expect(
      stakeRankingName(
        validator({
          hotkey,
          coldkey_identity: {
            has_identity: true,
            name: "  tao.bot ",
            url: null,
            github: null,
            image: null,
            discord: null,
            description: null,
            additional: null,
            captured_at: null,
          },
        }),
      ),
    ).toBe("tao.bot");
    expect(stakeRankingName(validator({ hotkey }))).toBe("5E2LP6…TKeZ5u");
  });
});
