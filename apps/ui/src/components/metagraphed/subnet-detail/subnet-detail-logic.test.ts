import { describe, expect, it } from "vitest";
import type {
  EmissionSplitPoint,
  SubnetEconomics,
  SubnetGammaState,
  SubnetMechanisms,
  SubnetServices,
  SwapQuote,
} from "@/lib/metagraphed/types";
import {
  goneNote,
  historyStart,
  registrationLabel,
  emissionSplitEmptyReason,
  sectionEmpty,
  openingLabel,
  emissionNotStarted,
  isDataTierUnavailable,
  poolReserveCells,
  commitmentSummary,
  gammaNote,
  gammaPricePoints,
  poolNote,
  swapFeeShare,
  stakerYieldShare,
  subnetHeroLinks,
  swapQuoteFacts,
  swapQuoteNote,
  mechanismShareRows,
  mechanismsNote,
  servicesNote,
  declaredSplitRows,
  activityKindRail,
  categoryTotals,
  changeOver,
  closePoints,
  emissionColumns,
  type EmissionColumn,
  emissionNeighbours,
  emissionRank,
  emissionTotals,
  domainPeers,
  surfaceRail,
  subnetUptimePct,
  topValidator,
  trailing,
  uptimeBySurface,
  uptimeSentence,
  volumeOver,
  windowDays,
  withoutSubnetPrefix,
  poolFlowFacts,
  poolFlowNote,
  weightDelegatesNote,
  basketsNote,
  weightSimilarityNote,
} from "./subnet-detail-logic";

const econ = (netuid: number, emission_share: number | undefined): SubnetEconomics => ({
  netuid,
  emission_share,
});

describe("windowDays", () => {
  it("maps every window to its day count", () => {
    expect([windowDays("7d"), windowDays("30d"), windowDays("90d")]).toEqual([7, 30, 90]);
  });
});

describe("emissionRank", () => {
  it("ranks by share, highest first", () => {
    const rows = [econ(1, 0.1), econ(2, 0.3), econ(3, 0.2)];
    expect(emissionRank(rows, 2)).toBe(1);
    expect(emissionRank(rows, 3)).toBe(2);
    expect(emissionRank(rows, 1)).toBe(3);
  });

  it("ranks a subnet with no share LAST rather than dropping it", () => {
    // The whole point: a subnet earning nothing is still on the list, and
    // excluding it would silently promote everyone below it by one.
    const rows = [econ(1, 0.1), econ(2, undefined), econ(3, 0.2)];
    expect(emissionRank(rows, 2)).toBe(3);
    expect(emissionRank(rows, 1)).toBe(2);
  });

  it("leaves root out of the ranking: it is paid no emission share", () => {
    const rows = [econ(0, undefined), econ(1, 0.1), econ(2, 0.3)];
    expect(emissionRank(rows, 0)).toBeNull();
    expect(emissionRank(rows, 1)).toBe(2);
  });

  it("ties share the same rank", () => {
    expect(emissionRank([econ(1, 0.2), econ(2, 0.2)], 2)).toBe(1);
  });

  it("returns null for an unknown netuid and an empty list", () => {
    expect(emissionRank([econ(1, 0.2)], 99)).toBeNull();
    expect(emissionRank([], 1)).toBeNull();
  });
});

describe("changeOver", () => {
  it("measures first to last across the finite values", () => {
    expect(changeOver([10, null, 15])).toBeCloseTo(0.5);
  });

  it("refuses to divide by a zero baseline", () => {
    expect(changeOver([0, 5])).toBeNull();
    expect(changeOver([])).toBeNull();
  });
});

describe("closePoints", () => {
  const candles = [
    { bucket_start: 300, close: 3 },
    { bucket_start: 100, close: 1 },
    { bucket_start: 200, close: 2 },
  ];

  it("puts the newest-first API order back into time order", () => {
    expect(closePoints(candles, 10).map((p) => p.v)).toEqual([1, 2, 3]);
  });

  it("keeps the LAST n days, not the first", () => {
    expect(closePoints(candles, 2).map((p) => p.v)).toEqual([2, 3]);
  });

  it("drops candles with no close", () => {
    expect(closePoints([...candles, { bucket_start: 400 }], 10)).toHaveLength(3);
  });
});

describe("volumeOver", () => {
  it("sums the window and returns null when there is nothing to sum", () => {
    const candles = [
      { bucket_start: 1, volume_tao: 2 },
      { bucket_start: 2, volume_tao: 3 },
    ];
    expect(volumeOver(candles, 10)).toBe(5);
    expect(volumeOver(candles, 1)).toBe(3);
    expect(volumeOver([], 10)).toBeNull();
  });
});

