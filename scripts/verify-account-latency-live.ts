import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const origin = "https://api.metagraph.sh";
const signedAccount = "5GU1uKZK54pXyH6orC9duovejm5TMoAmTH2wNUJQ2gZDxzEa";
const paths = [
  "/api/v1/accounts",
  `/api/v1/accounts/${signedAccount}/extrinsics`,
  "/api/v1/sudo",
];
const samples = new Map(paths.map((path) => [path, [] as number[]]));

for (let cycle = 0; cycle < 20; cycle += 1) {
  for (const [path, durations] of samples) {
    const started = performance.now();
    const response = await fetch(origin + path, { signal: AbortSignal.timeout(15000) });
    const body = await response.text();
    durations.push(Math.round(performance.now() - started));
    assert(response.ok, `${path} returned HTTP ${response.status}`);
    assert(JSON.parse(body).data != null, `${path} returned no data`);
    await delay(1650);
  }
}

const overBudget: string[] = [];
for (const [path, durations] of samples) {
  const sorted = durations.toSorted((left, right) => left - right);
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  console.log(JSON.stringify({ path, samples_ms: durations, p95_ms: p95, budget_ms: 1000 }));
  if (p95 >= 1000) overBudget.push(path);
}
assert.deepEqual(overBudget, [], "Routes above the MET-7754 one-second p95 objective");
