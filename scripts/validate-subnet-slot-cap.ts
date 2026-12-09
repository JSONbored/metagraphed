// Keep one overlay per registered Finney netuid and protect the root-through-128
// reviewed baseline (#11320). Beyond that baseline the native snapshot supplies
// the directory before any overlay is curated. A newly verified overlay can
// land independently of the adjacent subnets' curation.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ROOT_NETUID } from "../apps/ui/src/lib/metagraphed/bittensor.ts";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const subnetsDir = path.join(repoRoot, "registry/subnets");
const reviewedBaselineMaxNetuid = 128;
const nativeSnapshotPath = path.join(
  repoRoot,
  "registry/native/finney-subnets.json",
);
const nativeSnapshot = JSON.parse(
  fs.readFileSync(nativeSnapshotPath, "utf8"),
) as {
  subnets: { netuid: number }[];
};
const nativeNetuids = new Set(
  nativeSnapshot.subnets.map(({ netuid }) => netuid),
);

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

const missingBaseline = Array.from(
  { length: reviewedBaselineMaxNetuid },
  (_, i) => i + 1,
).filter((netuid) => !seen.has(netuid));
if (missingBaseline.length > 0) {
  problems.push(
    `registry is missing reviewed baseline netuid(s): ${missingBaseline.join(", ")}`,
  );
}
const orphaned = netuids.filter((netuid) => !nativeNetuids.has(netuid));
if (orphaned.length > 0) {
  problems.push(
    `registry has overlay netuid(s) absent from the Finney snapshot: ${orphaned.join(", ")}`,
  );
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
    `netuids 1..${reviewedBaselineMaxNetuid} covered and all overlays present in the Finney snapshot.`,
);