describe("trailing", () => {
  it("sorts by day and keeps the tail", () => {
    const points = [{ snapshot_date: "2026-01-03" }, { snapshot_date: "2026-01-01" }];
    expect(trailing(points, 1)).toEqual([{ snapshot_date: "2026-01-03" }]);
  });
});

describe("emissionColumns", () => {
  // A day of 7200 α with an 18% owner cut: 1296 α to the owner, 5904 α to
  // the UID set. The *_alpha sums are ONE TEMPO (here 1/20th of the day) and
  // must not reach the chart.
  const point = (over: Partial<EmissionSplitPoint>): EmissionSplitPoint => ({
    snapshot_date: "2026-08-01",
    total_alpha: 7200,
    owner_alpha: 1296,
    removed_alpha: 0,
    gamma_alpha: 0,
    validator_share_of_uid: 0.5,
    miner_share_of_uid: 0.4,
    burned_share_of_uid: 0.1,
    validator_alpha: 147.6,
    miner_alpha: 118.08,
    burned_alpha: 29.52,
    ...over,
  });
  const value = (column: EmissionColumn | undefined, key: string) =>
    column?.segments.find((s) => s.key === key)?.value;

  it("draws a day's legs: the owner's cut and the UID shares of what it leaves", () => {
    const [column] = emissionColumns([point({})]);
    expect(column?.segments.map((s) => s.key)).toEqual([
      "owner",
      "validators",
      "miners",
      "burned",
      "gamma",
    ]);
    expect(value(column, "owner")).toBe(1296);
    expect(value(column, "validators")).toBeCloseTo(2952);
    expect(value(column, "miners")).toBeCloseTo(2361.6);
    expect(value(column, "burned")).toBeCloseTo(590.4);
    // The whole day, not a tempo of it beside a day of the owner.
    expect(column?.total).toBeCloseTo(7200);
    expect(column?.axisLabel).toBe("08-01");
  });

  it("takes the declared burn/recycle as burned and gamma as its own leg", () => {
    const [column] = emissionColumns([point({ removed_alpha: 720, gamma_alpha: 360 })]);
    // 7200 - 1296 - 720 - 360 = 4824 distributable.
    expect(value(column, "validators")).toBeCloseTo(2412);
    expect(value(column, "burned")).toBeCloseTo(482.4 + 720);
    expect(value(column, "gamma")).toBe(360);
    expect(column?.total).toBeCloseTo(7200);
  });

  it("drops a day with no daily total or owner leg rather than guessing one", () => {
    expect(emissionColumns([point({ total_alpha: null })])).toEqual([]);
    expect(emissionColumns([point({ owner_alpha: null })])).toEqual([]);
  });

  it("drops a day that paid nothing rather than drawing an empty column", () => {
    // An all-zero column reads as "this subnet paid nobody" -- a different
    // claim from "we have no reading for that day".
    expect(emissionColumns([point({ total_alpha: 0, owner_alpha: 0 })])).toEqual([]);
  });

  it("treats a missing share as zero within a day that did measure", () => {
    const [column] = emissionColumns([point({ burned_share_of_uid: null })]);
    expect(value(column, "burned")).toBe(0);
    expect(value(column, "validators")).toBeCloseTo(2952);
  });

  it("totals across days, shares them to one, and lists gamma only when paid", () => {
    const totals = emissionTotals(
      emissionColumns([point({}), point({ snapshot_date: "2026-08-02" })]),
    );
    expect(totals[0]).toMatchObject({ key: "validators" });
    expect(totals[0]?.value).toBeCloseTo(5904);
    expect(totals.map((t) => t.key)).not.toContain("gamma");
    expect(totals.reduce((acc, t) => acc + t.share, 0)).toBeCloseTo(1);
    const withGamma = emissionTotals(emissionColumns([point({ gamma_alpha: 360 })]));
    expect(withGamma.map((t) => t.key)).toContain("gamma");
  });
});

describe("topValidator", () => {
  it("picks the largest stake and survives rows with none", () => {
    const best = topValidator([
      { uid: 1, stake_tao: 5 },
      { uid: 2 },
      { uid: 3, stake_tao: 9 },
    ] as never);
    expect(best?.uid).toBe(3);
    expect(topValidator([])).toBeNull();
  });
});

