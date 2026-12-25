import { describe, expect, it } from "vitest";
import type {
  AccountBalanceDay,
  AccountCounterparty,
  AccountDelegationEdge,
  AccountPosition,
  AccountBasketPosition,
  AccountBaskets,
  AccountStakeFlowSubnet,
} from "@/lib/metagraphed/types";
import {
  accountEventPeer,
  balanceReasonRows,
  counterpartyRail,
  eventKindOptions,
  eventSubnetOptions,
  flowRails,
  fmtCompactTao,
  fmtSignedTao,
  fmtTao,
  positionsBySubnet,
  relatedKeys,
  accountGammaNote,
  accountGammaRows,
  balanceHistoryNote,
  balanceStepPoints,
  accountBasketsNote,
  basketClaimsNote,
  gammaRowAmount,
  rootClaimTotals,
} from "./account-detail-logic";

const nameOf = (netuid: number) => `SN${netuid}`;

/** A minimal snapshot position; every test spreads over what it cares about. */
const position = (): AccountPosition =>
  ({ hotkey: "5A", netuid: 1, stake_tao: 1, share_fraction: 0 }) as AccountPosition;

describe("what holds a balance", () => {
  it("names each pallet with its amount, and says nothing when nothing holds it", () => {
    const hold = (pallet: string, amount_tao: number) => ({ pallet, reason: null, amount_tao });
    expect(
      balanceReasonRows({
        holds: [hold("Preimage", 1.5), hold("Contracts", 0.25)],
        freezes: [hold("Lending", 2)],
      }),
    ).toEqual([
      { label: "Held by", value: "Preimage 1.5000τ / Contracts 0.2500τ" },
      { label: "Frozen by", value: "Lending 2.0000τ" },
    ]);
    for (const none of [undefined, {}, { holds: null, freezes: [] }])
      expect(balanceReasonRows(none)).toEqual([]);
  });
});

describe("formatters", () => {
  it("renders TAO at the requested precision and a dash for nothing", () => {
    expect(fmtTao(1.23456, 4)).toBe("1.2346τ");
    expect(fmtTao(null)).toBe("—");
    expect(fmtTao(undefined)).toBe("—");
    expect(fmtTao(Number.NaN)).toBe("—");
  });

  it("compacts at each magnitude", () => {
    expect(fmtCompactTao(2_691_628)).toBe("2.69Mτ");
    expect(fmtCompactTao(2_500)).toBe("2.5kτ");
    expect(fmtCompactTao(2.5)).toBe("2.50τ");
  });

  it("keeps the sign on a net figure, where the sign is the point", () => {
    expect(fmtSignedTao(5)).toBe("+5.00τ");
    expect(fmtSignedTao(-5)).toBe("−5.00τ");
    expect(fmtSignedTao(null)).toBe("—");
  });
});

describe("positionsBySubnet", () => {
  const positions = [
    { ...position(), hotkey: "5A", netuid: 1, stake_tao: 10 },
    { ...position(), hotkey: "5B", netuid: 1, stake_tao: 30 },
    { ...position(), hotkey: "5A", netuid: 2, stake_tao: 60 },
  ] as AccountPosition[];

  it("collapses several hotkeys in one subnet into a single row", () => {
    const rows = positionsBySubnet(positions, nameOf);
    expect(rows.map((r) => r.netuid)).toEqual([1, 2]);
    expect(rows.find((r) => r.netuid === 1)).toMatchObject({ hotkeys: 2 });
  });

  it("does not infer quantities or ownership from old dehydrated numeric fields", () => {
    const rows = positionsBySubnet(positions, nameOf);
    expect(rows.map((row) => [row.netuid, row.hotkeys])).toEqual([
      [1, 2],
      [2, 1],
    ]);
    for (const row of rows) {
      expect(row).not.toHaveProperty("value");
      expect(row).not.toHaveProperty("share");
    }
  });

  it("preserves relationships when legacy quantities are zero, null or invalid", () => {
    const rows = positionsBySubnet(
      [
        { ...position(), netuid: 1, stake_tao: 0 },
        { ...position(), netuid: 2, stake_tao: 60 },
        { ...position(), hotkey: "5B", netuid: 2, stake_tao: null },
      ],
      nameOf,
    );
    expect(rows[0]?.hotkeys).toBe(1);
    expect(rows[1]?.hotkeys).toBe(2);
  });

  it("ignores amounts even when a positive numeric value resembles a token quantity", () => {
    for (const stake_tao of [NaN, Infinity, -1, Number.MAX_VALUE, 12.5]) {
      const rows = positionsBySubnet([{ ...position(), stake_tao }], nameOf);
      expect(rows[0]?.hotkeys).toBe(1);
      expect(rows[0]).not.toHaveProperty("value");
    }
  });

  it("is empty for an empty read", () => {
    expect(positionsBySubnet([], nameOf)).toEqual([]);
  });
});

