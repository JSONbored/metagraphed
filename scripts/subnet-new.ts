// Scaffold a new per-subnet registry file (registry/subnets/<name-slug>.json) for
// a subnet that doesn't have one yet, so a contributor can add surfaces to it with
// `npm run surface:add`. One file per subnet is the single-file contribution model.
//
//   npm run subnet:new -- --netuid 123 --write
//
// A subnet that changed hands without being re-registered (a transferred
// ownership, or a new project under the same owner) keeps its registration block. Close
// the previous team's manifest with `held_until_block`, then scaffold the new
// team's tenure:
//
//   npm run subnet:new -- --netuid 72 --held-from-block 9000000 --write
import path from "node:path";
import {
  classifyNativeName,
  listJsonFiles,
  loadNativeSnapshot,
  readJson,
  repoRoot,
  slugify,
  stableStringify,
  writeRepositoryJson,
} from "./lib.ts";

type Row = Record<string, unknown>;

const args = process.argv.slice(2);
const write = args.includes("--write");
const netuid = Number(valueAfter("--netuid"));
const heldFromArg = valueAfter("--held-from-block");
const heldFrom = heldFromArg === null ? null : Number(heldFromArg);

const native = await loadNativeSnapshot();
const subnet = ((native.subnets as Row[] | undefined) || []).find(
  (entry) => entry.netuid === netuid,
);
if (!subnet) fail("--netuid must be an active Finney netuid");

const subnetsDir = path.join(repoRoot, "registry/subnets");
const files = await listJsonFiles(subnetsDir);
if (
  heldFrom !== null &&
  (!Number.isInteger(heldFrom) ||
    heldFrom <= (subnet.registered_at_block as number))
)
  fail(
    `--held-from-block must be a block after SN${netuid}'s registration at ${subnet.registered_at_block}`,
  );
for (const file of files) {
  const doc = (await readJson(file)) as Row | null;
  // A manifest for a previous registration of this netuid does not block one
  // for the current registration, nor does a closed tenure of this one block
  // its successor's: each stays as its team's record.
  if (
    doc?.netuid !== netuid ||
    doc?.registered_at_block !== subnet.registered_at_block
  )
    continue;
  const relative = path.relative(repoRoot, file);
  if (!Number.isInteger(doc.held_until_block)) {
    fail(
      heldFrom === null
        ? `Subnet ${netuid} already has a file: ${relative}. ` +
            `Add surfaces to it with \`npm run surface:add -- --netuid ${netuid} ...\`.`
        : `${relative} still holds SN${netuid}: set its held_until_block to the block the team stopped holding the netuid before opening a successor's tenure.`,
    );
  }
  if (heldFrom === null || heldFrom < (doc.held_until_block as number))
    fail(
      `${relative} held SN${netuid} until block ${doc.held_until_block}: pass --held-from-block at or after it for the successor's tenure.`,
    );
}

// Never adopt a placeholder on-chain identity (e.g. "Team TBC") as the registry
// display name — require a real --name when the chain identity isn't usable.
const nameArg = valueAfter("--name");
const name =
  nameArg ||
  (classifyNativeName(subnet.name, netuid).quality === "chain"
    ? subnet.name
    : null);
if (!name) {
  fail(
    `SN${netuid}'s on-chain identity (${JSON.stringify(subnet.name || null)}) is a placeholder, not a real name. ` +
      `Pass --name "<real subnet name>" (check taostats or the subnet's source repo).`,
  );
}
if (classifyNativeName(name, netuid).quality !== "chain") {
  fail(
    `--name ${JSON.stringify(name)} looks like a placeholder — provide the subnet's real display name.`,
  );
}

const fileSlug = slugify(name) || `sn-${netuid}`;
const filePath = path.join(subnetsDir, `${fileSlug}.json`);
const document = {
  schema_version: 1,
  netuid,
  registered_at_block: subnet.registered_at_block,
  ...(heldFrom === null ? {} : { held_from_block: heldFrom }),
  name,
  slug: `sn-${netuid}`,
  status: subnet.status === "inactive" ? "inactive" : "active",
  categories: [] as string[],
  curation: { level: "community-seeded", review_state: "unreviewed" },
  surfaces: [] as unknown[],
};

if (write) {
  await writeRepositoryJson(filePath, document);
}

console.log(
  stableStringify({
    mode: write ? "write" : "dry-run",
    subnet_file: path.relative(repoRoot, filePath),
    document,
    next: `Add a surface: npm run surface:add -- --netuid ${netuid} --kind ... --url ... --source-url ... --provider ... --submitted-by ... --write`,
  }),
);

function valueAfter(flag: string): string | null {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1] || null;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