describe("surfaceRail / uptimeBySurface", () => {
  const surfaces = [
    { id: "a", name: "A", kind: "docs", url: "https://a.example", public_safe: true },
    { id: "b", name: "B", kind: "openapi", url: "https://b.example", public_safe: true },
    { id: "c", name: "C", kind: "sse", url: "https://c.example", public_safe: false },
    { id: "d", name: "D", kind: "sdk" },
  ] as never;

  it("converts probe ratios to percentages", () => {
    expect(uptimeBySurface([{ surface_id: "a", uptime_ratio: 0.5 }]).get("a")).toBe(50);
  });

  it("ignores a surface with no reading rather than recording zero", () => {
    expect(uptimeBySurface([{ surface_id: "a", uptime_ratio: null }]).size).toBe(0);
  });

  it("keeps an unprobed surface with a null value, ranked below the measured", () => {
    const rail = surfaceRail(surfaces, uptimeBySurface([{ surface_id: "a", uptime_ratio: 0.9 }]));
    expect(rail.map((row) => row.key)).toEqual(["a", "b"]);
    expect(rail[0]?.value).toBe(90);
    expect(rail[1]?.value).toBeNull();
  });

  it("never rails a surface that is not public-safe or has no URL", () => {
    const keys = surfaceRail(surfaces, new Map()).map((row) => row.key);
    expect(keys).not.toContain("c");
    expect(keys).not.toContain("d");
  });
});

describe("subnet uptime summary", () => {
  it("prefers the API's sample-weighted aggregate", () => {
    expect(
      subnetUptimePct({
        reliability: { uptime_ratio: 0.9985 },
        surfaces: [{ surface_id: "a", samples: 10, uptime_ratio: 0.5, days: [] }],
      }),
    ).toBeCloseTo(99.85);
  });

  it("reconstructs a weighted aggregate when an older response omits it", () => {
    expect(
      subnetUptimePct({
        surfaces: [
          { surface_id: "a", samples: 90, uptime_ratio: 1, days: [] },
          {
            surface_id: "b",
            reliability: { sample_count: 10, uptime_ratio: 0.5 },
            days: [],
          },
          { surface_id: "ignored", uptime_ratio: 0, days: [] },
        ],
      }),
    ).toBeCloseTo(95);
  });

  it("does not invent an aggregate without usable samples", () => {
    expect(subnetUptimePct(null)).toBeNull();
    expect(subnetUptimePct({ surfaces: [] })).toBeNull();
  });

  it("never calls a loading or failed read unprobed", () => {
    expect(uptimeSentence(null, "pending")).toBe("Loading 90d uptime");
    expect(uptimeSentence(null, "error")).toBe("90d uptime unavailable");
    expect(uptimeSentence(null, "ready")).toBe("Not yet probed");
    expect(uptimeSentence(99.85, "ready")).toBe("99.8% up over 90d");
  });
});

describe("peers", () => {
  const rows = [econ(1, 0.5), econ(2, 0.4), econ(3, 0.3), econ(4, 0.2), econ(5, 0.1)];

  it("orders a domain's members by emission", () => {
    expect(domainPeers(rows, [3, 1], 10).map((r) => r.netuid)).toEqual([1, 3]);
  });

  it("centres the neighbour window on the subnet", () => {
    expect(emissionNeighbours(rows, 3, 3).map((r) => r.netuid)).toEqual([2, 3, 4]);
  });

  it("clamps the neighbour window at both ends of the ranking", () => {
    expect(emissionNeighbours(rows, 1, 3).map((r) => r.netuid)).toEqual([1, 2, 3]);
    expect(emissionNeighbours(rows, 5, 3).map((r) => r.netuid)).toEqual([3, 4, 5]);
  });

  it("falls back to the head of the ranking for an unknown netuid", () => {
    expect(emissionNeighbours(rows, 99, 2).map((r) => r.netuid)).toEqual([1, 2]);
  });
});

describe("activityKindRail", () => {
  const kinds = [
    { event_kind: "WeightsSet", category: "consensus", event_count: 10, hotkey_count: 3 },
    { event_kind: "TimelockedWeightsCommitted", category: "consensus", event_count: 30 },
    { event_kind: "StakeAdded", category: "stake", event_count: 5, coldkey_count: 9 },
    { event_kind: "Nothing", category: "stake", event_count: 0 },
  ];

  it("rails the kinds busiest first", () => {
    expect(activityKindRail(kinds).map((k) => k.key)).toEqual([
      "TimelockedWeightsCommitted",
      "WeightsSet",
      "StakeAdded",
    ]);
  });

  it("drops a kind that never fired rather than railing it at zero", () => {
    // An empty rail row claims the kind is possible here and idle, which is a
    // stronger statement than "it did not appear in this window".
    expect(activityKindRail(kinds).map((k) => k.key)).not.toContain("Nothing");
  });

  it("carries the actor counts into the tooltip", () => {
    const [, weights] = activityKindRail(kinds);
    expect(weights?.detail).toEqual([
      { key: "category", label: "Category", value: "consensus" },
      { key: "hotkeys", label: "Hotkeys", value: "3" },
      { key: "coldkeys", label: "Coldkeys", value: "0" },
    ]);
  });
});