describe("flowRails", () => {
  const subnets = [
    { netuid: 0, staked_tao: 0, unstaked_tao: 5.2 },
    { netuid: 1, staked_tao: 3, unstaked_tao: 1 },
    { netuid: 2, staked_tao: 0, unstaked_tao: 0 },
  ] as AccountStakeFlowSubnet[];
  const fmt = (value: number | null | undefined) => `${value ?? 0} t`;

  it("orders by the leading value and keeps both directions on every row", () => {
    // Ordered by inflow, not by gross: a ranked rail whose first column is not
    // monotonic reads as broken. The exits-only subnet still shows its track.
    const rails = flowRails(subnets, nameOf, fmt);
    expect(rails.map((rail) => rail.key)).toEqual(["sn-1", "sn-0"]);
    expect(rails[1]).toMatchObject({ value: 0, secondary: 5.2 });
  });

  it("names and links the row rather than leaving it to an axis label", () => {
    expect(flowRails(subnets, nameOf, fmt)[0]).toMatchObject({
      label: nameOf(1),
      href: "/subnets/1",
    });
  });

  it("carries in, out and net for the tooltip", () => {
    expect(flowRails(subnets, nameOf, fmt)[0]?.detail).toEqual([
      { key: "in", label: "Staked in", value: "3 t" },
      { key: "out", label: "Unstaked out", value: "1 t" },
      { key: "net", label: "Net", value: "2 t" },
    ]);
  });

  it("drops a subnet nothing moved on, rather than drawing an empty row", () => {
    expect(flowRails(subnets, nameOf, fmt).some((rail) => rail.key === "sn-2")).toBe(false);
  });

  it("does not leak the sort key into the rail", () => {
    expect(flowRails(subnets, nameOf, fmt)[0]).not.toHaveProperty("total");
  });
});

describe("counterpartyRail", () => {
  const parties = [
    { address: "5AAAAAAAAA", sent_tao: 1000, received_tao: 1000, net_tao: 0, transfer_count: 8 },
    { address: "5BBBBBBBBB", sent_tao: 0, received_tao: 300, net_tao: 300, transfer_count: 1 },
    { address: "5CCCCCCCCC", sent_tao: 0, received_tao: 0, net_tao: 0, transfer_count: 0 },
  ] as AccountCounterparty[];

  it("ranks by GROSS movement, so a round-trip partner is not sorted last", () => {
    // 1,000 out and 1,000 back nets to zero and is the most significant
    // partner this account has.
    expect(counterpartyRail(parties).map((r) => r.key)).toEqual(["5AAAAAAAAA", "5BBBBBBBBB"]);
  });

  it("drops a partner nothing moved with", () => {
    expect(counterpartyRail(parties).some((r) => r.key === "5CCCCCCCCC")).toBe(false);
  });

  it("carries both directions and the net into the tooltip", () => {
    expect(counterpartyRail(parties)[0]?.detail).toEqual([
      { key: "sent", label: "Sent", value: "1.0kτ" },
      { key: "received", label: "Received", value: "1.0kτ" },
      { key: "net", label: "Net", value: "0.0000τ" },
      { key: "transfers", label: "Transfers", value: "8" },
    ]);
  });

  it("honours the limit", () => {
    expect(counterpartyRail(parties, 1)).toHaveLength(1);
  });
});

