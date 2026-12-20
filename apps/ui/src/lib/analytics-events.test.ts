import { afterEach, describe, expect, it, vi } from "vitest";

const captureEvent = vi.hoisted(() => vi.fn());

vi.mock("./analytics", () => ({ captureEvent }));

import {
  MAX_PRODUCT_EVENT_STRING_LENGTH,
  captureProductEvent,
  captureSearchOutcome,
  isMcpHarness,
  type ProductEventProperties,
} from "./analytics-events";
import { outboundLinkHost, watchOutboundLinks } from "./analytics-outbound";

afterEach(() => captureEvent.mockReset());

describe("typed product events (#14206)", () => {
  it("drops extra primitive fields from structurally compatible inputs", () => {
    const properties = {
      question_length: 12,
      question: "private input",
      account: "example",
      id: 8,
    };
    captureProductEvent("ask_submitted", properties);
    expect(captureEvent).toHaveBeenCalledWith("ask_submitted", { question_length: 12 });
  });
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

describe("search, export and comparison events (#14231)", () => {
  it("keeps measured zeroes distinct from failed searches and partial matches", () => {
    captureSearchOutcome("home", 8, 0, true);
    expect(captureEvent.mock.calls).toEqual([
      ["search_incomplete", { surface: "home", query_length: 8 }],
    ]);
    captureEvent.mockClear();
    captureSearchOutcome("palette", 0, 0, false);
    expect(captureEvent).not.toHaveBeenCalled();
    captureSearchOutcome("home", 8, 0, false);
    captureSearchOutcome("palette", 5, 2, true);
    expect(captureEvent).toHaveBeenNthCalledWith(1, "search_settled", {
      surface: "home",
      query_length: 8,
      result_count: 0,
    });
    expect(captureEvent).toHaveBeenNthCalledWith(2, "search_settled", {
      surface: "palette",
      query_length: 5,
      result_count: 2,
    });
  });

  it("a settled search carries its length and result count, never its text", () => {
    const properties: ProductEventProperties["search_settled"] = {
      surface: "palette",
      query_length: 7,
      result_count: 0,
    };
    captureProductEvent("search_settled", properties);
    expect(captureEvent).toHaveBeenCalledWith("search_settled", properties);
    expect(Object.keys(properties)).toEqual(["surface", "query_length", "result_count"]);
  });

  it("forwards selection, export and comparison events", () => {
    captureProductEvent("search_result_selected", {
      surface: "palette",
      kind: "subnet",
      external: false,
    });
    captureProductEvent("csv_exported", { row_count: 120 });
    captureProductEvent("comparison_viewed", { kind: "validators", entity_count: 3 });
    expect(captureEvent).toHaveBeenNthCalledWith(1, "search_result_selected", {
      surface: "palette",
      kind: "subnet",
      external: false,
    });
    expect(captureEvent).toHaveBeenNthCalledWith(2, "csv_exported", { row_count: 120 });
    expect(captureEvent).toHaveBeenNthCalledWith(3, "comparison_viewed", {
      kind: "validators",
      entity_count: 3,
    });
  });
});

describe("outbound links (#14231)", () => {
  const inside = (href: unknown) => ({ closest: () => ({ href }) });

  it("names the host a click leaves for and nothing else", () => {
    expect(
      outboundLinkHost(inside("https://docs.example.com/a/b?q=secret#frag"), "metagraph.sh"),
    ).toBe("docs.example.com");
    expect(outboundLinkHost(inside("http://example.org:8080/"), "metagraph.sh")).toBe(
      "example.org:8080",
    );
  });

  it("ignores a click that stays on the site or leaves by another scheme", () => {
    expect(outboundLinkHost(inside("https://metagraph.sh/subnets/1"), "metagraph.sh")).toBeNull();
    expect(outboundLinkHost(inside("mailto:someone@example.com"), "metagraph.sh")).toBeNull();
    expect(outboundLinkHost(inside("not a url"), "metagraph.sh")).toBeNull();
    expect(outboundLinkHost(inside(undefined), "metagraph.sh")).toBeNull();
  });

  it("ignores a click outside any link", () => {
    expect(outboundLinkHost({ closest: () => null }, "metagraph.sh")).toBeNull();
    expect(outboundLinkHost({}, "metagraph.sh")).toBeNull();
    expect(outboundLinkHost(null, "metagraph.sh")).toBeNull();
  });

  it("captures outbound clicks until removed", () => {
    const listeners = new Map<string, (event: unknown) => void>();
    vi.stubGlobal("document", {
      addEventListener: (name: string, fn: (event: unknown) => void) => listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
    });
    vi.stubGlobal("window", { location: { host: "metagraph.sh" } });
    try {
      const stop = watchOutboundLinks();
      listeners.get("click")?.({ target: inside("https://github.com/example/repo") });
      listeners.get("click")?.({ target: inside("https://metagraph.sh/chain") });
      expect(captureEvent).toHaveBeenCalledTimes(1);
      expect(captureEvent).toHaveBeenCalledWith("outbound_link_clicked", { host: "github.com" });
      stop();
      expect(listeners.has("click")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