describe("categoryTotals", () => {
  it("shares the categories to one, busiest first", () => {
    const totals = categoryTotals([
      { category: "stake", event_count: 25 },
      { category: "consensus", event_count: 75 },
      { category: "registration", event_count: 0 },
    ]);
    expect(totals.map((t) => t.key)).toEqual(["consensus", "stake"]);
    expect(totals[0]?.share).toBeCloseTo(0.75);
  });

  it("shares nothing when nothing happened", () => {
    expect(categoryTotals([])).toEqual([]);
  });
});

describe("withoutSubnetPrefix", () => {
  it("drops the subnet's own name from the front of a surface name", () => {
    expect(withoutSubnetPrefix("BlockMachine blocks API", "blockmachine")).toBe("blocks API");
  });

  it("eats the separator the prefix leaves behind", () => {
    expect(withoutSubnetPrefix("Apex: docs", "Apex")).toBe("docs");
    expect(withoutSubnetPrefix("Apex - docs", "Apex")).toBe("docs");
  });

  it("keeps the label when stripping would leave nothing", () => {
    expect(withoutSubnetPrefix("blockmachine", "blockmachine")).toBe("blockmachine");
  });

  it("leaves a label that does not start with the name, and needs a name to act", () => {
    expect(withoutSubnetPrefix("Grafana dashboard", "Apex")).toBe("Grafana dashboard");
    expect(withoutSubnetPrefix("Apex docs")).toBe("Apex docs");
  });
});

describe("declaredSplitRows", () => {
  const split = {
    burn: 0,
    recycle: 0,
    owner: 0.18,
    validator: 0.36,
    miner: 0.36,
    gamma_shares: [{ target_netuid: 51, share: 0.1 }],
    is_default: false,
    valid_from: 9_602_145,
  };

  it("is one row a recipient the subnet uses, largest first, gamma named by its target", () => {
    expect(declaredSplitRows(split).map((row) => [row.label, row.share])).toEqual([
      ["Validators", 0.36],
      ["Miners", 0.36],
      ["Owner", 0.18],
      ["Gamma, SN51", 0.1],
    ]);
  });

  it("folds burn and recycle into one row, and draws no split it was not given", () => {
    const burning = { ...split, burn: 0.11, recycle: 0.01, gamma_shares: [] };
    expect(declaredSplitRows(burning).find((row) => row.key === "burn")?.share).toBeCloseTo(0.12);
    expect(declaredSplitRows(null)).toEqual([]);
  });
});

describe("commitmentSummary", () => {
  const field = (kind: string, extra: Partial<{ text: string; reveal_round: number }> = {}) => ({
    kind,
    hex: null,
    text: extra.text ?? null,
    reveal_round: extra.reveal_round ?? null,
  });

  it("reads printable fields as their text, joined", () => {
    expect(
      commitmentSummary(
        [field("raw", { text: "v2|model" }), field("raw", { text: "https://x" })],
        [],
      ),
    ).toBe("v2|model · https://x");
  });

  it("names what every other field is", () => {
    expect(
      commitmentSummary(
        [
          field("sha256"),
          field("timelock", { reveal_round: 42 }),
          field("timelock"),
          field("timelock_failed"),
          field("reset_bonds"),
          field("none"),
          field("big_raw"),
        ],
        [],
      ),
    ).toBe(
      "SHA-256 hash · timelocked until round 42 · timelocked · timelock that failed to reveal · bonds reset · big_raw bytes",
    );
  });

  it("falls back to the newest reveal, then to empty", () => {
    expect(
      commitmentSummary(
        [],
        [
          { block: 5, text: "old" },
          { block: 9, text: "new" },
        ],
      ),
    ).toBe("revealed: new");
    expect(commitmentSummary([], [{ block: 1, text: null }])).toBe("revealed: binary payload");
    expect(commitmentSummary([field("none")], [])).toBe("empty");
  });

  it("is bounded", () => {
    const line = commitmentSummary([field("raw", { text: "x".repeat(500) })], [], 20);
    expect(line).toHaveLength(20);
    expect(line.endsWith("…")).toBe(true);
  });
});