describe("account event participants", () => {
  const row = { event_kind: "Transfer", hotkey: "A", coldkey: "B" };

  it("shows direction and links the other account, including a self-transfer", () => {
    expect(accountEventPeer(row, "A")).toEqual({ kind: "Sent TAO", address: "B" });
    expect(accountEventPeer(row, "B")).toEqual({ kind: "Received TAO", address: "A" });
    expect(accountEventPeer({ ...row, coldkey: "A" }, "A")).toEqual({
      kind: "Self-transfer",
      address: "A",
    });
    expect(accountEventPeer(row, "C")).toEqual({ kind: "Transfer", address: null });
  });

  it("leaves stake events in their own roles", () => {
    const event_kind = "StakeTransferred";
    expect(accountEventPeer({ ...row, event_kind }, "B")).toEqual({
      kind: event_kind,
      address: "A",
    });
  });
});

describe("event filter options", () => {
  it("orders kinds by frequency and shows the count", () => {
    expect(
      eventKindOptions([
        { kind: "Transfer", count: 5 },
        { kind: "Withdraw", count: 50 },
        { kind: "Never", count: 0 },
      ]),
    ).toEqual([
      { value: "Withdraw", label: "Withdraw (50)" },
      { value: "Transfer", label: "Transfer (5)" },
    ]);
  });

  it("lists each subnet an event stream touches once, in netuid order", () => {
    expect(
      eventSubnetOptions(
        [{ netuid: 3 }, { netuid: 1 }, { netuid: 3 }, { netuid: null }] as never,
        nameOf,
      ),
    ).toEqual([
      { value: "1", label: "SN1" },
      { value: "3", label: "SN3" },
    ]);
  });
});

describe("relatedKeys", () => {
  const edge = (counterpart: string, fraction: number | null): AccountDelegationEdge => ({
    counterpart,
    proportion: null,
    proportion_fraction: fraction,
  });

  it("names the tie on every row without ranking unlike subnet tokens by quantity", () => {
    const rows = relatedKeys(
      [
        { ...position(), hotkey: "5AAAAAAAAA", netuid: 1, stake_tao: 5 },
        { ...position(), hotkey: "5BBBBBBBBB", netuid: 2, stake_tao: 50 },
      ] as AccountPosition[],
      [edge("5CCCCCCCCC", 0.25)],
      [edge("5DDDDDDDDD", null)],
    );
    expect(rows.map((r) => [r.key, r.role])).toEqual([
      ["5AAAAAAAAA", "recorded through"],
      ["5BBBBBBBBB", "recorded through"],
      ["5CCCCCCCCC", "delegates to"],
      ["5DDDDDDDDD", "delegated by"],
    ]);
    expect(rows[2]?.value).toBeUndefined();
    expect(rows[3]?.value).toBeUndefined();
  });

  it("counts distinct subnet ties rather than summing their alpha as TAO", () => {
    const rows = relatedKeys(
      [
        { ...position(), hotkey: "5AAAAAAAAA", netuid: 1, stake_tao: 5 },
        { ...position(), hotkey: "5AAAAAAAAA", netuid: 2, stake_tao: 50 },
        { ...position(), hotkey: "5AAAAAAAAA", netuid: 2, stake_tao: null },
      ],
      [],
      [],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.value).toBe("2 subnets");
  });

  it("does not assign an unscoped delegation percentage to a cross-subnet key", () => {
    const rows = relatedKeys([], [edge("5AAAAAAAAA", 0.25), edge("5AAAAAAAAA", 0.5)], []);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.value).toBeUndefined();
  });

  it("does not list a key twice when it has both a recorded position and a child tie", () => {
    const rows = relatedKeys(
      [{ ...position(), hotkey: "5AAAAAAAAA", stake_tao: 1 }] as AccountPosition[],
      [edge("5AAAAAAAAA", 0.5)],
      [],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.role).toBe("recorded through");
  });

  it("is empty for an account with no ties", () => {
    expect(relatedKeys([], [], [])).toEqual([]);
  });
});

