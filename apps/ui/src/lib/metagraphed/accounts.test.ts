import { describe, expect, it } from "vitest";

import {
  isChecksumValidSs58,
  isMistypedSs58,
  isValidH160,
  isValidSs58,
  normalizeH160,
  ss58PathSegment,
} from "./accounts";
import { accountHolderDirectoryQuery, normalizeAccountHolderDirectory } from "./queries";

const VALID_SS58 = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";

describe("isValidSs58", () => {
  it("accepts plausible Bittensor ss58 addresses", () => {
    expect(isValidSs58(VALID_SS58)).toBe(true);
    expect(isValidSs58(`  ${VALID_SS58}  `)).toBe(true);
  });

  it("rejects empty, short, and malformed refs", () => {
    expect(isValidSs58("")).toBe(false);
    expect(isValidSs58("   ")).toBe(false);
    expect(isValidSs58("5abc")).toBe(false);
    expect(isValidSs58(`${VALID_SS58}extra`)).toBe(false);
  });

  it("rejects base58-invalid characters", () => {
    expect(isValidSs58("0".repeat(48))).toBe(false);
    expect(isValidSs58("O".repeat(48))).toBe(false);
    expect(isValidSs58("l".repeat(48))).toBe(false);
    expect(isValidSs58(`5${"I".repeat(47)}`)).toBe(false);
  });
});

describe("ss58PathSegment", () => {
  it("returns an encoded path segment for valid ss58 refs", () => {
    expect(ss58PathSegment(VALID_SS58)).toBe(encodeURIComponent(VALID_SS58));
    expect(ss58PathSegment(`  ${VALID_SS58}  `)).toBe(encodeURIComponent(VALID_SS58));
  });

  it("throws before encoding invalid ss58 refs", () => {
    expect(() => ss58PathSegment("not-an-address")).toThrow("Invalid ss58 address");
  });
});

describe("isValidH160 / normalizeH160 (metagraphed-infra#373)", () => {
  const ADDRESS = "0x1234567890abcdef1234567890abcdef12345678";

  it("accepts a well-formed EVM address in either case", () => {
    expect(isValidH160(ADDRESS)).toBe(true);
    expect(isValidH160(ADDRESS.toUpperCase().replace("0X", "0x"))).toBe(true);
    expect(isValidH160(`  ${ADDRESS}  `)).toBe(true);
  });

  it("requires the 0x, matching /api/v1/search/resolve", () => {
    // Forty bare hex characters are far more likely to be something pasted by
    // accident than an EVM address. The two recognisers disagreeing about that
    // is how a paste resolves one way in the search box and another on the page
    // it lands on.
    expect(isValidH160(ADDRESS.slice(2))).toBe(false);
  });

  it("rejects the wrong length and non-hex", () => {
    expect(isValidH160(`${ADDRESS}0`)).toBe(false);
    expect(isValidH160(ADDRESS.slice(0, -1))).toBe(false);
    expect(isValidH160(`0x${"g".repeat(40)}`)).toBe(false);
    // A 32-byte hash is not an account address, and offering it as one would
    // send a block-hash paste to a lookup that can only fail.
    expect(isValidH160(`0x${"a".repeat(64)}`)).toBe(false);
  });

  it("does not mistake an ss58 for an EVM address, or the reverse", () => {
    const SS58 = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
    expect(isValidH160(SS58)).toBe(false);
    expect(isValidSs58(ADDRESS)).toBe(false);
  });

  it("lowercases, so a checksummed paste is one cache key and one URL", () => {
    expect(normalizeH160(`  0x1234567890ABCDEF1234567890abcdef12345678 `)).toBe(ADDRESS);
  });
});

describe("isChecksumValidSs58 (metagraphed-infra#376)", () => {
  // Alice, the address /api/v1/search/resolve's own tests use.
  const ALICE = "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM";

  it("accepts a real address", () => {
    expect(isChecksumValidSs58(ALICE)).toBe(true);
    expect(isChecksumValidSs58(`  ${ALICE}  `)).toBe(true);
    expect(isChecksumValidSs58(VALID_SS58)).toBe(true);
  });

  it("REJECTS a one-character typo the shape check accepts", () => {
    // The whole reason this exists. A mutated last character is still 48 base58
    // characters, so isValidSs58 offers it -- and the user lands on an account
    // page rendering "no activity", which reads as a fact about the address
    // rather than as "you mistyped it".
    const typo = `${ALICE.slice(0, -1)}X`;
    expect(typo).toHaveLength(ALICE.length);
    expect(isValidSs58(typo)).toBe(true);
    expect(isChecksumValidSs58(typo)).toBe(false);
  });

  it("rejects prose, an EVM address, and non-strings", () => {
    for (const bad of ["", "  ", "inference", "0x".padEnd(42, "a"), null, 7, {}]) {
      expect(isChecksumValidSs58(bad)).toBe(false);
    }
  });

  it("leaves the lenient check alone for its other callers", () => {
    // isValidSs58 stays a shape check on purpose: its other 39 call sites
    // format an address that already came from the chain, or build an extrinsic
    // from one the wallet supplied. Neither can be a typo.
    expect(isValidSs58(`${ALICE.slice(0, -1)}X`)).toBe(true);
  });
});

