import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { parseNativeCron } from "../src/native-cron.ts";
vi.resetModules();
const { NATIVE_CRON_DEFINITIONS } =
  await import("../src/native-cron-definitions.ts");

test("native inventory holds each owner's dispatched schedules once, without rewriting a string", async () => {
  // The Worker configs' triggers.crons were the declaration this was compared
  // with until those Workers retired; the inventory is the declaration now, so
  // it is held to each dispatcher's own list and to one entry per schedule.
  const { API_HANDLED_CRONS } = await import("../workers/api.ts");
  const { DATA_API_CRON_LANES } = await import("../workers/data-api.ts");
  const { SELF_HEALTH_PROBE_CRON } = await import("../workers/config.ts");
  assert.equal(NATIVE_CRON_DEFINITIONS.length, 35);
  const owned = (owner: string) =>
    NATIVE_CRON_DEFINITIONS.filter((definition) => definition.owner === owner)
      .map((definition) => definition.cron)
      .sort();
  assert.deepEqual(owned("api"), [...API_HANDLED_CRONS].sort());
  assert.deepEqual(owned("data"), Object.keys(DATA_API_CRON_LANES).sort());
  assert.deepEqual(owned("registry"), [SELF_HEALTH_PROBE_CRON]);
  for (const owner of ["api", "data", "registry"])
    assert.equal(new Set(owned(owner)).size, owned(owner).length);
  for (const definition of NATIVE_CRON_DEFINITIONS) {
    const cron = parseNativeCron(definition.cron);
    assert.ok(cron.window(-1, 86400000 - 1).count > 0);
  }
});
