// The basket routes' loaders over the typed basket tables (migration 0077):
// the market store answers wherever it is bound; a misbound one or a failed
// read declines.
import assert from "node:assert/strict";
import { test } from "vitest";

import {
  loadValidatorBasket,
  loadValidatorBaskets,
} from "../src/validator-baskets.ts";
import { marketStoreDouble } from "./helpers/market-store-double.ts";

const capture = { finalized_block: "9626000" };
const marketEnv = (overrides: Record<string, unknown> = {}) => ({
  MARKET_STORE: marketStoreDouble({
    baskets: async () => ({
      capture,
      funds: [{ hotkey: "0x" + "22".repeat(32) }],
    }),
    basket: async (hex: string) => ({
      capture,
      fund: { hotkey: hex },
      holdings: [],
      targets: [],
    }),
    ...overrides,
  }),
});

test("a bound market store answers both loaders", async () => {
  assert.deepEqual(await loadValidatorBaskets(marketEnv()), {
    capture,
    funds: [{ hotkey: "0x" + "22".repeat(32) }],
  });
  const hex = "0x" + "33".repeat(32);
  assert.deepEqual((await loadValidatorBasket(marketEnv(), hex))?.fund, {
    hotkey: hex,
  });
});

test("a misbound market store or a failed read declines", async () => {
  const misbound = { MARKET_STORE: { baskets: () => null } };
  assert.equal(await loadValidatorBaskets(misbound), null);
  assert.equal(
    await loadValidatorBasket(misbound, "0x" + "22".repeat(32)),
    null,
  );
  const failing = marketEnv({
    baskets: async () => {
      throw new Error("statement timeout");
    },
    basket: async () => {
      throw new Error("statement timeout");
    },
  });
  assert.equal(await loadValidatorBaskets(failing), null);
  assert.equal(
    await loadValidatorBasket(failing, "0x" + "22".repeat(32)),
    null,
  );
});