describe("account holder directory", () => {
  it.each([0, 1_000])("discards legacy capital %s", (capital) => {
    const data = normalizeAccountHolderDirectory({
      schema_version: 1,
      captured_at: "2026-08-29T00:00:00.000Z",
      block_number: 8_950_000,
      account_count: 42,
      limit: 20,
      priced_registered_stake_tao: capital,
      rankings: {
        stake: [
          {
            hotkey: "5Hot",
            coldkey: "5Cold",
            subnet_count: 7,
            uid_count: 8,
            total_stake_tao: capital,
            total_emission_tao: 2,
            stake_dominance: 0.1,
          },
          { not_an_account: true },
        ],
        emission: [
          {
            hotkey: "5Emission",
            subnet_count: 1,
            uid_count: 2,
            total_emission_tao: 9,
            total_stake_tao: capital,
            stake_dominance: 0.5,
          },
        ],
        reach: [
          {
            hotkey: "5Reach",
            subnet_count: 7,
            uid_count: 8,
            total_emission_tao: 3,
            total_stake_tao: capital,
            stake_dominance: 0.75,
          },
        ],
      },
    });

    expect(data.account_count).toBe(42);
    expect(data.limit).toBe(20);
    expect(data.captured_at).toBe("2026-08-29T00:00:00.000Z");
    expect(data.block_number).toBe(8_950_000);
    expect(data.priced_registered_stake_tao).toBeNull();
    expect(data.rankings.stake).toEqual([]);
    expect(data.rankings.emission).toEqual([
      expect.objectContaining({
        hotkey: "5Emission",
        total_emission_tao: 9,
        total_stake_tao: null,
        stake_dominance: null,
      }),
    ]);
    expect(data.rankings.reach).toEqual([
      expect.objectContaining({
        hotkey: "5Reach",
        subnet_count: 7,
        uid_count: 8,
        total_stake_tao: null,
        stake_dominance: null,
      }),
    ]);
  });

  it("accepts a stake-pools directory's capital and stake ranking", () => {
    const data = normalizeAccountHolderDirectory({
      capital_source: "stake_pools",
      stake_priced_at: "2026-12-07T07:01:32.452Z",
      priced_registered_stake_tao: 7_900_000,
      rankings: {
        stake: [
          { hotkey: "5Hot", subnet_count: 1, total_stake_tao: 38_867, stake_dominance: 0.0049 },
        ],
        emission: [{ hotkey: "5Emission", total_emission_tao: 9, total_stake_tao: null }],
      },
    });
    expect(data.capital_source).toBe("stake_pools");
    expect(data.stake_priced_at).toBe("2026-12-07T07:01:32.452Z");
    expect(data.priced_registered_stake_tao).toBe(7_900_000);
    expect(data.rankings.stake).toEqual([
      expect.objectContaining({ hotkey: "5Hot", total_stake_tao: 38_867, stake_dominance: 0.0049 }),
    ]);
    expect(data.rankings.emission[0]).toMatchObject({ total_stake_tao: null });
  });

  it("never fabricates reach from an old stake-selected slice", () => {
    const data = normalizeAccountHolderDirectory({
      rankings: { stake: [{ hotkey: "5Hot", subnet_count: 99, total_stake_tao: 10 }] },
    });
    expect(data.rankings).toEqual({ stake: [], emission: [], reach: [] });
  });

  it("preserves unknown counts and emission instead of manufacturing zero", () => {
    const data = normalizeAccountHolderDirectory({ rankings: { reach: [{ hotkey: "5Hot" }] } });
    expect(data.rankings.reach[0]).toMatchObject({
      subnet_count: null,
      uid_count: null,
      total_emission_tao: null,
    });
  });

  it("is schema-stable for malformed input and uses one cache lane", () => {
    expect(normalizeAccountHolderDirectory(null)).toMatchObject({
      account_count: null,
      limit: null,
      priced_registered_stake_tao: null,
      rankings: { stake: [], emission: [], reach: [] },
    });
    expect(accountHolderDirectoryQuery().queryKey).toContain("account-holder-directory");
  });
});

describe("isMistypedSs58 (#12025)", () => {
  const ALICE = "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM";

  it("names an address-shaped query whose checksum fails", () => {
    expect(isMistypedSs58(`${ALICE.slice(0, -1)}X`)).toBe(true);
    expect(isMistypedSs58(`  ${ALICE.slice(0, -1)}X  `)).toBe(true);
  });

  it("is false for a real address, so a valid paste is never called a typo", () => {
    expect(isMistypedSs58(ALICE)).toBe(false);
    expect(isMistypedSs58(VALID_SS58)).toBe(false);
  });

  it("is false for anything not shaped like an address", () => {
    for (const query of ["19", "sn19", "apex", "0x" + "a".repeat(64), "", ALICE.slice(0, 20)]) {
      expect(isMistypedSs58(query)).toBe(false);
    }
    expect(isMistypedSs58(undefined)).toBe(false);
  });
});
