import { promises as fs } from "node:fs";
import path from "node:path";
import { cloudflareObservabilityErrors } from "./cloudflare-observability-policy.ts";
import {
  readJson,
  repoRoot,
  stableStringify,
  stripJsonComments,
} from "./lib.ts";

type Row = Record<string, unknown>;

// The one Worker this repository still deploys. The API, data, registry and
// UI Workers retired with their configs: the application and the UI serve
// natively, and the application's settings, crons and rate policies are
// declared in src/ (the native-environment contract tests hold them).
const WORKER_CONFIGS = ["wrangler.wss-lb.jsonc"];

const manifest: Row = await readJson(
  path.join(repoRoot, "public/metagraph/r2-manifest.json"),
);
const contracts: Row = await readJson(
  path.join(repoRoot, "public/metagraph/contracts.json"),
);
const apiIndex: Row = await readJson(
  path.join(repoRoot, "public/metagraph/api-index.json"),
);
const errors: string[] = [];
const configs: Row[] = [];

for (const configFile of WORKER_CONFIGS) {
  const workerConfig: Row = JSON.parse(
    stripJsonComments(
      await fs.readFile(path.join(repoRoot, configFile), "utf8"),
    ),
  );
  configs.push(workerConfig);
  errors.push(
    ...cloudflareObservabilityErrors(workerConfig).map(
      (error) => `${configFile}: ${error}`,
    ),
  );
}
check(
  manifest.bucket_binding === "METAGRAPH_ARCHIVE",
  "Archive manifest must name the logical object interface",
);
check(
  manifest.artifact_count === (manifest.artifacts as unknown[]).length,
  "R2 manifest artifact count must match artifacts length",
);
check(
  (manifest.artifacts as Row[]).every(
    (artifact) =>
      artifact.sha256 &&
      (artifact.path as string | undefined)?.startsWith("/metagraph/"),
  ),
  "R2 manifest artifacts must include sha256 and /metagraph paths",
);
check(
  contracts.primary_domain === "api.metagraph.sh",
  "contracts primary domain must be api.metagraph.sh",
);
check(
  apiIndex.primary_domain === "api.metagraph.sh",
  "api index primary domain must be api.metagraph.sh",
);

for (const forbidden of ["subnet.health", "localhost", "127.0.0.1"]) {
  check(
    !JSON.stringify({ configs, contracts, apiIndex }).includes(forbidden),
    `Cloudflare config/contracts must not reference ${forbidden}`,
  );
}

if (errors.length > 0) {
  console.error(
    `Cloudflare verification failed with ${errors.length} issue(s):`,
  );
  for (const error of errors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

console.log(
  stableStringify({
    mode: "dry-run",
    status: "passed",
    r2_artifact_count: manifest.artifact_count,
    api_route_count: (apiIndex.routes as unknown[]).length,
  }),
);

function check(condition: unknown, message: string): void {
  if (!condition) {
    errors.push(message);
  }
}
