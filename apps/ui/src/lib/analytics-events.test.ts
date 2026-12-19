import { afterEach, describe, expect, it, vi } from "vitest";

const captureEvent = vi.hoisted(() => vi.fn());

vi.mock("./analytics", () => ({ captureEvent }));

import {
  MAX_PRODUCT_EVENT_STRING_LENGTH,
  captureProductEvent,
  isMcpHarness,
  type ProductEventProperties,
} from "./analytics-events";

afterEach(() => captureEvent.mockReset());

describe("typed product events (#14206)", () => {
  it("forwards an MCP install-copy event with its harness and surface", () => {
    captureProductEvent("mcp_install_copied", { harness: "claude", surface: "home" });
    expect(captureEvent).toHaveBeenCalledWith("mcp_install_copied", {
      harness: "claude",
      surface: "home",
    });
  });

  it("forwards registry snippet-copy and watchlist events", () => {
    captureProductEvent("registry_snippet_copied", { language: "curl", row: "Subnet" });
    captureProductEvent("star_added", { kind: "subnet", watched_count: 2 });
    captureProductEvent("mcp_harness_selected", { harness: "cursor" });
    expect(captureEvent).toHaveBeenNthCalledWith(1, "registry_snippet_copied", {
      language: "curl",
      row: "Subnet",
    });
    expect(captureEvent).toHaveBeenNthCalledWith(2, "star_added", {
      kind: "subnet",
      watched_count: 2,
    });
    expect(captureEvent).toHaveBeenNthCalledWith(3, "mcp_harness_selected", {
      harness: "cursor",
    });
  });

  it("Ask submits carry only the question length, never the question text", () => {
    const properties: ProductEventProperties["ask_submitted"] = { question_length: 42 };
    captureProductEvent("ask_submitted", properties);
    expect(captureEvent).toHaveBeenCalledWith("ask_submitted", { question_length: 42 });
    expect(Object.keys(properties)).toEqual(["question_length"]);
  });

  it("caps long strings and drops non-primitive values before they reach analytics", () => {
    const long = "x".repeat(MAX_PRODUCT_EVENT_STRING_LENGTH + 20);
    captureProductEvent("registry_snippet_copied", {
      language: "curl",
      row: long,
      // A future caller bypassing types must still not leak objects/arrays.
      leaked: { token: "secret" },
      list: ["a", "b"],
      fn: () => "nope",
    } as unknown as ProductEventProperties["registry_snippet_copied"]);
    const [, sent] = captureEvent.mock.calls[0] as [string, Record<string, unknown>];
    expect(sent.row).toBe("x".repeat(MAX_PRODUCT_EVENT_STRING_LENGTH));
    expect(sent).not.toHaveProperty("leaked");
    expect(sent).not.toHaveProperty("list");
    expect(sent).not.toHaveProperty("fn");
  });

  it("drops non-finite numbers", () => {
    captureProductEvent("ask_submitted", {
      question_length: Number.NaN,
    });
    const [, sent] = captureEvent.mock.calls[0] as [string, Record<string, unknown>];
    expect(sent).not.toHaveProperty("question_length");
  });

  it("recognizes only catalog harnesses", () => {
    expect(isMcpHarness("claude")).toBe(true);
    expect(isMcpHarness("cursor")).toBe(true);
    expect(isMcpHarness("curl")).toBe(true);
    expect(isMcpHarness("other")).toBe(false);
    expect(isMcpHarness(undefined)).toBe(false);
    expect(isMcpHarness("<script>")).toBe(false);
  });
});
