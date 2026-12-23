import { describe, expect, it } from "vitest";
import type { Block, ChainEvent, Extrinsic } from "@/lib/metagraphed/types";
import {
  CADENCE_BLOCK_LIMIT,
  CADENCE_SPAN,
  argDisplay,
  argRows,
  blockFactCells,
  blockFacts,
  cadencePoints,
  cadenceRange,
  confirmedSummary,
  dispatchOutcome,
  nestedCalls,
  eventArgRows,
  extrinsicEventsEmpty,
  eventExtrinsicHref,
  eventHref,
  eventsByPallet,
  extrinsicFacts,
  extrinsicTitle,
  eventNeighbourHrefs,
  extrinsicNeighbourHrefs,
  neighbourHrefs,
  shouldFetchCountedBlockDetail,
} from "./chain-detail-logic";

const at = (ms: number) => new Date(ms).toISOString();
const T = 1_800_000_000_000;

describe("cadenceRange", () => {
  it("keeps the centred request inside the blocks endpoint limit", () => {
    expect(CADENCE_BLOCK_LIMIT).toBeLessThanOrEqual(100);
    expect(CADENCE_BLOCK_LIMIT).toBe(2 * CADENCE_SPAN + 1);
  });

  it("spans the block either side", () => {
    expect(cadenceRange(1000)).toEqual([1000 - CADENCE_SPAN, 1000 + CADENCE_SPAN]);
  });

  it("clamps at genesis rather than asking for a negative block", () => {
    expect(cadenceRange(10, 50)).toEqual([0, 60]);
  });
});

describe("cadencePoints", () => {
  // Deliberately out of order, as the newest-first feed returns them.
  const blocks: Block[] = [
    { block_number: 103, block_hash: "0xc", observed_at: at(T + 36_000) },
    { block_number: 101, block_hash: "0xa", observed_at: at(T + 12_000) },
    { block_number: 102, block_hash: "0xb", observed_at: at(T + 24_000) },
    { block_number: 100, block_hash: "0x0", observed_at: at(T) },
  ];

  it("plots against the BLOCK NUMBER, ascending", () => {
    // Not against wall time: the x axis would then be spaced by the very
    // quantity the y axis measures, and a slow block would say it twice.
    expect(cadencePoints(blocks).map((p) => p.t)).toEqual([101, 102, 103]);
    expect(cadencePoints(blocks).every((p) => p.t === p.block)).toBe(true);
  });

  it("reports seconds", () => {
    expect(cadencePoints(blocks).map((p) => p.v)).toEqual([12, 12, 12]);
  });

  it("skips a gap in the feed rather than drawing one very slow block", () => {
    // 100 -> 103 is missing 101 and 102: the 36s difference is the indexer's,
    // not the chain's, and plotting it would be a claim about the chain.
    const sparse: Block[] = [
      { block_number: 100, block_hash: "0x0", observed_at: at(T) },
      { block_number: 103, block_hash: "0xc", observed_at: at(T + 36_000) },
    ];
    expect(cadencePoints(sparse)).toEqual([]);
  });

  it("drops a non-positive gap and a row with no timestamp", () => {
    const odd: Block[] = [
      { block_number: 1, block_hash: "0x1", observed_at: at(T) },
      { block_number: 2, block_hash: "0x2", observed_at: at(T) },
      { block_number: 3, block_hash: "0x3" },
    ];
    expect(cadencePoints(odd)).toEqual([]);
  });

  it("is empty for zero or one block", () => {
    expect(cadencePoints([])).toEqual([]);
    expect(cadencePoints([{ block_number: 1, block_hash: "0x1", observed_at: at(T) }])).toEqual([]);
  });
});

