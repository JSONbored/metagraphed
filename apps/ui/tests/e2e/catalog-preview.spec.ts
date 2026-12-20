import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

test.use({ serviceWorkers: "block" });

test("the API catalog requests the selected dataset only on submission", async ({ page }) => {
  let calls = 0;
  await page.route("**/api/v1/subnets/160/neurons/0", (route) => {
    calls += 1;
    return route.fulfill({ json: { ok: true, data: { uid: 0, netuid: 160 } } });
  });
  await gotoThroughRestart(page, "/apis");
  await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
  await page.getByText("Explore public API data").click();
  const dataset = page.getByRole("combobox", { name: "Dataset", exact: true });
  await expect(dataset).toBeVisible();
  await dataset.selectOption({ label: "Neuron" });
  await page.getByLabel("Subnet ID", { exact: true }).fill("160");
  const uid = page.getByLabel("Neuron UID");
  await uid.fill("0");
  expect(calls).toBe(0);
  await page.getByRole("button", { name: "Preview data" }).click();
  const result = page.locator("details pre").filter({ hasText: '"netuid": 160' });
  await expect(result).toBeVisible();
  expect(calls).toBe(1);
  await uid.fill("1");
  await expect(result).toHaveCount(0);
});
