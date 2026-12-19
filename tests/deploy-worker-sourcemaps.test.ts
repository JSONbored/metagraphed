// The Worker deploy script's FAILURE POSTURE (#11421) and its PostHog release
// identity (#14208).
//
// `scripts/deploy-worker-with-sourcemaps.sh` ships the production Worker, and
// it had no test. On 2026-08-17 every Workers Build in the account failed
// at `posthog-cli sourcemap inject` -- a 30s network timeout to
// `us.i.posthog.com` -- on three Workers and unrelated branches, identically on
// retrigger. The wrangler build had SUCCEEDED in every one; the bytes were
// ready to ship. A third-party observability endpoint being unreachable had
// become an estate-wide deploy outage.
//
// The script's own header already had the rule, written for #10916 when the
// cli could be MISSING: "A Worker deployed without symbolication is a small
// observability loss; a Worker that did not deploy is an outage." It simply
// was not applied to the cli FAILING. These tests pin both halves, plus the one
// failure that must stay fatal.
//
// #14208 adds the other half of the contract: the runtime reads its release
// from the Cloudflare version tag (`CF_VERSION_METADATA.tag`), while the maps
// upload under `--release-version`. Both must be the one exact value the
// script computes, or PostHog can never line a captured exception up with its
// uploaded map. And the credentials come from the secret-backed
// HOG_PERSONAL_API_KEY/HOG_PROJECT_ID contract, never printed.
//
// Driven through a stubbed PATH rather than mocked internals: the thing under
// test is a bash script's control flow under `set -euo pipefail`, and the only
// honest way to exercise that is to run it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "vitest";

const SCRIPT = join(
  import.meta.dirname,
  "..",
  "scripts",
  "deploy-worker-with-sourcemaps.sh",
);

const COMMIT_SHA = "1111111111111111111111111111111111111111";
const CANARY_KEY = "phc_canary_secret_value_do_not_print";
const CANARY_PROJECT = "canary-project-id";

/**
 * A sandbox whose `npx` and `git` are shell stubs that log every invocation.
 *
 * `failInject`/`failUpload` make the matching posthog phase exit non-zero,
 * which is exactly what the live outage did.
 */
function sandbox({
  failInject = false,
  failUpload = false,
  emitBundles = 1,
  customModules = false,
  sha = COMMIT_SHA,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-sourcemaps-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "calls.log");

  writeFileSync(
    join(bin, "npx"),
    `#!/usr/bin/env bash
echo "npx $*" >> ${JSON.stringify(log)}
args="$*"
case "$args" in
  *"--no-install hog --version"*) exit 0 ;;
  *"error-tracking inject"*)
    ${customModules ? "[ -f dist/worker-wrangler/chunks/lazy.js.map ] || exit 1" : ":"}
    exit ${failInject ? 1 : 0} ;;
  *"error-tracking upload"*) exit ${failUpload ? 1 : 0} ;;
  *"--dry-run"*)
    # wrangler's build phase: write the bundle(s) the script then globs for.
    outdir=""
    prev=""
    for a in $args; do
      if [ "$prev" = "--outdir" ]; then outdir="$a"; fi
      prev="$a"
    done
    mkdir -p "$outdir"
    for i in $(seq 1 ${emitBundles}); do echo "// bundle" > "$outdir/entry$i.js"; done
    ${
      customModules
        ? `mkdir -p dist/api-modules/chunks
    cp "$outdir/entry1.js" dist/api-modules/entry1.js
    echo '{}' > dist/api-modules/entry1.js.map
    echo '// deferred module' > dist/api-modules/chunks/lazy.js
    echo '{}' > dist/api-modules/chunks/lazy.js.map`
        : ":"
    }
    exit 0 ;;
  *) exit 0 ;;
esac
`,
    { mode: 0o755 },
  );
  chmodSync(join(bin, "npx"), 0o755);

  writeFileSync(
    join(bin, "git"),
    `#!/usr/bin/env bash
echo "${sha}"
`,
    { mode: 0o755 },
  );
  chmodSync(join(bin, "git"), 0o755);

  return { dir, bin, log };
}

type Credentials =
  | "hog"
  | "hog-aliases"
  | "legacy-aliases"
  | "none"
  | "key-only"
  | "project-only";

const CREDENTIALS: Record<Credentials, Record<string, string>> = {
  hog: { HOG_PERSONAL_API_KEY: CANARY_KEY, HOG_PROJECT_ID: CANARY_PROJECT },
  "hog-aliases": {
    POSTHOG_CLI_API_KEY: CANARY_KEY,
    POSTHOG_CLI_PROJECT_ID: CANARY_PROJECT,
  },
  "legacy-aliases": {
    HOG_PERSONAL_API_KEY: CANARY_KEY,
    POSTHOG_CLI_PROJECT_ID: CANARY_PROJECT,
  },
  none: {},
  "key-only": { HOG_PERSONAL_API_KEY: CANARY_KEY },
  "project-only": { HOG_PROJECT_ID: CANARY_PROJECT },
};

