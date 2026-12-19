import { describe, expect, it } from "vitest";
import {
  MAX_TELEMETRY_LABEL_LENGTH,
  MAX_TELEMETRY_MESSAGE_LENGTH,
  MAX_TELEMETRY_PATH_LENGTH,
  boundedErrorDetail,
  boundedLabel,
  boundedPathname,
} from "./telemetry-metadata";

describe("bounded telemetry metadata (#14206)", () => {
  describe("boundedPathname", () => {
    it("keeps a path and strips query and fragment", () => {
      expect(boundedPathname("/subnets/64?token=secret#frag")).toBe("/subnets/64");
      expect(boundedPathname("/settings#keys")).toBe("/settings");
    });

    it("caps long paths and removes control characters", () => {
      const long = `/${"a".repeat(MAX_TELEMETRY_PATH_LENGTH + 50)}`;
      expect(boundedPathname(long)).toHaveLength(MAX_TELEMETRY_PATH_LENGTH);
      expect(boundedPathname("/a\u0000b\nc")).toBe("/abc");
    });

    it("rejects non-strings and relative values", () => {
      expect(boundedPathname(undefined)).toBeUndefined();
      expect(boundedPathname(42)).toBeUndefined();
      expect(boundedPathname("subnets/64")).toBeUndefined();
      expect(boundedPathname("https://evil.example/x")).toBeUndefined();
    });
  });

  describe("boundedLabel", () => {
    it("trims, strips control characters, and caps length", () => {
      expect(boundedLabel("  POST ")).toBe("POST");
      expect(boundedLabel("a\u0000b")).toBe("ab");
      expect(boundedLabel("x".repeat(MAX_TELEMETRY_LABEL_LENGTH + 10))).toHaveLength(
        MAX_TELEMETRY_LABEL_LENGTH,
      );
    });

    it("returns undefined for blanks and non-strings", () => {
      expect(boundedLabel("   ")).toBeUndefined();
      expect(boundedLabel(null)).toBeUndefined();
      expect(boundedLabel({})).toBeUndefined();
    });
  });

  describe("boundedErrorDetail", () => {
    it("reads an Error's name and message, collapsing whitespace", () => {
      expect(boundedErrorDetail(new TypeError("bad\n  input"))).toEqual({
        type: "TypeError",
        value: "bad input",
      });
    });

    it("caps long messages and sanitizes unusual type names", () => {
      const detail = boundedErrorDetail(new Error("e".repeat(MAX_TELEMETRY_MESSAGE_LENGTH + 30)));
      expect(detail.value).toHaveLength(MAX_TELEMETRY_MESSAGE_LENGTH);
      const weird = Object.assign(new Error("x"), { name: "Bad Name<script>" });
      expect(boundedErrorDetail(weird).type).toBe("Error");
    });

    it("handles strings, primitives, and objects without throwing", () => {
      expect(boundedErrorDetail("plain failure")).toEqual({
        type: "Error",
        value: "plain failure",
      });
      expect(boundedErrorDetail(null).value).toBe("(non-error thrown value)");
      expect(boundedErrorDetail(7).value).toBe("(non-error thrown value)");
      expect(boundedErrorDetail({ message: "object message" })).toEqual({
        type: "Error",
        value: "object message",
      });
      const throwing = {
        get name(): never {
          throw new Error("nope");
        },
        get message(): never {
          throw new Error("nope");
        },
      };
      expect(boundedErrorDetail(throwing)).toEqual({
        type: "Error",
        value: "(non-error thrown value)",
      });
    });

    it("falls back to a placeholder for an empty message", () => {
      expect(boundedErrorDetail(new Error("")).value).toBe("(no message)");
    });
  });
});