describe("mechanisms evidence", () => {
  const registry = (count: number | null, shares: (number | null)[]): SubnetMechanisms => ({
    netuid: 68,
    mechanism_count: count,
    captured_at: count === null ? null : "2026-11-28T19:00:00.000Z",
    mechanisms: shares.map((share, mechid) => ({
      mechid,
      emission_split: share,
      consensus_mode: "yuma",
      captured_at: "2026-11-28T19:00:00.000Z",
    })),
  });

  it("declines before a capture is observed", () => {
    expect(mechanismShareRows(undefined)).toEqual([]);
    expect(mechanismShareRows(registry(null, []))).toEqual([]);
    expect(mechanismsNote(undefined)).toBe("No capture observed yet · chain-direct");
    expect(mechanismsNote(registry(null, []))).toBe("No capture observed yet · chain-direct");
  });

  it("says a single mechanism carries the whole emission, and draws nothing", () => {
    expect(mechanismShareRows(registry(1, [1]))).toEqual([]);
    expect(mechanismsNote(registry(1, [1]))).toBe(
      "One mechanism, which carries all of this subnet's emission · chain-direct",
    );
  });

  it("draws each mechanism's share when the subnet runs more than one", () => {
    expect(mechanismShareRows(registry(2, [0.7143, 0.2857]))).toEqual([
      { key: "mechanism-0", label: "Mechanism 0", share: 0.7143 },
      { key: "mechanism-1", label: "Mechanism 1", share: 0.2857 },
    ]);
    expect(mechanismsNote(registry(2, [0.7143, 0.2857]))).toBe("2 mechanisms · chain-direct");
  });

  it("keeps a share the capture did not carry as null, never 0", () => {
    expect(mechanismShareRows(registry(2, [null, 0.5]))[0]?.share).toBeNull();
  });
});

describe("servicesNote", () => {
  const registry = (count: number | null): SubnetServices => ({
    netuid: 19,
    service_count: count,
    captured_at: count === null ? null : "2026-11-28T18:46:32.612Z",
    services: Array.from({ length: count ?? 0 }, (_, i) => ({
      hotkey: `hotkey-${i}`,
      service_url: `https://example.com/${i}`,
      set_at: null,
      captured_at: "2026-11-28T18:46:32.612Z",
    })),
  });

  it("keeps the decline apart from a read that found nothing", () => {
    expect(servicesNote(undefined)).toBe("No capture observed yet · chain-direct");
    expect(servicesNote(registry(null))).toBe("No capture observed yet · chain-direct");
    expect(servicesNote(registry(0))).toBe(
      "No service bound at the last whole read · chain-direct",
    );
  });

  it("counts the bindings", () => {
    expect(servicesNote(registry(1))).toBe("1 service bound · chain-direct");
    expect(servicesNote(registry(3))).toBe("3 services bound · chain-direct");
  });
});

describe("gamma evidence", () => {
  const state = (overrides: Partial<SubnetGammaState> = {}): SubnetGammaState => ({
    enabled: true,
    price: "140774116426904167",
    emission: null,
    pending_emission: "0",
    unconverted_emission: "0",
    whitelisted: true,
    captured_at: "2026-12-01T11:16:08.608Z",
    ...overrides,
  });

  it("draws the served series oldest first, from the raw U64F64 bits", () => {
    const points = gammaPricePoints([
      state({ price: "140777253876209913", captured_at: "2026-12-01T12:01:16.953Z" }),
      state({ price: "140774116426904167", captured_at: "2026-12-01T11:16:08.608Z" }),
    ]);
    expect(points.map((point) => point.t)).toEqual([
      Date.parse("2026-12-01T11:16:08.608Z"),
      Date.parse("2026-12-01T12:01:16.953Z"),
    ]);
    expect(points[0]!.v).toBeCloseTo(0.007_631_380_142_988_841, 15);
    expect(points[1]!.v).toBeGreaterThan(points[0]!.v);
  });

  it("leaves out a capture whose price or stamp does not read, rather than drawing zero", () => {
    expect(
      gammaPricePoints([
        state({ price: null }),
        state({ captured_at: null }),
        state({ captured_at: "not a time" }),
        state({ price: "0", captured_at: "2026-12-01T10:00:00.000Z" }),
      ]),
    ).toEqual([{ t: Date.parse("2026-12-01T10:00:00.000Z"), v: 0 }]);
  });

  it("declines before a capture is observed", () => {
    expect(gammaNote(null, null)).toBe("No gamma capture observed yet · chain-direct");
    expect(gammaNote(undefined, 3)).toBe("No gamma capture observed yet · chain-direct");
  });

  it("states the flags, the raw bits and the capture count", () => {
    expect(gammaNote(state(), 322)).toBe(
      "Gamma on · whitelisted for gamma emission · raw price 140774116426904167 (U64F64 bits) · 322 captures · chain-direct",
    );
    expect(gammaNote(state({ enabled: false, whitelisted: false }), 1)).toBe(
      "Gamma off · not whitelisted for gamma emission · raw price 140774116426904167 (U64F64 bits) · 1 capture · chain-direct",
    );
  });

  it("calls a flag the capture did not carry not captured, never off", () => {
    expect(gammaNote(state({ enabled: null, whitelisted: null, price: null }), null)).toBe(
      "Gamma switch not captured · emission whitelist not captured · price not captured · chain-direct",
    );
  });

  it("says when the price history did not load", () => {
    expect(gammaNote(state(), 322, true)).toContain("· price history unavailable · chain-direct");
  });
});