describe("eventsByPallet", () => {
  const events = [
    { pallet: "Balances", method: "Deposit" },
    { pallet: "System", method: "ExtrinsicSuccess" },
    { pallet: "Balances", method: "Transfer" },
    { pallet: "Balances", method: "Withdraw" },
    { pallet: null, method: "Orphan" },
    { pallet: "  ", method: "Blank" },
  ] as unknown as ChainEvent[];

  it("groups by pallet, largest first", () => {
    expect(eventsByPallet(events)).toEqual([
      { key: "Balances", label: "Balances", value: 3 },
      { key: "System", label: "System", value: 1 },
    ]);
  });

  it("breaks a tie on the name so the order does not flicker", () => {
    const tied = [{ pallet: "Zed" }, { pallet: "Alpha" }] as unknown as ChainEvent[];
    expect(eventsByPallet(tied).map((s) => s.key)).toEqual(["Alpha", "Zed"]);
  });

  it("is empty for no events", () => {
    expect(eventsByPallet([])).toEqual([]);
  });
});

describe("argRows", () => {
  it("preserves flat arguments without guessing a denomination", () => {
    expect(argRows({ amount: "99999999999999999", enabled: false })).toEqual([
      { key: "0-amount", name: "amount", value: "99999999999999999", type: null },
      { key: "1-enabled", name: "enabled", value: "false", type: null },
    ]);
  });
  it("keeps name, type and a stringified value", () => {
    expect(
      argRows([
        { name: "netuid", type: "NetUid", value: 32 },
        { name: "hotkey", type: "AccountId32", value: "5Dyir2" },
      ] as Extrinsic["call_args"]),
    ).toEqual([
      { key: "0-netuid", name: "netuid", type: "NetUid", value: "32" },
      { key: "1-hotkey", name: "hotkey", type: "AccountId32", value: "5Dyir2" },
    ]);
  });

  it("renders a structured argument as one compact JSON value", () => {
    // One argument, one row: splitting it would invent structure the call
    // does not have.
    const rows = argRows([{ name: "weights", value: [1, 2, 3] }] as Extrinsic["call_args"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.value).toBe("[1,2,3]");
  });

  it("names an unnamed argument by position rather than leaving it blank", () => {
    expect(argRows([{ value: 7 }] as Extrinsic["call_args"])[0]).toMatchObject({
      name: "arg 0",
      type: null,
      value: "7",
    });
  });

  it('shows an absent value as an em-dash, not as "undefined"', () => {
    expect(argRows([{ name: "a" }] as Extrinsic["call_args"])[0]!.value).toBe("—");
    expect(argRows([{ name: "b", value: null }] as Extrinsic["call_args"])[0]!.value).toBe("—");
  });

  it("keeps a false and a zero, which are values", () => {
    const rows = argRows([
      { name: "flag", value: false },
      { name: "n", value: 0 },
    ] as Extrinsic["call_args"]);
    expect(rows.map((r) => r.value)).toEqual(["false", "0"]);
  });

  it("is empty when the tier decoded no arguments", () => {
    expect(argRows(undefined)).toEqual([]);
    expect(argRows([] as Extrinsic["call_args"])).toEqual([]);
  });
});

describe("execution receipt", () => {
  it("keeps nested positions and opaque children across both encodings", () => {
    const leaf = { name: "Balances", values: [{ name: "transfer_keep_alive", values: {} }] };
    const proxy = { call_module: "Proxy", call_function: "proxy", call_args: { call: leaf } };
    expect(nestedCalls([{ name: "calls", value: [proxy, "0x00", leaf] }])).toEqual({
      complete: true,
      rows: [
        { path: "1", call: "Proxy.proxy" },
        { path: "1.1", call: "Balances.transfer_keep_alive" },
        { path: "2", call: "Undecoded call" },
        { path: "3", call: "Balances.transfer_keep_alive" },
      ],
    });
    expect(nestedCalls({}).rows).toEqual([]);
    expect(nestedCalls({ calls: Array(101).fill(leaf) }).complete).toBe(false);
  });
  it("distinguishes wrapper success from an interrupted batch and links the event", () => {
    const event = {
      pallet: "Utility",
      method: "BatchInterrupted",
      block_number: 10,
      event_index: 0,
    };
    expect(dispatchOutcome(true, [event])).toMatchObject({ href: "/events/10/0" });
    expect(
      dispatchOutcome(false, [{ ...event, pallet: "System", method: "ExtrinsicFailed" }])?.href,
    ).toBe("/events/10/0");
    expect(dispatchOutcome(false, [])?.href).toBeNull();
    expect(dispatchOutcome(null, [])?.message).toContain("not been decoded");
    expect(dispatchOutcome(true, [])).toBeNull();
  });
});

describe("confirmedSummary", () => {
  it("does not describe a failed or undecoded transfer as completed", () => {
    const call = { summary: "Transferred funds." } as Extrinsic;
    expect(confirmedSummary({ ...call, success: true })).toBe(call.summary);
    expect(confirmedSummary({ ...call, success: false })).toBeNull();
    expect(confirmedSummary(call)).toBeNull();
    expect(confirmedSummary(null)).toBeNull();
  });
});

describe("argDisplay", () => {
  it("shows all nine balance decimals when needed, including beyond safe integers", () => {
    expect(argDisplay("1", "TaoBalance").text).toBe("0.000000001τ");
    expect(argDisplay("9007199254740993", "Compact<TaoBalance>").text).toBe("9007199.254740993τ");
    expect(argDisplay("2500000000", "AlphaBalance").text).toBe("2.5 α");
    expect(argDisplay("0", "Compact<AlphaBalance>").text).toBe("0 α");
  });

  it("leaves untyped, invalid and unrelated values alone", () => {
    expect(argDisplay("1000000000", "u64").text).toBe("1000000000");
    expect(argDisplay("-1", "AlphaBalance").text).toBe("-1");
    expect(argDisplay("18446744073709551616", "TaoBalance").text).toBe("18446744073709551616");
  });

  it("summarises a list by its length and first items instead of cutting through it", () => {
    const dests = JSON.stringify(Array.from({ length: 200 }, (_, i) => i * 3));
    expect(argDisplay(dests)).toEqual({
      text: "200 items: 0, 3, 6, 9, 12, 15, …",
      identifier: false,
    });
    expect(argDisplay("[1,2]")).toEqual({ text: "2 items: 1, 2", identifier: false });
    expect(argDisplay('["5Dyir2"]')).toEqual({ text: "1 item: 5Dyir2", identifier: false });
    expect(argDisplay("[]")).toEqual({ text: "0 items", identifier: false });
  });

  it("truncates only a single hash or address token", () => {
    expect(argDisplay(`0x${"ab".repeat(32)}`).identifier).toBe(true);
    expect(argDisplay("5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u").identifier).toBe(true);
    expect(argDisplay("100")).toEqual({ text: "100", identifier: false });
    expect(argDisplay('{"netuid":8}')).toEqual({ text: '{"netuid":8}', identifier: false });
    expect(argDisplay("[not json")).toEqual({ text: "[not json", identifier: false });
  });
});

describe("an owner remark", () => {
  it("reads literally, whatever it resembles", () => {
    for (const text of [
      "[1,2]",
      "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u",
      "<a href=x>[link](https://example.com)</a>",
    ])
      expect(argDisplay(text, "Vec<u8>")).toEqual({ text, identifier: false });
    expect(argDisplay(`0x${"ab".repeat(32)}`, "Vec<u8>").identifier).toBe(true);
  });
});

describe("eventArgRows", () => {
  it("keeps object keys and full structured values", () => {
    expect(eventArgRows({ who: "5Dyir2", amount: { planck: "1000" } })).toEqual([
      { key: "who", name: "who", type: null, value: "5Dyir2" },
      { key: "amount", name: "amount", type: null, value: '{"planck":"1000"}' },
    ]);
  });

  it("preserves arrays, scalars and genuine zero values", () => {
    expect(eventArgRows([false, 0]).map((row) => row.value)).toEqual(["false", "0"]);
    expect(eventArgRows("decoded")).toEqual([
      { key: "value", name: "value", type: null, value: "decoded" },
    ]);
    expect(eventArgRows(null)).toEqual([]);
  });
});

describe("event links", () => {
  it("builds canonical event and originating-extrinsic links", () => {
    expect(eventHref({ block_number: 8_949_504, event_index: 159 })).toBe("/events/8949504/159");
    expect(eventExtrinsicHref({ block_number: 8_949_504, extrinsic_index: 13 })).toBe(
      "/extrinsics/8949504-13",
    );
  });

  it("never emits partial or invalid entity routes", () => {
    expect(eventHref({ block_number: 1, event_index: null })).toBeNull();
    expect(eventHref({ block_number: -1, event_index: 0 })).toBeNull();
    expect(eventExtrinsicHref({ block_number: 1, extrinsic_index: null })).toBeNull();
  });
});

const fmt = { count: (n: number) => String(n), tao: (n: number) => `${n}τ` };

describe("blockFacts", () => {
  it("states the counts and the spec version", () => {
    expect(
      blockFacts(
        {
          block_number: 1,
          block_hash: "0x1",
          extrinsic_count: 21,
          event_count: 164,
          spec_version: 448,
        } as Block,
        fmt,
      ).map((f) => [f.key, f.value]),
    ).toEqual([
      ["extrinsics", "21"],
      ["events", "164"],
      ["spec", "448"],
    ]);
  });

  it("never invents a size — the endpoint publishes none", () => {
    expect(blockFacts({ block_number: 1, block_hash: "0x1" } as Block, fmt)).toEqual([]);
  });

  it("keeps a genuine zero", () => {
    const facts = blockFacts(
      { block_number: 1, block_hash: "0x1", extrinsic_count: 0 } as Block,
      fmt,
    );
    expect(facts).toEqual([{ key: "extrinsics", label: "extrinsics", value: "0" }]);
  });

  it("is empty for no block", () => {
    expect(blockFacts(null, fmt)).toEqual([]);
  });
});

describe("blockFactCells", () => {
  it("lets the page draw the runtime spec, and nothing else", () => {
    const cells = blockFactCells(
      { block_number: 1, block_hash: "0x1", event_count: 5, spec_version: 448 } as Block,
      fmt,
      (value) => `[${value}]`,
    );
    expect(cells?.map((cell) => cell.value)).toEqual(["5", "[448]"]);
  });

  it("turns two or three block readings into a ruled metric ledger", () => {
    expect(
      blockFactCells(
        {
          block_number: 1,
          block_hash: "0x1",
          extrinsic_count: 21,
          event_count: 164,
          spec_version: 448,
        } as Block,
        fmt,
      ),
    ).toEqual([
      { label: "Extrinsics", value: "21" },
      { label: "Events", value: "164" },
      { label: "Runtime spec", value: "448" },
    ]);
  });

  it("keeps a lone known reading in the sentence rather than drawing a broken ledger", () => {
    expect(
      blockFactCells({ block_number: 1, block_hash: "0x1", event_count: 0 } as Block, fmt),
    ).toBe(undefined);
  });
});

describe("shouldFetchCountedBlockDetail", () => {
  it("skips only a header-confirmed zero", () => {
    expect(shouldFetchCountedBlockDetail(0)).toBe(false);
    expect(shouldFetchCountedBlockDetail(1)).toBe(true);
    expect(shouldFetchCountedBlockDetail(null)).toBe(true);
    expect(shouldFetchCountedBlockDetail(undefined)).toBe(true);
  });
});

describe("extrinsicFacts", () => {
  it("states block, result and fee", () => {
    expect(
      extrinsicFacts(
        { block_number: 8_713_384, success: false, fee_tao: 0.0021, tip_tao: 0 } as Extrinsic,
        fmt,
      ).map((f) => [f.key, f.value]),
    ).toEqual([
      ["block", `#${8_713_384}`],
      ["result", "failed"],
      ["fee", "0.0021τ"],
    ]);
  });

  it("omits the result when the tier has no reading, rather than saying failed", () => {
    const facts = extrinsicFacts({ block_number: 1, success: null } as Extrinsic, fmt);
    expect(facts.some((f) => f.key === "result")).toBe(false);
  });

  it("shows a tip only when there is one", () => {
    expect(
      extrinsicFacts({ tip_tao: 0.5 } as Extrinsic, fmt).find((f) => f.key === "tip")?.value,
    ).toBe("0.5τ");
    expect(extrinsicFacts({ tip_tao: 0 } as Extrinsic, fmt).some((f) => f.key === "tip")).toBe(
      false,
    );
  });
});

describe("extrinsicTitle", () => {
  it("is module.function when both are known", () => {
    expect(
      extrinsicTitle(
        { call_module: "SubtensorModule", call_function: "register_limit" } as Extrinsic,
        "0xab",
      ),
    ).toBe("SubtensorModule.register_limit");
  });

  it("falls back to the caller's string when the call is undecoded", () => {
    expect(extrinsicTitle(undefined, "0xab…cd")).toBe("0xab…cd");
    expect(extrinsicTitle({} as Extrinsic, "0xab…cd")).toBe("0xab…cd");
  });
});

describe("eventNeighbourHrefs", () => {
  it("links the nearest indices the block's record holds, in either order", () => {
    expect(eventNeighbourHrefs(100, 3, [5, 0, 3, 2, null, 9])).toEqual({
      prev: "/events/100/2",
      next: "/events/100/5",
    });
  });

  it("has no link past either end, nor without a block", () => {
    expect(eventNeighbourHrefs(100, 0, [0, 1])).toEqual({ prev: null, next: "/events/100/1" });
    expect(eventNeighbourHrefs(100, 1, [0, 1])).toEqual({ prev: "/events/100/0", next: null });
    expect(eventNeighbourHrefs(null, 1, [0, 1, 2])).toEqual({ prev: null, next: null });
    expect(eventNeighbourHrefs(-1, 1, [0, 1, 2])).toEqual({ prev: null, next: null });
  });
});

describe("extrinsicNeighbourHrefs", () => {
  it("links the previous index above zero and the next one inside the known count", () => {
    expect(extrinsicNeighbourHrefs(100, 2, 4)).toEqual({
      prev: "/extrinsics/100-1",
      next: "/extrinsics/100-3",
    });
    expect(extrinsicNeighbourHrefs(100, 0, 4)).toEqual({ prev: null, next: "/extrinsics/100-1" });
    expect(extrinsicNeighbourHrefs(100, 3, 4)).toEqual({ prev: "/extrinsics/100-2", next: null });
  });

  it("offers no next link while the count is unknown, and nothing without a position", () => {
    expect(extrinsicNeighbourHrefs(100, 2, null)).toEqual({
      prev: "/extrinsics/100-1",
      next: null,
    });
    expect(extrinsicNeighbourHrefs(null, 2, 4)).toEqual({ prev: null, next: null });
    expect(extrinsicNeighbourHrefs(100, undefined, 4)).toEqual({ prev: null, next: null });
  });
});

describe("neighbourHrefs", () => {
  it("builds both hrefs when both neighbours exist", () => {
    expect(neighbourHrefs(9, 11)).toEqual({ prev: "/blocks/9", next: "/blocks/11" });
  });

  it("returns null rather than /blocks/null at the head and at genesis", () => {
    expect(neighbourHrefs(null, 11).prev).toBeNull();
    expect(neighbourHrefs(9, undefined).next).toBeNull();
  });

  it("keeps block 0", () => {
    expect(neighbourHrefs(0, 1).prev).toBe("/blocks/0");
  });
});

describe("extrinsicEventsEmpty", () => {
  it("is the plain empty state when no tier holds anything", () => {
    expect(extrinsicEventsEmpty(0)).toBe("No events are decoded for this extrinsic.");
  });

  it("names the silent tier when account-event effects were decoded", () => {
    expect(extrinsicEventsEmpty(1)).toBe(
      "The raw event index holds no events for this call. The 1 economic effect above comes from the account-event tier, which is kept separately, so this call did emit events.",
    );
    expect(extrinsicEventsEmpty(3)).toContain("The 3 economic effects above");
  });
});
