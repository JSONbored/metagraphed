// Keep one overlay per registration of a Finney netuid and protect the
// root-through-128 reviewed baseline (#11320). Beyond that baseline the native
// snapshot supplies the directory before any overlay is curated. A newly
// verified overlay can land independently of the adjacent subnets' curation.
//
// A netuid is reused, and a manifest describes one registration, named by its
// `registered_at_block` (docs/curation-playbook.md): the previous team's
// manifest stays as that registration's record when the next team's lands,
// so a netuid may hold several manifests, one per registration. Two
// manifests naming the same registration are refused, as is a second
// manifest beside one that names no registration at all.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ROOT_NETUID } from "../apps/ui/src/lib/metagraphed/bittensor.ts";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const subnetsDir = path.join(repoRoot, "registry/subnets");
export const REVIEWED_BASELINE_MAX_NETUID = 128;

export interface SlotManifest {
  file: string;
  netuid: number;
  registered_at_block?: number;
  held_from_block?: number;
  held_until_block?: number;
}

function registryManifests(): SlotManifest[] {
  return fs
    .readdirSync(subnetsDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => {
      const raw = fs.readFileSync(path.join(subnetsDir, file), "utf8");
      const doc = JSON.parse(raw) as {
        netuid?: unknown;
        registered_at_block?: unknown;
        held_from_block?: unknown;
        held_until_block?: unknown;
      };
      if (typeof doc.netuid !== "number") {
        throw new Error(`registry/subnets/${file} has no numeric netuid`);
      }
      return {
        file,
        netuid: doc.netuid,
        ...(typeof doc.registered_at_block === "number"
          ? { registered_at_block: doc.registered_at_block }
          : {}),
        ...(typeof doc.held_from_block === "number"
          ? { held_from_block: doc.held_from_block }
          : {}),
        ...(typeof doc.held_until_block === "number"
          ? { held_until_block: doc.held_until_block }
          : {}),
      };
    });
}

export function slotCapProblems(
  manifests: readonly SlotManifest[],
  nativeNetuids: ReadonlySet<number>,
): string[] {
  const problems: string[] = [];
  const byNetuid = new Map<number, SlotManifest[]>();
  for (const manifest of manifests) {
    const { netuid } = manifest;
    if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65_535) {
      problems.push(`registry names netuid ${netuid}, which is not a u16`);
    }
    byNetuid.set(netuid, [...(byNetuid.get(netuid) ?? []), manifest]);
  }

  // A netuid holds one manifest per TENURE: one team's hold within one
  // registration. A re-registration is a new registration; a subnet that
  // changed hands without one (a transferred key, a relaunch under the same
  // key) is a new tenure of the same registration. Within a registration the
  // tenures follow one another, and only the last may still be open.
  const duplicates: string[] = [];
  const tenures: string[] = [];
  for (const [netuid, held] of [...byNetuid].sort(([a], [b]) => a - b)) {
    if (held.length < 2) continue;
    const files = held
      .map((manifest) => manifest.file)
      .sort()
      .join(", ");
    // Several manifests are several registrations or tenures only when each
    // names its registration; a manifest naming none could be any of them.
    if (held.some((manifest) => manifest.registered_at_block === undefined)) {
      duplicates.push(`${netuid} (${files})`);
      continue;
    }
    const byRegistration = new Map<number, SlotManifest[]>();
    for (const manifest of held) {
      const block = manifest.registered_at_block as number;
      byRegistration.set(block, [
        ...(byRegistration.get(block) ?? []),
        manifest,
      ]);
    }
    for (const [registered, group] of byRegistration) {
      if (group.length < 2) continue;
      const start = (manifest: SlotManifest) =>
        manifest.held_from_block ?? registered;
      const ordered = [...group].sort((a, b) => start(a) - start(b));
      const open = ordered.filter(
        (manifest) => manifest.held_until_block === undefined,
      );
      const overlapping = ordered.some((manifest, index) => {
        const next = ordered[index + 1];
        return (
          next !== undefined &&
          (manifest.held_until_block === undefined ||
            manifest.held_until_block > start(next))
        );
      });
      if (open.length > 1 || overlapping)
        duplicates.push(
          `${netuid} (${group
            .map((manifest) => manifest.file)
            .sort()
            .join(", ")})`,
        );
    }
  }
  for (const manifest of manifests) {
    const registered = manifest.registered_at_block;
    const from = manifest.held_from_block;
    const until = manifest.held_until_block;
    if (
      (from !== undefined && (registered === undefined || from < registered)) ||
      (until !== undefined && until <= (from ?? registered ?? -1))
    )
      tenures.push(manifest.file);
  }
  if (duplicates.length > 0) {
    problems.push(
      `registry has more than one overlay for one tenure of netuid(s): ${duplicates.join("; ")}`,
    );
  }
  if (tenures.length > 0) {
    problems.push(
      `registry has a tenure that does not lie within its registration (held_from_block before registered_at_block, or held_until_block not after the tenure's start): ${tenures.sort().join(", ")}`,
    );
  }

  const missingBaseline = Array.from(
    { length: REVIEWED_BASELINE_MAX_NETUID },
    (_, i) => i + 1,
  ).filter((netuid) => !byNetuid.has(netuid));
  if (missingBaseline.length > 0) {
    problems.push(
      `registry is missing reviewed baseline netuid(s): ${missingBaseline.join(", ")}`,
    );
  }
  const orphaned = [...byNetuid.keys()]
    .filter((netuid) => !nativeNetuids.has(netuid))
    .sort((a, b) => a - b);
  if (orphaned.length > 0) {
    problems.push(
      `registry has overlay netuid(s) absent from the Finney snapshot: ${orphaned.join(", ")}`,
    );
  }

  if (!byNetuid.has(ROOT_NETUID)) {
    problems.push(`registry has no root subnet (netuid ${ROOT_NETUID})`);
  }
  return problems;
}

function main(): void {
  const nativeSnapshot = JSON.parse(
    fs.readFileSync(
      path.join(repoRoot, "registry/native/finney-subnets.json"),
      "utf8",
    ),
  ) as { subnets: { netuid: number }[] };
  const manifests = registryManifests();
  const problems = slotCapProblems(
    manifests,
    new Set(nativeSnapshot.subnets.map(({ netuid }) => netuid)),
  );
  if (problems.length > 0) {
    console.error("validate:subnet-slot-cap FAILED\n");
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  const netuids = new Set(manifests.map((manifest) => manifest.netuid));
  console.log(
    `validate:subnet-slot-cap passed — ${manifests.length} overlays across ${netuids.size} netuids, root and ` +
      `netuids 1..${REVIEWED_BASELINE_MAX_NETUID} covered and all overlays present in the Finney snapshot.`,
  );
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  main();
}