describe("subnetHeroLinks", () => {
  it("names each published address once, in reading order", () => {
    expect(
      subnetHeroLinks({
        website: "https://example.com",
        homepage: "https://example.com/home",
        docs: "https://docs.example.com",
        repo: "https://github.com/example/subnet",
        dashboard: "https://dash.example.com",
      }),
    ).toEqual([
      { label: "Website", href: "https://example.com" },
      { label: "Docs", href: "https://docs.example.com" },
      { label: "Repository", href: "https://github.com/example/subnet" },
      { label: "Dashboard", href: "https://dash.example.com" },
    ]);
  });

  it("falls back to the homepage and drops a repeated or blank address", () => {
    expect(
      subnetHeroLinks({
        website: "  ",
        homepage: "https://example.com",
        docs: " https://example.com ",
        repo: "   ",
        dashboard: "not a URL",
      }),
    ).toEqual([{ label: "Website", href: "https://example.com" }]);
    expect(subnetHeroLinks({})).toEqual([]);
  });
});

describe("pool evidence", () => {
  it("reads the fee rate in parts of 65,535", () => {
    expect(swapFeeShare(33)).toBeCloseTo(0.000_503_5, 7);
    expect(swapFeeShare(65_535)).toBe(1);
    expect(swapFeeShare(0)).toBe(0);
    expect(swapFeeShare(null)).toBeNull();
  });

  it("reads the measured staker yield in basis points a year", () => {
    expect(stakerYieldShare(2741.9)).toBeCloseTo(0.274_19, 7);
    expect(stakerYieldShare(0)).toBe(0);
    // Not sampled yet is no reading, never a yield of zero.
    expect(stakerYieldShare(undefined)).toBeNull();
    expect(stakerYieldShare(null)).toBeNull();
    expect(stakerYieldShare(Number.NaN)).toBeNull();
  });

  it("keeps each capture's decline apart from the other's reading", () => {
    const swap = {
      tao_reservoir: "1",
      alpha_reservoir: "1",
      fee_rate: 33,
      captured_at: "2026-12-01T11:50:48.111Z",
    };
    const assets = {
      total_issuance: "1461002018928818",
      burned: "1021892529866405",
      recycled: "34430037",
      captured_at: "2026-12-01T11:50:48.111Z",
    };
    expect(poolNote(null, null)).toBe(
      "No pool or alpha accounting capture observed yet · chain-direct",
    );
    expect(poolNote(null, assets)).toBe(
      "Pool reservoirs not captured yet · alpha accounting at its last capture · chain-direct",
    );
    expect(poolNote(swap, null)).toBe(
      "Pool reservoirs at their last capture · alpha accounting not captured yet · chain-direct",
    );
    expect(poolNote(swap, assets)).toBe(
      "Pool reservoirs at their last capture · alpha accounting at its last capture · chain-direct",
    );
  });
});

