// Fails if registry/subnets stops being one overlay per netuid, root included,
// with no netuid skipped below the highest one it reviews (#11320).
//
// It once also held the registry at exactly 128 application subnets, because
// page titles stated that count from a constant. The chain then raised its
// subnet limit and registered netuids past 128, which the API serves from the
// chain as machine-verified entries before any overlay is reviewed. So the
// count is no longer a fact the registry can pin, and no copy states it; what
// is left is the shape: a duplicate netuid makes two overlays fight over one
// subnet, and a gap means an overlay was dropped.
//
// Deliberately LOCAL: it reads registry/subnets/, not /api/v1/coverage. A
// validator that depends on the network can fail for reasons that have nothing
// to do with the property under test, and this one must be able to run in a
// fork's CI with no credentials.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ROOT_NETUID } from "../apps/ui/src/lib/metagraphed/bittensor.ts";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const subnetsDir = path.join(repoRoot, "registry/subnets");

function registryNetuids(): number[] {
  return fs
    .readdirSync(subnetsDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => {
      const raw = fs.readFileSync(path.join(subnetsDir, file), "utf8");
      const netuid = (JSON.parse(raw) as { netuid?: unknown }).netuid;
      if (typeof netuid !== "number") {
        throw new Error(`registry/subnets/${file} has no numeric netuid`);
      }
      return netuid;
    })
    .sort((a, b) => a - b);
}

const netuids = registryNetuids();
const problems: string[] = [];

const seen = new Set<number>();
const duplicates = new Set<number>();
for (const netuid of netuids) {
  if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65_535) {
    problems.push(`registry names netuid ${netuid}, which is not a u16`);
  }
  if (seen.has(netuid)) duplicates.add(netuid);
  seen.add(netuid);
}
if (duplicates.size > 0) {
  problems.push(
    `registry has more than one overlay for netuid(s): ${[...duplicates].join(", ")}`,
  );
}

// A gap below the highest reviewed netuid means an overlay was dropped, which
// would turn a reviewed subnet back into a machine-verified one with nothing
// failing. Checked separately from duplicates so the message names the cause.
const highest = netuids.at(-1) ?? ROOT_NETUID;
const missing = Array.from({ length: highest }, (_, i) => i + 1).filter(
  (netuid) => !seen.has(netuid),
);
if (missing.length > 0) {
  problems.push(`registry is missing netuid(s): ${missing.join(", ")}`);
}

if (!seen.has(ROOT_NETUID)) {
  problems.push(`registry has no root subnet (netuid ${ROOT_NETUID})`);
}

if (problems.length > 0) {
  console.error("validate:subnet-slot-cap FAILED\n");
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(
  `validate:subnet-slot-cap passed — ${seen.size} overlays, root and ` +
    `netuid 1..${highest} each reviewed once.`,
);
