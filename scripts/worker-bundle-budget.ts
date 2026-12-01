// PR-time guard on the compiled size of the one Worker this repository still
// deploys: metagraphed-wss-lb (wrangler.wss-lb.jsonc). Cloudflare rejects a
// Worker whose script + bound modules exceed the plan's gzipped size limit, and
// that limit is only enforced at deploy time -- post-merge. This gate
// reproduces the deploy-side bundling with `wrangler deploy --dry-run` (no
// network or auth), gzip-measures the produced JS + wasm modules, and fails
// the build if the total crosses the budget. It is also the proof, on every
// pull request, that the Worker still bundles at all.
//
// And of what it bundles: the Worker deploys from
// .github/workflows/deploy-wss-lb.yml only when a merge changes one of the
// paths that workflow names, so the build's own metafile is held to that list
// both ways. A source the bundle reads and the list misses would change the
// Worker without deploying it; a listed file the bundle no longer reads would
// redeploy it for nothing.
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { gzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { repoRoot } from "./lib.ts";

const KIB = 1024;

// Cloudflare's gzipped script limit is 3 MB on Workers Free
// (developers.cloudflare.com/workers/platform/limits/), the plan the account
// runs on. The Worker is a small proxy, so the budget sits far below it.
const CLOUDFLARE_FREE_LIMIT_KIB = 3 * 1024;
const WARN_KIB = Number(process.env.WORKER_BUNDLE_WARN_KIB ?? "512");
const FAIL_KIB = Number(process.env.WORKER_BUNDLE_FAIL_KIB ?? "1024");

if (!Number.isFinite(WARN_KIB) || !Number.isFinite(FAIL_KIB)) {
  console.error("Invalid WORKER_BUNDLE_WARN_KIB/WORKER_BUNDLE_FAIL_KIB value.");
  process.exit(1);
}

const DEPLOY_WORKFLOW = ".github/workflows/deploy-wss-lb.yml";
// What the deploy watches besides the bundle's sources: its config, its
// deploy script and the workflow itself.
const DEPLOY_INPUTS = [
  DEPLOY_WORKFLOW,
  "wrangler.wss-lb.jsonc",
  "scripts/deploy-worker-with-sourcemaps.sh",
];

/** The repository files a bundle is built from, from its esbuild metafile:
 * every input but a dependency's and wrangler's own generated shims. */
function bundleSources(metafile: {
  inputs?: Record<string, unknown>;
}): string[] {
  return Object.keys(metafile.inputs ?? {})
    .filter(
      (input) =>
        !input.split("/").includes("node_modules") &&
        !input.startsWith(".wrangler/") &&
        !input.startsWith("../") &&
        !path.isAbsolute(input),
    )
    .sort();
}

/** Where the deploy's watched paths and the bundle's sources disagree. */
function deployPathFindings(
  workflow: unknown,
  sources: readonly string[],
): string[] {
  const watched = (workflow as { on?: { push?: { paths?: unknown } } } | null)
    ?.on?.push?.paths;
  if (!Array.isArray(watched))
    return [`${DEPLOY_WORKFLOW} names no push paths`];
  const expected = new Set([...DEPLOY_INPUTS, ...sources]);
  return [
    ...[...expected]
      .filter((file) => !watched.includes(file))
      .map((file) => `${DEPLOY_WORKFLOW} does not watch ${file}`),
    ...watched
      .filter((file) => !expected.has(String(file)))
      .map(
        (file) =>
          `${DEPLOY_WORKFLOW} watches ${String(file)}, which the Worker is not built from`,
      ),
  ];
}

const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "worker-bundle-"));

try {
  const result = spawnSync(
    "npx",
    [
      "wrangler",
      "deploy",
      "--dry-run",
      "--config",
      "wrangler.wss-lb.jsonc",
      "--outdir",
      outDir,
      "--metafile",
      path.join(outDir, "bundle-meta.json"),
    ],
    { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );

  if (result.status !== 0) {
    console.error("wrangler deploy --dry-run failed:");
    console.error(result.stdout ?? "");
    console.error(result.stderr ?? "");
    process.exit(1);
  }

  // The deployable Worker bundle is the produced JS entry plus any bound wasm
  // modules. Source maps (.map) and asset metadata (README.md) are not uploaded
  // to the Worker, so they're excluded from the measurement.
  // Native ESM chunks live below chunks/. Count those too: otherwise splitting
  // a bundle would hide most deployed bytes from this gate.
  const entries = await fs.readdir(outDir, { recursive: true });
  const moduleFiles = entries
    .filter((name) => name.endsWith(".js") || name.endsWith(".wasm"))
    .sort();

  if (moduleFiles.length === 0) {
    console.error(`No Worker modules found in dry-run output (${outDir}).`);
    process.exit(1);
  }

  const findings = deployPathFindings(
    parseYaml(await fs.readFile(path.join(repoRoot, DEPLOY_WORKFLOW), "utf8")),
    bundleSources(
      JSON.parse(
        await fs.readFile(path.join(outDir, "bundle-meta.json"), "utf8"),
      ),
    ),
  );
  if (findings.length) {
    for (const finding of findings) console.error(finding);
    process.exit(1);
  }

  let totalGzip = 0;
  const rows: { name: string; gzip: number }[] = [];
  for (const name of moduleFiles) {
    const bytes = await fs.readFile(path.join(outDir, name));
    const gzip = gzipSync(bytes, { level: 9 }).length;
    totalGzip += gzip;
    rows.push({ name, gzip });
  }

  const totalKib = totalGzip / KIB;
  for (const row of rows) {
    console.log(`  ${row.name}: ${(row.gzip / KIB).toFixed(1)} KiB gzipped`);
  }
  console.log(
    `Worker bundle: ${totalKib.toFixed(1)} KiB gzipped ` +
      `(warn ${WARN_KIB} KiB, fail ${FAIL_KIB} KiB, ` +
      `Cloudflare Free limit ${CLOUDFLARE_FREE_LIMIT_KIB} KiB — ` +
      `${((totalKib / CLOUDFLARE_FREE_LIMIT_KIB) * 100).toFixed(1)}% used).`,
  );

  if (totalKib >= FAIL_KIB) {
    console.error(
      `Worker bundle ${totalKib.toFixed(1)} KiB exceeds the ${FAIL_KIB} KiB ` +
        `budget. Trim the Worker entry (workers/wss-lb.ts) or its ` +
        `dependencies before this reaches Cloudflare's ` +
        `${CLOUDFLARE_FREE_LIMIT_KIB} KiB Free-plan deploy limit.`,
    );
    process.exit(1);
  }

  if (totalKib >= WARN_KIB) {
    console.warn(
      `::warning::Worker bundle ${totalKib.toFixed(1)} KiB is within ` +
        `${(FAIL_KIB - totalKib).toFixed(1)} KiB of the ${FAIL_KIB} KiB fail ` +
        `budget. Keep an eye on the Worker bundle size.`,
    );
  }

  console.log("Worker bundle budget check passed.");
} finally {
  await fs.rm(outDir, { recursive: true, force: true });
}