describe("pool flow", () => {
  const sample = {
    block_number: 9_000_300,
    observed_at: "2026-12-01T00:00:00.000Z",
    values: {
      tao_in_emission: "500000000",
      tao_flow: "-7000000000",
      ema_tao_flow: "2500000000.5",
      volume: "340282366920938463463374607431768211455",
      alpha_in_emission: "x",
    },
    fee_rate: 33,
  };

  it("reads per-block emissions, signed flows and a volume past u64", () => {
    expect(poolFlowFacts(null)).toEqual([]);
    const facts = Object.fromEntries(
      poolFlowFacts(sample)
        .flat()
        .map((f) => [f.label, f.value]),
    );
    expect(facts["TAO in / block"]).toMatch(/^0\.50*τ$/);
    expect(facts["Net TAO flow"]).toMatch(/^−7\.00*τ$/);
    expect(facts["TAO flow EMA"]).toMatch(/^\+2\.50*τ$/);
    expect(facts["Alpha in / block"]).toBe("—");
    expect(facts["Volume"]).not.toBe("—");
    expect(facts["Owner cut accrued"]).toBe("—");
  });

  it("says where the sample stands", () => {
    expect(poolFlowNote(undefined)).toBe("No pool sample held yet · chain-direct");
    expect(poolFlowNote(sample)).toBe("Sampled at block 9,000,300 · chain-direct");
  });

  it("says what the delegate capture holds", () => {
    expect(weightDelegatesNote(null)).toBe(
      "No weight-delegate capture observed yet · chain-direct",
    );
    expect(weightDelegatesNote({ observed_block: 12, delegate_count: 1, delegates: [] })).toBe(
      "1 delegation · block 12 · chain-direct",
    );
    expect(weightDelegatesNote({ observed_block: 12, delegate_count: null, delegates: [] })).toBe(
      "0 delegations · block 12 · chain-direct",
    );
  });

  it("says what the weight similarity measured, and declines on no capture", () => {
    const reading = {
      validator_count: 12,
      pair_count: 66,
      near_identical_threshold: 0.99,
      mean_cosine: 0.8,
      median_cosine: 0.8125,
      near_identical_pairs: 3,
      near_identical_share: 0.045455,
      captured_at: "2026-12-02T00:00:00.000Z",
      pairs: [],
    };
    expect(weightSimilarityNote(null)).toBe("No weight capture observed yet · state.weights");
    expect(weightSimilarityNote({ ...reading, validator_count: null })).toBe(
      "No weight capture observed yet · state.weights",
    );
    expect(weightSimilarityNote(reading)).toBe(
      "12 validators · median cosine 0.813 · 3 of 66 pairs at or above 0.99 · state.weights",
    );
    expect(
      weightSimilarityNote({
        ...reading,
        validator_count: 1,
        pair_count: 0,
        mean_cosine: null,
        median_cosine: null,
      }),
    ).toBe("1 validator compared · state.weights");
  });
});

describe("swap quotes", () => {
  const stake: SwapQuote = {
    block_number: 7_000_000,
    spot_price: "5291014",
    quote: {
      tao_amount: "999496453",
      alpha_amount: "188895382933",
      tao_fee: "503547",
      alpha_fee: "0",
      tao_slippage: "0",
      alpha_slippage: "104288290",
    },
  };

  it("is nothing when neither direction quoted", () => {
    expect(swapQuoteFacts(null, { ...stake, block_number: null, quote: null })).toBeNull();
  });

  it("reads slippage as a share of what the swap would have fetched at spot", () => {
    const facts = swapQuoteFacts(stake, null)!;
    expect(facts.map((fact) => fact.label)).toEqual([
      "1τ stakes to",
      "Stake slippage",
      "1α unstakes to",
      "Swap fee on 1τ",
    ]);
    expect(facts[1].value).toBe("0.06%");
    expect(facts[2]?.value).toBe("—");
  });

  it("names the block, or says the runtime gave no quote", () => {
    expect(swapQuoteNote(stake)).toBe("Quoted by the runtime at block 7,000,000");
    expect(swapQuoteNote({ ...stake, block_number: null })).toBe("No quote from the runtime");
  });
});

describe("basketsNote", () => {
  const base = { holdings_block: "9625700", held: [], targeted: [] };

  it("keeps the decline, a missing holdings capture and a measured zero apart", () => {
    expect(basketsNote(undefined)).toBe("No basket capture observed yet · chain-direct");
    expect(basketsNote({ ...base, held_count: null, target_count: null })).toBe(
      "No basket capture observed yet · chain-direct",
    );
    expect(basketsNote({ ...base, holdings_block: null, held_count: null, target_count: 0 })).toBe(
      "No holdings capture yet · none targets it · chain-direct",
    );
    expect(basketsNote({ ...base, held_count: 0, target_count: 0 })).toBe(
      "No fund holds this subnet at block 9625700 · none targets it · chain-direct",
    );
  });

  it("counts holders and targeters separately", () => {
    expect(basketsNote({ ...base, held_count: 1, target_count: 1 })).toBe(
      "1 fund holds this subnet at block 9625700 · 1 targets it · chain-direct",
    );
    expect(basketsNote({ ...base, held_count: 12, target_count: 3 })).toBe(
      "12 funds hold this subnet at block 9625700 · 3 target it · chain-direct",
    );
  });
});

describe("poolReserveCells", () => {
  const sample = (values: Record<string, string | null>) => ({
    block_number: 1,
    observed_at: "2026-12-07T07:46:36.616Z",
    values,
    fee_rate: 33,
  });
  it("reads the pool's own reserves, the pair its price is the ratio of", () => {
    const [tao, alpha] = poolReserveCells(
      sample({ tao_in: "188649396303320", alpha_in: "3231359545624517" }),
    );
    expect(tao.label).toBe("TAO in pool");
    expect(tao.value).toContain("188");
    expect(tao.value).not.toBe("0τ");
    expect(alpha.label).toBe("Alpha in pool");
    expect(alpha.value).toContain("3.23");
  });
  it("a missing sample or field is a dash, never a zero", () => {
    expect(poolReserveCells(null).map((cell) => cell.value)).toEqual(["—", "—"]);
    expect(poolReserveCells(sample({ tao_in: null })).map((cell) => cell.value)).toEqual([
      "—",
      "—",
    ]);
  });
});

