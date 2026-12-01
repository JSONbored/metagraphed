// PR-time guard on the compiled size of the one Worker this repository still
// deploys: metagraphed-wss-lb (wrangler.wss-lb.jsonc). Cloudflare rejects a
// Worker whose script + bound modules exceed the plan's gzipped size limit, and
// that limit is only enforced at deploy time -- post-merge. This gate
// reproduces the deploy-side bundling with `wrangler deploy --dry-run` (no
// network or auth), gzip-measures the produced JS + wasm modules, and fails
// the build if the total crosses the budget. It is also the proof, on every
// pull request, that the Worker still bundles at all.
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { gzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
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