describe("account gamma", () => {
  const ME = "5HmYnmUYT6qe3yFMg1Ad8WLLqDvnwtjYakXBpDvoRW1Qqzb8";
  const OTHER = "5EfNFhH2s9hJoVuK8qkQRx8bkpNncRifhbCHBFKs6qKqknak";
  const data = {
    deposits_observed_block: 9_602_200,
    spends_observed_block: 9_602_200,
    captured_at: null,
    deposited: "26033159877512",
    spent: "470528919670",
    received: "18446744073709551616",
    deposits: [
      {
        netuid: 51,
        hotkey: OTHER,
        coldkey: ME,
        balance: "26033159877512",
        daily_cap: null,
        since_block: 1,
        is_owner: true,
        is_hotkey: false,
      },
      {
        netuid: 52,
        hotkey: ME,
        coldkey: OTHER,
        balance: "5",
        daily_cap: null,
        since_block: 1,
        is_owner: false,
        is_hotkey: true,
      },
    ],
    spends: [
      {
        netuid: 51,
        service: OTHER,
        hotkey: ME,
        amount: "470528919670",
        since_block: 1,
        is_spender: true,
        is_service: false,
      },
      {
        netuid: 53,
        service: ME,
        hotkey: OTHER,
        amount: "7",
        since_block: 1,
        is_spender: false,
        is_service: true,
      },
    ],
  };

  it("names the account's part and the other party, deposits first", () => {
    expect(accountGammaRows(undefined)).toEqual([]);
    const rows = accountGammaRows(data);
    expect(rows.map((row) => [row.role, row.counterpart, row.netuid])).toEqual([
      ["Deposit it owns", OTHER, 51],
      ["Deposit on its hotkey", OTHER, 52],
      ["Spent at a service", OTHER, 51],
      ["Spent at it as a service", OTHER, 53],
    ]);
    expect(gammaRowAmount(rows[2])).toBe("$470.53");
  });

  it("sums what it holds, spent and was paid, or says nothing is captured", () => {
    expect(accountGammaNote(null)).toBe("No gamma capture observed yet · chain-direct");
    expect(accountGammaNote(data)).toBe(
      "$26,033.16 on deposit · $470.53 spent · $18446.74M received as a service · " +
        "10^9 gamma units are one US dollar · chain-direct",
    );
    expect(accountGammaNote({ ...data, deposited: null, spent: null, received: "x" })).toBe(
      "— received as a service · 10^9 gamma units are one US dollar · chain-direct",
    );
  });
});

describe("accountBasketsNote", () => {
  const read: AccountBaskets = {
    block_number: 7_000_000,
    owed_tao: "0",
    positions: [],
    positions_complete: true,
  };

  it("says the runtime has not answered for a decline or no read", () => {
    expect(accountBasketsNote(undefined)).toMatch(/^No answer from the runtime yet/);
    expect(accountBasketsNote({ ...read, block_number: null })).toMatch(/^No answer/);
  });

  it("names the block, and what the baskets owe only when they owe something", () => {
    expect(accountBasketsNote(read)).toBe(
      "Read from the runtime at block 7,000,000 · chain-direct",
    );
    expect(accountBasketsNote({ ...read, owed_tao: "2000000000" })).toMatch(
      / owed by the baskets · chain-direct$/,
    );
  });

  it("says the list may be missing positions past the runtime's 256 relationships", () => {
    expect(accountBasketsNote({ ...read, positions_complete: false })).toBe(
      "Read from the runtime at block 7,000,000 · more than 256 staking relationships, " +
        "so positions may be missing · chain-direct",
    );
    expect(accountBasketsNote({ ...read, positions_complete: null })).not.toMatch(/missing/);
  });
});

describe("rootClaimTotals", () => {
  const basket = (over: Partial<AccountBasketPosition>): AccountBasketPosition => ({
    hotkey: "5A",
    shares: "1",
    total_shares: "1",
    value_tao: "0",
    spot_value_tao: "0",
    redeemable_tao: null,
    accrued_tao: null,
    forfeited_tao_est: null,
    ...over,
  });

  it("sums what claiming now would redeem and forfeit, exactly in rao", () => {
    expect(
      rootClaimTotals([
        basket({ redeemable_tao: "18446744073709551615", forfeited_tao_est: "0" }),
        basket({ redeemable_tao: "1", forfeited_tao_est: "2572687" }),
      ]),
    ).toEqual({ redeemable: "18446744073709551616", forfeited: "2572687" });
  });

  it("keeps an empty position list distinct from a measured zero preview", () => {
    expect(rootClaimTotals([])).toEqual({ redeemable: null, forfeited: null });
    expect(rootClaimTotals([basket({ redeemable_tao: "0", forfeited_tao_est: "0" })])).toEqual({
      redeemable: "0",
      forfeited: "0",
    });
  });

  it("leaves both account totals unknown when a held fund has no preview", () => {
    expect(
      rootClaimTotals([
        basket({ redeemable_tao: "5", forfeited_tao_est: "2" }),
        basket({ hotkey: "5B" }),
      ]),
    ).toEqual({ redeemable: null, forfeited: null });
  });

  it("keeps only the total with complete data for every fund", () => {
    expect(
      rootClaimTotals([
        basket({ redeemable_tao: "5", forfeited_tao_est: "2" }),
        basket({ hotkey: "5B", redeemable_tao: "1", forfeited_tao_est: "malformed" }),
      ]),
    ).toEqual({
      redeemable: "6",
      forfeited: null,
    });
  });
});

