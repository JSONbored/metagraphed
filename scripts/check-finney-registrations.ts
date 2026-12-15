import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import {
  directoryHeights,
  finneyRegistrations,
  liveDirectory,
  registrationChanges,
} from "./lib/finney-registrations.ts";

const mode = process.argv[2];
if (mode === "observe") {
  const chain = await finneyRegistrations();
  const changed = registrationChanges(await liveDirectory(), chain);
  console.log(
    `Finalized Finney ${chain.blockNumber} (${chain.blockHash}), ${chain.active.length} networks including root. Changed IDs: ${changed.join(", ") || "none"}.`,
  );
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `changed=${changed.length > 0}\nblock=${chain.blockNumber}\nhash=${chain.blockHash}\n`,
    );
  }
} else {
  assert(mode === "stage" || mode === "verify");
  const snapshot = JSON.parse(
    readFileSync("registry/native/finney-subnets.json", "utf8"),
  );
  const staged = directoryHeights(snapshot);
  if (mode === "stage") {
    // The full build tolerates a failed chain fetch. An older fallback
    // cannot satisfy a refresh triggered by a witnessed registration.
    const blockNumber = snapshot.chain_state.block;
    assert(blockNumber >= Number(process.env.OBSERVED_BLOCK), "Stale snapshot");
    const blockHash = snapshot.chain_state.block_hash;
    const chain = await finneyRegistrations({ blockNumber, blockHash });
    assert.deepEqual(registrationChanges(staged, chain), []);
  } else {
    // Another subnet may appear while the build runs. Check exactly the
    // registrations we published. The next observation handles later arrivals.
    assert.deepEqual(await liveDirectory(), staged, "Stale live registrations");
  }
  console.log(`Verified ${staged.size} Finney registrations (${mode}).`);
}
