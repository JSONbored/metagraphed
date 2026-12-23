import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "@/lib/metagraphed/client";
import { accountLendingQuery, type AccountLendingRates } from "@/lib/metagraphed/lending-queries";
import { accountLocksQuery } from "@/lib/metagraphed/queries";
import type { ApiSchema } from "@/lib/metagraphed/types";
import { AccountLocks } from "./locks";

const ss58 = "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9";
const hotkey = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
const captured_at = "2026-07-05T00:00:00Z";
const lending: ApiSchema<"AccountLending"> = {
  block_number: 9768079,
  short_root_collateral: [
    { netuid: 7, hotkey, locked_rao: "9007199254740992" },
    { netuid: 8, hotkey, locked_rao: "1" },
  ],
  root_stake_locked_totals: [{ hotkey, locked_rao: "9007199254740993" }],
  flow_clocks: [
    { netuid: 7, short_opened_u64f64_bits: "27670116110564327424", long_opened_u64f64_bits: null },
    { netuid: 8, short_opened_u64f64_bits: "0", long_opened_u64f64_bits: "18446744073709551617" },
  ],
};
const positions: ApiSchema<"AccountLendingPositions"> = {
  block_number: 9768079,
  shorts: [
    {
      netuid: 7,
      opened_at_block: 9767541,
      charge_by_block: 9768300,
      lifted_tao_rao: "2000000000",
      collateral_tao_rao: "9007199254740992",
      proceeds_tao_rao: "850000000",
      owed_alpha_rao: "1200000001",
      funding: "lift",
      interest_base_tao_rao: null,
    },
    {
      netuid: 8,
      opened_at_block: 9767600,
      charge_by_block: 9768450,
      lifted_tao_rao: "0",
      collateral_tao_rao: "1700000000",
      proceeds_tao_rao: "320000000",
      owed_alpha_rao: "700000000",
      funding: "mint",
      interest_base_tao_rao: "0",
    },
  ],
  longs: [
    {
      netuid: 19,
      hotkey,
      opened_at_block: 9767901,
      charge_by_block: 9768500,
      lifted_tao_rao: "8000000000",
      collateral_alpha_rao: "16100000001",
      lifted_alpha_rao: "990000000",
    },
  ],
  buy_longs: [
    {
      netuid: 21,
      hotkey,
      opened_at_block: 9768030,
      charge_by_block: 9768650,
      lifted_tao_rao: "230000000",
      collateral_alpha_rao: "9007199254740993",
      lifted_alpha_rao: "1600000000",
    },
  ],
};
const card = { schema_version: 1, ss58, lock_count: 0, captured_at, locks: [], lending };

function stub(data: unknown, degraded: boolean) {
  const request = vi.fn(async () =>
    Response.json(
      { ok: true, data },
      { headers: degraded ? { "x-metagraph-degraded": "tier_unavailable" } : {} },
    ),
  );
  vi.stubGlobal("fetch", request);
  return request;
}

