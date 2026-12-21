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

async function render(data: unknown, degraded = false) {
  const request = stub(data, degraded);
  const client = new QueryClient();
  try {
    await client.fetchQuery(accountLocksQuery(ss58));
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
      "A missing clock leaves position status unknown",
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