describe("basketClaimsNote", () => {
  const since = "2026-03-18T19:13:24.000Z";

  it("dates an empty list by the event store's floor, so it never reads as none ever", () => {
    expect(basketClaimsNote({ claims: [], covered_since: since })).toBe(
      "No claim events since 2026-03-18 · indexed",
    );
    expect(basketClaimsNote({ claims: [], covered_since: null })).toBe(
      "No claim events since an unknown coverage floor · indexed",
    );
  });

  it("counts the newest claims and says when the server declined", () => {
    const claim = { block_number: 1, event_index: 0, event_kind: "BasketClaimed" };
    expect(basketClaimsNote({ claims: [claim], covered_since: since })).toBe(
      "Newest 1 claim event since 2026-03-18 · indexed",
    );
    expect(basketClaimsNote({ claims: [claim, claim], covered_since: since })).toMatch(
      /^Newest 2 claim events/,
    );
    expect(basketClaimsNote(null)).toBe("Claim events unavailable · indexed");
  });
});

describe("balance history", () => {
  const day = (d: string, total: number, carried = false): AccountBalanceDay => ({
    day: d,
    source_day: carried ? "2026-09-01" : d,
    free_rao: String(total * 1e9),
    reserved_rao: "0",
    frozen_rao: "0",
    total_rao: String(total * 1e9),
    free_tao: total,
    reserved_tao: 0,
    frozen_tao: 0,
    total_tao: total,
    block_number: 1,
    carried,
  });
  const ms = (d: string) => Date.parse(`${d}T00:00:00Z`);

  it("keeps the original sparse points in chronological order", () => {
    expect(
      balanceStepPoints([day("2026-10-05", 7), day("2026-10-01", 5, true), day("2026-10-06", 9)]),
    ).toEqual([
      { t: ms("2026-10-01"), v: 5 },
      { t: ms("2026-10-05"), v: 7 },
      { t: ms("2026-10-06"), v: 9 },
    ]);
    expect(balanceStepPoints([])).toEqual([]);
    const quarter = balanceStepPoints([day("2026-09-01", 5, true), day("2026-11-30", 0)]);
    expect(quarter).toHaveLength(2);
    expect(quarter.at(-1)).toEqual({ t: ms("2026-11-30"), v: 0 });
  });

  it("separates the first account reading from the earliest stored day", () => {
    const base = {
      window: "90d",
      captured_from: "2026-08-01",
      degraded: false,
      since: "2026-09-05",
      through: "2026-12-04",
      next_before: null,
      account_first_day: null,
      account_last_day: null,
      window_truncated: null,
    };
    expect(balanceHistoryNote(undefined)).toBe("Balance history unavailable");
    expect(balanceHistoryNote({ ...base, degraded: true, points: [] })).toBe(
      "Balance history unavailable",
    );
    expect(balanceHistoryNote({ ...base, points: [] })).toBe(
      "90d · no balance recorded · balance unknown",
    );
    expect(balanceHistoryNote({ ...base, captured_from: null, points: [] })).toBe(
      "90d · no balance recorded · balance unknown",
    );
    expect(
      balanceHistoryNote({
        ...base,
        points: [day("2026-09-05", 5, true), day("2026-10-01", 6)],
      }),
    ).toBe("90d · 1 daily record");
    expect(balanceHistoryNote({ ...base, points: [day("2026-09-05", 0)] })).toBe(
      "90d · 1 daily record",
    );
    expect(
      balanceHistoryNote({
        ...base,
        points: [day("2026-10-01", 6), day("2026-10-02", 6)],
      }),
    ).toBe("90d · 2 daily records · balance unknown before 2026-10-01");
  });
});