function run(
  opts: Parameters<typeof sandbox>[0] & {
    preview?: boolean;
    credentials?: Credentials;
  } = {},
): { calls: string[]; failed: boolean; output: string } {
  const { dir, bin, log } = sandbox(opts);
  const args = [
    opts.customModules ? "wrangler.jsonc" : "fake.jsonc",
    ...(opts.preview ? ["--preview"] : []),
  ];
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    "HOG_PERSONAL_API_KEY",
    "HOG_PROJECT_ID",
    "POSTHOG_CLI_API_KEY",
    "POSTHOG_CLI_PROJECT_ID",
  ]) {
    delete env[name];
  }
  Object.assign(env, CREDENTIALS[opts.credentials ?? "hog-aliases"], {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  });
  let failed = false;
  let output: string;
  try {
    output = execFileSync("bash", [SCRIPT, ...args], {
      cwd: dir,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    failed = true;
    const caught = error as { stdout?: string; stderr?: string };
    output = `${caught.stdout ?? ""}${caught.stderr ?? ""}`;
  }
  // The log is absent only if the script died before its first stub call --
  // itself a result worth reporting as "no calls" rather than a throw here.
  let calls: string[];
  try {
    calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  } catch {
    calls = [];
  }
  return { calls, failed, output };
}

/** Did a wrangler call that actually SHIPS (not `--dry-run`) happen? */
const shipped = (calls: string[]) =>
  calls.some((c) => c.includes("wrangler") && !c.includes("--dry-run"));

/** The calls that actually ship the Worker (deploy or versions upload). */
const shippingCalls = (calls: string[]) =>
  calls.filter((c) => c.includes("wrangler") && !c.includes("--dry-run"));

/** Pull `--flag value` out of a logged npx invocation. */
function flag(call: string, name: string): string | undefined {
  const match = call.match(new RegExp(`${name} (\\S+)`));
  return match?.[1];
}

describe("the deploy survives PostHog being unreachable (#11421)", () => {
  test("a healthy run injects, uploads, and ships the injected bundle", () => {
    const { calls, failed } = run();
    assert.equal(failed, false);
    assert.ok(calls.some((c) => c.includes("error-tracking inject")));
    assert.ok(calls.some((c) => c.includes("error-tracking upload")));
    // The injected file is shipped with --no-bundle, or wrangler's esbuild
    // would rebuild from source and discard the chunk marker.
    assert.ok(
      calls.some((c) => c.includes("--no-bundle")),
      "the exact injected bundle is what ships",
    );
  });

  test("a failing INJECT still deploys, without symbolication", () => {
    const { calls, failed } = run({ failInject: true });
    assert.equal(failed, false, "a posthog outage is not a deploy outage");
    assert.ok(shipped(calls), "the Worker still shipped");
    assert.ok(
      !calls.some((c) => c.includes("error-tracking upload")),
      "and did not try to upload a map for a bundle it never injected",
    );
    assert.ok(
      !calls.some((c) => c.includes("--no-bundle")),
      "the fallback rebuilds from source rather than shipping a half-injected file",
    );
  });

  test("the API stages external chunk maps and ships one unambiguous entry", () => {
    const { calls, failed } = run({ customModules: true });
    assert.equal(failed, false);
    assert.ok(calls.some((c) => c.includes("error-tracking upload")));
    assert.ok(
      calls.some(
        (c) =>
          c.includes("dist/worker-wrangler/entry1.js") &&
          c.includes("--no-bundle"),
      ),
    );
  });

  test("a failing UPLOAD still deploys, and ships no orphan chunk id", () => {
    // The subtler half. `inject` succeeded, so the bundle in $OUTDIR carries a
    // chunk marker -- but its map never landed. Shipping THAT file would leave
    // PostHog resolving traces against a chunk id it has no map for. The
    // fallback rebuilds from source, so the marker never reaches production.
    const { calls, failed } = run({ failUpload: true });
    assert.equal(failed, false);
    assert.ok(shipped(calls), "the Worker still shipped");
    assert.ok(
      !calls.some((c) => c.includes("--no-bundle")),
      "the marked bundle is NOT what ships when its map failed to upload",
    );
  });

  test("an ambiguous bundle glob still FAILS -- that one is ours", () => {
    // The control that stops "tolerate failures" becoming "tolerate anything".
    // Two .js files means wrangler emitted something this script cannot reason
    // about, and shipping the wrong one mis-symbolicates silently. A third
    // party being down is not our bug; this is.
    const { failed } = run({ emitBundles: 2 });
    assert.equal(failed, true);
  });

  test("the preview mode takes the same posture", () => {
    const { calls, failed } = run({ failInject: true, preview: true });
    assert.equal(failed, false);
    assert.ok(calls.some((c) => c.includes("versions upload")));
  });
});

describe("PostHog credentials come from the secret-backed environment (#14208)", () => {
  test.each<Credentials>(["hog", "hog-aliases", "legacy-aliases"])(
    "the %s credential shape enables inject and upload",
    (credentials) => {
      const { calls, failed } = run({ credentials });
      assert.equal(failed, false);
      assert.ok(calls.some((c) => c.includes("error-tracking inject")));
      assert.ok(calls.some((c) => c.includes("error-tracking upload")));
    },
  );

  test.each<Credentials>(["none", "key-only", "project-only"])(
    "the %s shape leaves the deploy inert -- no PostHog CLI calls, still ships",
    (credentials) => {
      const { calls, failed, output } = run({ credentials });
      assert.equal(failed, false);
      assert.ok(shipped(calls), "the Worker still shipped");
      assert.ok(!calls.some((c) => c.includes("hog")));
      assert.ok(!calls.some((c) => c.includes("error-tracking")));
      // The runtime release tag is still commit-derived even with upload off.
      assert.equal(
        flag(shippingCalls(calls)[0], "--tag"),
        COMMIT_SHA,
        "runtime release identity does not depend on PostHog being configured",
      );
      assert.ok(!output.includes("warning: hog"));
    },
  );

  test("the API key and project ID are never printed or passed on argv", () => {
    const { calls, output } = run({ credentials: "hog" });
    assert.ok(!output.includes(CANARY_KEY), "key must not be printed");
    assert.ok(
      !output.includes(CANARY_PROJECT),
      "project id must not be printed",
    );
    assert.ok(
      !calls.some((c) => c.includes(CANARY_KEY) || c.includes(CANARY_PROJECT)),
      "credentials travel through the environment, never argv",
    );
  });

  test("every hog phase runs the lockfile-local CLI via npx --no-install hog", () => {
    // Regression: a bare `npx error-tracking` would resolve an unrelated
    // registry package with the PostHog credentials in the environment.
    const { calls, failed } = run();
    assert.equal(failed, false);
    const hogCalls = calls.filter((c) => c.includes("error-tracking"));
    assert.deepEqual(
      hogCalls.map((c) => c.split(" ").slice(0, 3).join(" ")),
      ["npx --no-install hog", "npx --no-install hog"],
    );
    for (const call of hogCalls) {
      assert.ok(
        call.startsWith("npx --no-install hog "),
        `expected local hog CLI, got: ${call}`,
      );
    }
  });
});

describe("runtime release identity and uploaded map release agree exactly (#14208)", () => {
  test("production tags the shipped version with the same release version the maps upload under", () => {
    const { calls, failed } = run();
    assert.equal(failed, false);
    const inject = calls.find((c) => c.includes("error-tracking inject"));
    const upload = calls.find((c) => c.includes("error-tracking upload"));
    const ship = shippingCalls(calls);
    assert.equal(ship.length, 1);
    assert.equal(flag(inject!, "--release-name"), "metagraphed-fake");
    assert.equal(flag(upload!, "--release-name"), "metagraphed-fake");
    assert.equal(flag(inject!, "--release-version"), COMMIT_SHA);
    assert.equal(flag(upload!, "--release-version"), COMMIT_SHA);
    // The runtime reads `CF_VERSION_METADATA.tag` (src/usage-telemetry.ts
    // resolveDeployment), which --tag sets on the uploaded version.
    assert.equal(
      flag(ship[0], "--tag"),
      flag(upload!, "--release-version"),
      "runtime tag and uploaded release version must be the one exact value",
    );
    assert.equal(flag(ship[0], "--message"), COMMIT_SHA);
  });

  test("preview derives both from `<sha>-preview`, never the bare commit", () => {
    const { calls, failed } = run({ preview: true });
    assert.equal(failed, false);
    const inject = calls.find((c) => c.includes("error-tracking inject"));
    const upload = calls.find((c) => c.includes("error-tracking upload"));
    const ship = shippingCalls(calls);
    assert.equal(ship.length, 1);
    assert.ok(ship[0].includes("versions upload"));
    assert.equal(flag(inject!, "--release-version"), `${COMMIT_SHA}-preview`);
    assert.equal(flag(upload!, "--release-version"), `${COMMIT_SHA}-preview`);
    assert.equal(
      flag(ship[0], "--tag"),
      `${COMMIT_SHA}-preview`,
      "preview runtime identity is the tagged preview release, not a UUID",
    );
  });

  test("the fallback deploy tags the version even when injection was skipped", () => {
    const { calls, failed } = run({ failInject: true });
    assert.equal(failed, false);
    const ship = shippingCalls(calls);
    assert.equal(ship.length, 1);
    assert.equal(
      flag(ship[0], "--tag"),
      COMMIT_SHA,
      "a PostHog outage must not change the runtime release identity",
    );
  });
});
