import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AddressLabel } from "@/lib/metagraphed/address-labels";
import { formatNumber, formatTao } from "@/lib/metagraphed/format";
import { accountBalancesQuery } from "@/lib/metagraphed/queries";
import { AddressLabelBalances, LabeledBalances, labeledAccounts } from "./address-label-balances";

const ALICE = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const BOB = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const CAROL = "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9";
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const label = (name: string): AddressLabel => ({ name, updated_at: "2026-12-25T00:00:00Z" });
const many = (count: number) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `5${"G".repeat(46)}${BASE58[index]}`,
      label(`wallet ${String(index).padStart(2, "0")}`),
    ]),
  );

async function render(element: ReactElement, client = new QueryClient()) {
  const root = createRootRoute({ component: () => element });
  const router = createRouter({ routeTree: root, history: createMemoryHistory() });
  await router.load();
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe("labeledAccounts", () => {
  it("orders valid addresses by label name, then by address", () => {
    expect(
      labeledAccounts({
        [CAROL]: label("treasury"),
        [ALICE]: label("cold"),
        [BOB]: label("cold"),
        "not-an-address": label("aaa"),
      }),
    ).toEqual([BOB, ALICE, CAROL]);
  });

  it("stops at the bound of one read", () => {
    const accounts = labeledAccounts(many(30));
    expect(accounts).toHaveLength(25);
    expect(accounts[0]).toBe(`5${"G".repeat(46)}1`);
    expect(accounts[24]).toBe(`5${"G".repeat(46)}${BASE58[24]}`);
  });

  it("has nothing to read without a label", () => {
    expect(labeledAccounts({})).toEqual([]);
  });
});

describe("LabeledBalances", () => {
  it("shows each amount beside its label and the block they share", async () => {
    const html = await render(
      <LabeledBalances
        labels={{ [ALICE]: label("cold") }}
        answer={{
          queried_at_block: 9798330,
          queried_at: "2026-12-25T07:40:12.000Z",
          balances: [
            { ss58: ALICE, balance_tao: 12.5 },
            { ss58: BOB, balance_tao: null },
          ],
        }}
      />,
    );
    expect(html).toContain(`href="/accounts/${ALICE}"`);
    expect(html).toContain(">cold</a>");
    expect(html).toContain(formatTao(12.5));
    expect(html).toContain(`>${BOB}</a>`);
    expect(html).toContain(formatTao(null));
    expect(html).toContain(`All read at block ${formatNumber(9798330)}.`);
    // The user's own names, addresses and amounts are kept out of analytics.
    expect(html).toContain('<div class="ph-no-capture mt-3"><ul');
  });

  it("says so when no read is available", async () => {
    const html = await render(
      <LabeledBalances
        labels={{}}
        answer={{ queried_at_block: null, queried_at: null, balances: [] }}
      />,
    );
    expect(html).toContain("No balance read is available right now.");
    expect(html).not.toContain("All read at block");
  });
});

describe("AddressLabelBalances", () => {
  it("renders nothing without a labeled address", async () => {
    expect(await render(<AddressLabelBalances labels={{}} />)).not.toContain("Show balances");
    expect(
      await render(<AddressLabelBalances labels={{ "not-an-address": label("x") }} />),
    ).not.toContain("Show balances");
  });

  it("asks nothing until the button is pressed, and says what it would send", async () => {
    const html = await render(
      <AddressLabelBalances labels={{ [ALICE]: label("cold"), [BOB]: label("hot") }} />,
    );
    expect(html).toContain("Show balances");
    expect(html).toContain("Sends these addresses to");
    expect(html).toContain("Label names and notes are not sent.");
    expect(html).not.toContain("All read at block");
    expect(html).not.toContain("Couldn");
  });

  it("shows no answer for a list that was not approved by a press, cached or not", async () => {
    const client = new QueryClient();
    for (const accounts of [[], [ALICE]]) {
      client.setQueryData(accountBalancesQuery(accounts).queryKey, {
        data: {
          queried_at_block: 9798330,
          queried_at: null,
          balances: [{ ss58: ALICE, balance_tao: 1 }],
        },
        meta: {},
        url: "/api/v1/accounts/balances",
      });
    }
    const labels = { [ALICE]: label("cold") };
    const html = await render(<AddressLabelBalances labels={labels} />, client);
    expect(html).toContain("Show balances");
    expect(html).not.toContain("All read at block");
    expect(html).not.toContain(">cold</a>");
  });

  it("names how many it sends when there are more labels than one read takes", async () => {
    const html = await render(<AddressLabelBalances labels={many(30)} />);
    expect(html).toContain("Sends the first 25 addresses to");
  });
});
