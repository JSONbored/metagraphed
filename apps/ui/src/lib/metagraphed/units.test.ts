import { describe, it, expect } from "vitest";
import {
  taoToRao,
  raoToTao,
  alphaToRawAlpha,
  rawAlphaToAlpha,
  asRao,
  asRawAlpha,
  atomicToWhole,
  parseUnsignedDecimal,
  u64f64ToNumber,
  UNITS_PER_WHOLE,
} from "./units";

describe("taoToRao / raoToTao", () => {
  it("round-trips whole amounts", () => {
    expect(taoToRao("1")).toBe(1_000_000_000n);
    expect(raoToTao(taoToRao("1"))).toBe("1");
  });

  it("round-trips fractional amounts to full rao precision", () => {
    expect(taoToRao("0.5")).toBe(500_000_000n);
    expect(taoToRao("0.000000001")).toBe(1n);
    expect(raoToTao(taoToRao("123.456789012"))).toBe("123.456789012");
  });

  it("trims trailing zeros on format", () => {
    expect(raoToTao(taoToRao("1.500000000"))).toBe("1.5");
    expect(raoToTao(taoToRao("2.000000000"))).toBe("2");
  });

  it("handles amounts beyond Number.MAX_SAFE_INTEGER without precision loss", () => {
    // 20,000,000 TAO -- well beyond 2^53 rao -- must not lose precision.
    const huge = "20000000.123456789";
    expect(raoToTao(taoToRao(huge))).toBe(huge);
  });

  it("accepts a plain number input", () => {
    expect(taoToRao(1.5)).toBe(1_500_000_000n);
  });

  it("handles negative amounts", () => {
    expect(taoToRao("-1.5")).toBe(-1_500_000_000n);
    expect(raoToTao(asRao(-1_500_000_000n))).toBe("-1.5");
  });

  it("rejects sub-rao precision (more than 9 fractional digits)", () => {
    expect(() => taoToRao("1.0000000001")).toThrow(/sub-unit precision/i);
  });

  it("rejects a malformed amount", () => {
    expect(() => taoToRao("not-a-number")).toThrow(/invalid tao amount/i);
    expect(() => taoToRao("1.2.3")).toThrow(/invalid tao amount/i);
  });

  it("UNITS_PER_WHOLE is exactly 1e9", () => {
    expect(UNITS_PER_WHOLE).toBe(1_000_000_000n);
  });
});

describe("alphaToRawAlpha / rawAlphaToAlpha", () => {
  it("round-trips using the same 1e9 scale as TAO", () => {
    expect(alphaToRawAlpha("1")).toBe(1_000_000_000n);
    expect(rawAlphaToAlpha(alphaToRawAlpha("42.5"))).toBe("42.5");
  });

  it("rejects sub-unit precision", () => {
    expect(() => alphaToRawAlpha("1.0000000001")).toThrow(/sub-unit precision/i);
  });

  it("rejects a malformed amount", () => {
    expect(() => alphaToRawAlpha("nope")).toThrow(/invalid alpha amount/i);
  });
});

describe("asRao / asRawAlpha", () => {
  it("wrap a raw bigint without conversion", () => {
    expect(asRao(5n)).toBe(5n);
    expect(asRawAlpha(7n)).toBe(7n);
  });
});

describe("parseUnsignedDecimal", () => {
  it("reads a u64 and refuses one bit more", () => {
    expect(parseUnsignedDecimal("18446744073709551615")).toBe(18_446_744_073_709_551_615n);
    expect(parseUnsignedDecimal("18446744073709551616")).toBeNull();
    expect(parseUnsignedDecimal("18446744073709551616", 128)).toBe(1n << 64n);
  });

  it("refuses anything that is not a plain run of digits", () => {
    for (const value of [null, undefined, "", "-1", "1.5", "1e9", " 1", "0x10"]) {
      expect(parseUnsignedDecimal(value)).toBeNull();
    }
  });
});

describe("atomicToWhole", () => {
  it("splits with BigInt before floating point, so a u64 past 2^53 keeps its digits", () => {
    // Number("18446744073709551615") is already 18446744073709552000.
    expect(atomicToWhole("18446744073709551615")).toBeCloseTo(18_446_744_073.709_55, 5);
    expect(atomicToWhole("1461002018928818")).toBeCloseTo(1_461_002.018_928_818, 9);
    expect(atomicToWhole("34430037")).toBe(0.034430037);
  });

  it("reads zero as zero and an unreadable string as null, never zero", () => {
    expect(atomicToWhole("0")).toBe(0);
    expect(atomicToWhole(null)).toBeNull();
    expect(atomicToWhole("not a number")).toBeNull();
    expect(atomicToWhole("18446744073709551616")).toBeNull();
  });
});

describe("u64f64ToNumber", () => {
  it("reads SN19's measured gamma price bits as TAO per alpha", () => {
    // 140774116426904167 > 2^53: Number() of the string has already lost its
    // low digits, so the reading must not start there.
    expect(140_774_116_426_904_167n > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(u64f64ToNumber("140774116426904167")).toBeCloseTo(0.007_631_380_142_988_841, 15);
  });

  it("keeps the integer part above one TAO per alpha", () => {
    // 3.5 * 2^64
    expect(u64f64ToNumber("64563604257983430656")).toBe(3.5);
    expect(u64f64ToNumber("18446744073709551616")).toBe(1);
  });

  it("reads zero, and refuses what is not a u128", () => {
    expect(u64f64ToNumber("0")).toBe(0);
    expect(u64f64ToNumber(null)).toBeNull();
    expect(u64f64ToNumber("340282366920938463463374607431768211456")).toBeNull();
    expect(u64f64ToNumber("1.5")).toBeNull();
  });
});