async function render(data: unknown, degraded = false, rates?: AccountLendingRates) {
  const request = stub(data, degraded);
  const client = new QueryClient();
  try {
    await client.fetchQuery(accountLocksQuery(ss58));
    if (rates)
      client.setQueryData(accountLendingQuery(ss58).queryKey, {
        data: rates,
        meta: {},
        url: "",
      } as never);
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining(`/api/v1/accounts/${ss58}/locks`),
      expect.objectContaining({ signal: expect.anything() }),
    );
    const root = createRootRoute({ component: () => <AccountLocks ss58={ss58} /> });
    const router = createRouter({ routeTree: root, history: createMemoryHistory() });
    await router.load();
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("account lock observations", () => {
  it("keeps the root stake total exact and separate from conviction locks", async () => {
    const html = await render(card);
    for (const text of [
      "7/5/2026",
      "0 recorded",
      'href="/blocks/9768079"',
      "9,768,079",
      'href="/subnets/7"',
      `href="/accounts/${hotkey}"`,
      "9007199.254740993τ",
      "9007199.254740992τ",
      "0.000000001τ",
      "Flow decay clocks",
      ">1.5<",
      ">0<",
      ">—<",
      "Use the positions observation",
    ])
      expect(html).toContain(text);
    expect(html).not.toContain("18014398.509481986τ");
  });

  it("shows a completed empty Lending observation while the lock census is unavailable", async () => {
    const html = await render(
      {
        ...card,
        captured_at: null,
        lock_count: null,
        lending: {
          block_number: 0,
          short_root_collateral: [],
          root_stake_locked_totals: [],
          flow_clocks: [],
        },
      },
      true,
    );
    expect(html).toContain("Conviction lock census unavailable");
    expect(html).toContain("No short collateral recorded");
    expect(html).toContain("No flow clocks recorded");
    expect(html).toContain('href="/blocks/0"');
    expect(html).not.toContain("0 recorded");
  });

  it("keeps measured conviction locks while Lending is missing", async () => {
    const html = await render(
      {
        ...card,
        lock_count: 1,
        locks: [
          { hotkey, netuid: 1, kind: "OwnerLock", amount: "42", maturity_block: null, captured_at },
        ],
        lending: null,
      },
      true,
    );
    expect(html).toContain("OwnerLock");
    expect(html).toContain("Atomic units");
    expect(html).toContain("Lending observation unavailable");
    expect(html).not.toContain("No short collateral");
  });

  it("declines an undated zero, a foreign account and partial or inconsistent Lending data", async () => {
    const html = await render({ ...card, captured_at: null });
    expect(html).toContain("Conviction lock census unavailable");
    expect(html).toContain("Locked TAO");
    for (const sample of [
      { ...card, ss58: hotkey },
      { ...card, lending: { ...lending, block_number: -1 } },
      { ...card, lending: { ...lending, root_stake_locked_totals: [] } },
      { ...card, lending: { ...lending, flow_clocks: [null] } },
      {
        ...card,
        lending: { ...lending, flow_clocks: [{ netuid: 1, short_opened_u64f64_bits: "-1" }] },
      },
    ]) {
      const result = await render(sample);
      expect(result).toContain("Lending observation unavailable");
      expect(result).not.toContain("No short collateral");
    }
  });

  it("retains open contracts when the independent lock and clock observations fail", async () => {
    const html = await render(
      { ...card, lock_count: null, lending: null, lending_positions: positions },
      true,
    );
    for (const text of [
      "Buy long",
      ">Long<",
      ">Short<",
      "9007199.254740993 α",
      "16.100000001 α",
      "9007199.254740992τ",
      "/blocks/9768030",
      "/subnets/21",
      "Charge by block",
      "Conviction lock census unavailable",
      "Lending observation unavailable",
    ])
      expect(html).toContain(text);
    expect(html).not.toContain("No open positions recorded");
  });

  it("shows the live rate of the position it indexed, and none for one opened since", async () => {
    const [first, second] = positions.shorts;
    const live = {
      rate_bps: 7960,
      subnet_rate_bps: 7960,
      ends_from_block: 12379174,
      ends_by_block: 12385799,
    };
    const rates: AccountLendingRates = {
      schema_version: 1,
      ss58,
      block_number: 9783100,
      block_hash: "0x" + "a".repeat(64),
      queried_at: captured_at,
      shorts: [
        { ...first!, ...live, debt_value_tao_rao: "1", interest_due_tao_rao: "0" },
        {
          ...second!,
          ...live,
          rate_bps: 1111,
          opened_at_block: 9768078,
          debt_value_tao_rao: "1",
          interest_due_tao_rao: "0",
        },
      ],
      longs: [{ ...positions.longs[0]!, ...live, rate_bps: 1800, sale_value_tao_rao: "1" }],
      buy_longs: [{ ...positions.buy_longs[0]!, ...live, rate_bps: 2750, sale_value_tao_rao: "1" }],
    };
    const html = await render({ ...card, lending_positions: positions }, false, rates);
    for (const text of ["Rate a year", "79.60%", "18.00%", "27.50%"]) expect(html).toContain(text);
    expect(html).not.toContain("11.11%");
  });

  it("only reports no positions on verified empties and keeps valid collateral on partial reads", async () => {
    const empty = { block_number: 9768079, shorts: [], longs: [], buy_longs: [] };
    expect(await render({ ...card, lending_positions: empty })).toContain(
      "No open positions recorded",
    );
    const short = positions.shorts[0]!;
    const long = positions.longs[0]!;
    for (const sample of [
      null,
      { ...empty, block_number: -1 },
      { ...empty, longs: null },
      { ...empty, shorts: [short, short] },
      { ...empty, shorts: [{ ...short, owed_alpha_rao: "-1" }] },
      { ...empty, shorts: [{ ...short, interest_base_tao_rao: "" }] },
      { ...empty, longs: [{ ...long, hotkey: "invalid" }] },
      { ...empty, longs: [{ ...long, opened_at_block: 9768080 }] },
    ]) {
      const html = await render({ ...card, lending_positions: sample }, sample === null);
      expect(html).toContain("Open Lending positions unavailable");
      expect(html).not.toContain("No open positions recorded");
      expect(html).toContain("9007199.254740993τ");
    }
  });

  it("still rejects fully degraded or mismatched readings", async () => {
    const path = `/api/v1/accounts/${ss58}/locks`;
    const partial = { ...card, lending: null };
    for (const [url, data] of [
      [path, { ...partial, lock_count: null }],
      [path, { ...partial, ss58: hotkey }],
      [path, card],
      [`/api/v1/accounts/${ss58}/portfolio`, partial],
    ] as const) {
      stub(data, true);
      await expect(apiFetch(url)).rejects.toMatchObject({ code: "data_tier_unavailable" });
      if (url === path) {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        await expect(client.fetchQuery(accountLocksQuery(ss58))).rejects.toMatchObject({
          code: "data_tier_unavailable",
        });
        client.clear();
      }
    }
  });
});
