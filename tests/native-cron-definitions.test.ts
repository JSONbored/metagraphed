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
  assert.equal(NATIVE_CRON_DEFINITIONS.length, 34);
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

test("nativeCronJobLabel names every job from the closed tables, never the raw expression", async () => {
  const { API_HANDLED_CRONS, cronLabel } = await import("../workers/api.ts");
  const { DATA_API_CRON_LANES } = await import("../workers/data-api.ts");
  const { SELF_HEALTH_PROBE_CRON } = await import("../workers/config.ts");
  const { nativeCronJobLabel } =
    await import("../src/native-cron-definitions.ts");

  // api-owned crons reuse the Worker's own cronLabel table, so a lane
  // reports under the same name whichever runtime ran it.
  for (const cron of API_HANDLED_CRONS) {
    assert.equal(nativeCronJobLabel({ owner: "api", cron }), cronLabel(cron));
  }
  // data-owned crons slug the declared lane names into analytics labels.
  for (const [cron, lane] of Object.entries(DATA_API_CRON_LANES)) {
    assert.equal(
      nativeCronJobLabel({ owner: "data", cron }),
      lane
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, ""),
    );
    assert.match(nativeCronJobLabel({ owner: "data", cron }), /^[a-z0-9-]+$/);
  }
  // The registry owner has exactly one declared lane.
  assert.equal(
    nativeCronJobLabel({ owner: "registry", cron: SELF_HEALTH_PROBE_CRON }),
    "self-health-probe",
  );
  // An expression no table knows is named as unknown, never filed under a
  // lane that is working fine.
  assert.equal(
    nativeCronJobLabel({ owner: "api", cron: "9 9 9 9 9" }),
    "unknown-cron",
  );
  assert.equal(
    nativeCronJobLabel({ owner: "data", cron: "9 9 9 9 9" }),
    "unknown-cron",
  );
  assert.equal(
    nativeCronJobLabel({ owner: "registry", cron: "9 9 9 9 9" }),
    "unknown-cron",
  );
});