describe("emissionNotStarted", () => {
  it("is true only for a non-root row whose first emission block is null", () => {
    expect(emissionNotStarted({ netuid: 134, first_emission_block: null }, 134)).toBe(true);
    expect(emissionNotStarted({ netuid: 64, first_emission_block: 4_800_000 }, 64)).toBe(false);
    expect(emissionNotStarted({ netuid: 0, first_emission_block: null }, 0)).toBe(false);
    // A row that omits the field proves nothing.
    expect(emissionNotStarted({ netuid: 134 }, 134)).toBe(false);
    expect(emissionNotStarted(null, 134)).toBe(false);
  });
});

describe("isDataTierUnavailable", () => {
  it("recognises only the declined-tier code", () => {
    expect(isDataTierUnavailable({ code: "data_tier_unavailable" })).toBe(true);
    expect(isDataTierUnavailable({ code: "not_found" })).toBe(false);
    expect(isDataTierUnavailable(new Error("boom"))).toBe(false);
    expect(isDataTierUnavailable(null)).toBe(false);
  });
});

describe("openingLabel", () => {
  const now = Date.parse("2026-12-07T08:00:00Z");
  it("names the window when the series reaches back across it", () => {
    expect(openingLabel("Total stake", "30d", Date.parse("2026-11-07T00:00:00Z"), now)).toBe(
      "Total stake 30d ago",
    );
    expect(openingLabel("Alpha price", "7d", Date.parse("2026-12-01T00:00:00Z"), now)).toBe(
      "Alpha price 7d ago",
    );
  });
  it("names the opening day when the series begins inside the window", () => {
    expect(openingLabel("Total stake", "30d", Date.parse("2026-12-02T00:00:00Z"), now)).toBe(
      "Total stake on Dec 2",
    );
  });
  it("falls back to the window when no opening point exists", () => {
    expect(openingLabel("Total stake", "90d", null, now)).toBe("Total stake 90d ago");
  });
});

describe("sectionEmpty (#12026)", () => {
  it("says nothing while the read is loading, so no absence is shown before hydration", () => {
    expect(sectionEmpty(true, "No hotkey holds a validator permit here.")).toBe(false);
  });

  it("gives the reason once the read has answered empty", () => {
    expect(sectionEmpty(false, "No hotkey holds a validator permit here.")).toBe(
      "No hotkey holds a validator permit here.",
    );
  });
});

describe("emissionSplitEmptyReason (#12026)", () => {
  it("says root has no alpha emission rather than reporting missing data", () => {
    expect(emissionSplitEmptyReason(0)).toBe("Root has no alpha emission to split.");
  });

  it("reports an empty window for any other subnet", () => {
    expect(emissionSplitEmptyReason(19)).toBe("No emission recorded in this window.");
  });
});

describe("a reused netuid's pool history (#14493)", () => {
  const current = { registered_at_block: 9_568_319, ended_at_block: null };
  const earlier = { registered_at_block: 2_627_691, ended_at_block: 9_568_298 };

  it("names each registration by its blocks and whether it still exists", () => {
    expect(registrationLabel(current)).toBe("From block 9,568,319 · current");
    expect(registrationLabel(earlier)).toBe("Blocks 2,627,691 to 9,568,298 · gone");
  });

  it("says a subnet is gone, and that an earlier one is not the current one", () => {
    expect(goneNote(7, current, current)).toBeNull();
    expect(goneNote(7, earlier, earlier)).toBe(
      "SN7 no longer exists. It was gone by block 9,568,298. This is what was recorded of it.",
    );
    expect(goneNote(7, earlier, current)).toBe(
      "This is an earlier subnet that used netuid 7. It was registered at block 2,627,691 and gone by block 9,568,298. The subnet registered at block 9,568,319 is a different one.",
    );
  });

  it("calls the first record the registration's start only when it is near it", () => {
    expect(historyStart(9_728_335, 9_733_659)).toBe(
      "Start of this registration: its first recorded epoch, at block 9,733,659, is 5,324 blocks after it was registered at block 9,728,335.",
    );
    expect(historyStart(9_568_319, 9_620_100)).toBe(
      "Start of what is recorded, not of this registration: the first recorded epoch, at block 9,620,100, is 51,781 blocks after it was registered at block 9,568,319.",
    );
    expect(historyStart(null, 9_620_100)).toBe(
      "Start of what is recorded: the first recorded epoch, at block 9,620,100.",
    );
  });
});
