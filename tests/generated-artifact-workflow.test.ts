import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import sharp from "sharp";
import { test } from "vitest";
import { parse } from "yaml";

import { writeDerivatives } from "../scripts/build-logo-thumbnails.ts";

interface Step {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

const WORKFLOW_PATH = "../.github/workflows/sync-contract-artifacts.yml";
const workflowFile = new URL(WORKFLOW_PATH, import.meta.url);
const workflow = parse(readFileSync(workflowFile, "utf8"));
const steps = workflow.jobs.generate.steps as Step[];
const captures = steps.filter((step) =>
  step.run?.includes("PY_GENERATED_CONTRACT_RECEIPT"),
);
assert.equal(captures.length, 1, "execute the actual single capture block");
const capture = captures[0];
const marker = "PY_GENERATED_CONTRACT_RECEIPT";
const expression = `^python3 - <<'${marker}'\\n([\\s\\S]+)\\n${marker}\\s*$`;
const pattern = new RegExp(expression);
const match = pattern.exec(capture.run!);
assert.ok(match, "capture must remain extractable as the real inline Python");
const captureCode = match[1];

const CONTRACT_PATHS = [
  "public/metagraph/openapi.json",
  "public/metagraph/contracts.json",
  "public/metagraph/api-index.json",
  "public/metagraph/types.d.ts",
  "packages/contract/index.d.ts",
  "generated/metagraphed-client.ts",
  "generated/graphql/schema.ts",
  "generated/graphql/types.ts",
  "packages/client/src/metagraphed-client.ts",
  "packages/client/dist/index.js",
  "packages/client/dist/index.cjs",
  "apps/ui/content/docs/api-reference/example.mdx",
];
const CATALOG_PATHS = ["README.md", "apps/ui/content/docs/catalog.mdx"];
const EXCLUDED_PATHS = [
  "public/metagraph/r2-manifest.json",
  "public/metagraph/schemas/index.json",
  "public/metagraph/operational-surfaces.json",
];
const LOGOS = "apps/ui/public/logos";
const MANIFEST = `${LOGOS}/display/manifest.json`;
const IDENTITY = `${LOGOS}/display/sharing-identity.json`;
const NEW_CONTRACT = "generated/graphql/schema.ts";

interface Fixture {
  base: string;
  root: string;
  runner: string;
  source: string;
}

function git(root: string, ...args: string[]): Buffer {
  return execFileSync("git", args, { cwd: root, stdio: "pipe" });
}

function put(root: string, name: string, value: string | Uint8Array): void {
  const file = path.join(root, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, value);
}

function hash(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

async function fixture(): Promise<Fixture> {
  const base = mkdtempSync(path.join(tmpdir(), "generated-workflow-"));
  const root = path.join(base, "repository");
  const runner = path.join(base, "runner");
  mkdirSync(root);
  mkdirSync(runner);
  put(root, "package-lock.json", '{"lockfileVersion":3,"packages":{}}\n');
  put(root, ".gitignore", "generated/\napps/ui/public/logos/sharing/\n");
  for (const name of [...CONTRACT_PATHS, ...EXCLUDED_PATHS]) {
    if (name !== NEW_CONTRACT) put(root, name, `committed ${name}\n`);
  }
  const original = await sharp({
    create: {
      width: 320,
      height: 200,
      channels: 4,
      background: { r: 40, g: 80, b: 120, alpha: 0.5 },
    },
  })
    .png()
    .toBuffer();
  put(root, `${LOGOS}/mark.png`, original);
  const manifest = await writeDerivatives(path.join(root, LOGOS));
  const entry = manifest.entries[0];
  const legacy = {
    version: 1,
    format: "webp",
    max_dimension: 96,
    quality: 90,
    entries: [
      {
        source_path: entry.source_path,
        source_sha256: entry.source_sha256,
        source_bytes: entry.source_bytes,
        display_path: entry.display_path,
        display_sha256: entry.display_sha256,
        display_bytes: entry.display_bytes,
        width: entry.width,
        height: entry.height,
      },
    ],
  };
  put(root, MANIFEST, JSON.stringify(legacy));
  rmSync(path.join(root, IDENTITY));
  const display = readFileSync(path.join(root, LOGOS, "display", "mark.webp"));
  put(root, `${LOGOS}/display/removed.webp`, display);
  rmSync(path.join(root, LOGOS, "sharing"), { recursive: true });
  git(root, "init", "-q");
  git(root, "add", "--force", ".");
  git(
    root,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-qm",
    "fixture",
  );
  const source = git(root, "rev-parse", "HEAD").toString().trim();
  return { base, root, runner, source };
}

function execute(value: Fixture, preset?: string, source = value.source) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SOURCE_SHA: source,
    WORKFLOW_SHA: "1".repeat(40),
    WORKFLOW_REF: "fixture/workflow@refs/heads/main",
    GITHUB_REPOSITORY: "fixture/repository",
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
    RUNNER_TEMP: value.runner,
  };
  delete env.ARTIFACT_PRESET;
  if (preset !== undefined) env.ARTIFACT_PRESET = preset;
  return spawnSync("python3", ["-c", captureCode], {
    cwd: value.root,
    env,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
  });
}

function output(value: Fixture, preset: "contracts" | "catalog" | "logos") {
  const kind = { contracts: "contract", catalog: "catalog", logos: "logo" }[
    preset
  ];
  const directory = path.join(value.runner, `generated-${kind}-output`);
  const receipt = JSON.parse(
    readFileSync(path.join(directory, "receipt.json"), "utf8"),
  );
  const patch = readFileSync(path.join(directory, `generated-${kind}.patch`));
  assert.equal(receipt.status, "success");
  assert.equal(receipt.artifact_preset, preset);
  assert.equal(receipt.source_sha, value.source);
  const tree = git(value.root, "rev-parse", "HEAD^{tree}").toString().trim();
  assert.equal(receipt.source_tree, tree);
  const lock = readFileSync(path.join(value.root, "package-lock.json"));
  assert.equal(receipt.lock_sha256, hash(lock));
  assert.equal(receipt.source_lock_sha256, hash(lock));
  assert.equal(receipt.patch_sha256, hash(patch));
  const changed = JSON.parse(
    readFileSync(path.join(directory, "changed-paths.json"), "utf8"),
  );
  assert.deepEqual(changed, receipt.changed_paths);
  return { directory, receipt, patch };
}

function refused(value: Fixture, preset: string, expected: RegExp): void {
  const result = execute(value, preset);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, expected);
  for (const kind of ["contract", "catalog", "logo"]) {
    assert.equal(
      existsSync(path.join(value.runner, `generated-${kind}-output`)),
      false,
    );
  }
}

test("generation presets preserve default sync and isolate exact read-only jobs", () => {
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs).sort(), [
    "artifact_preset",
    "branch",
    "mode",
    "source_sha",
  ]);
  assert.deepEqual(inputs.mode.options, [
    "sync",
    "generate-only",
    "resolve-lock",
    "commit-to-branch",
  ]);
  assert.equal(inputs.mode.default, "sync");
  assert.deepEqual(inputs.artifact_preset.options, [
    "contracts",
    "catalog",
    "logos",
  ]);
  assert.equal(inputs.artifact_preset.default, "contracts");
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.deepEqual(workflow.on.schedule, [{ cron: "40 5 * * *" }]);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  const sync = workflow.jobs.sync;
  assert.deepEqual(sync.permissions, {
    contents: "write",
    "pull-requests": "write",
  });
  assert.match(sync.if, /inputs\.mode == 'sync'/);
  const built = sync.steps.some((step: Step) => step.run === "npm run build");
  assert.ok(built);
  const job = workflow.jobs.generate;
  assert.match(job.if, /workflow_dispatch/);
  assert.match(job.if, /inputs\.mode == 'generate-only'/);
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.equal(job.env, undefined);
  assert.equal(
    capture.env?.ARTIFACT_PRESET,
    "${{ steps.source.outputs.preset }}",
  );
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  assert.equal(checkout?.with?.["persist-credentials"], false);
  assert.equal(checkout?.with?.ref, "${{ steps.source.outputs.sha }}");
  const generation = JSON.stringify(job);
  assert.ok(!generation.includes("secrets."));
  assert.ok(!generation.includes("create-pull-request"));
  assert.ok(!generation.includes("gh pr"));
  assert.ok(!generation.includes("git push"));
  assert.ok(!generation.includes("npm run deploy"));
  const commands = steps.map((step) => step.run ?? "").join("\n");
  assert.match(commands, /\^\[0-9a-fA-F\]\{40\}\$/);
  assert.ok(commands.includes('test "$(git rev-parse HEAD)" = "$SOURCE_SHA"'));
  assert.ok(commands.includes("npm ci --ignore-scripts"));
  assert.ok(commands.includes("npm run build:logo-thumbnails"));
  assert.ok(commands.includes("npm run validate:logo-thumbnails"));
  const contractCondition = "steps.source.outputs.preset != 'logos'";
  const logoCondition = "steps.source.outputs.preset == 'logos'";
  const fixedCommands = new Map([
    ["npm ci", contractCondition],
    [
      "METAGRAPH_PRODUCTION_BUILD=0 METAGRAPH_PRESERVE_PROBE_HEALTH=1 npm run build",
      contractCondition,
    ],
    ["npm run build --workspace=packages/client", contractCondition],
    ["node scripts/generate-openapi-docs.ts", contractCondition],
    ["npm ci --ignore-scripts", logoCondition],
    ["npm run build:logo-thumbnails", logoCondition],
    ["npm run validate:logo-thumbnails", logoCondition],
  ]);
  for (const [command, condition] of fixedCommands) {
    const selected = steps.filter((step) => step.run === command);
    assert.equal(selected.length, 1);
    assert.equal(selected[0].if, condition);
  }
  const catalog = steps.find((step) =>
    step.run?.includes("npm run readme:catalog"),
  );
  assert.equal(catalog?.if, "steps.source.outputs.preset == 'catalog'");
  assert.match(catalog?.run ?? "", /npm run validate:readme-catalog/);
  const check = steps.findIndex(
    (step) => step.run === "npm run validate:logo-thumbnails",
  );
  assert.ok(check < steps.indexOf(capture));

  // Preserve the existing independent lock lane without changing its internals.
  const resolve = workflow.jobs.resolve;
  assert.match(resolve.if, /workflow_dispatch/);
  assert.match(resolve.if, /inputs\.mode == 'resolve-lock'/);
  assert.deepEqual(resolve.permissions, { contents: "read" });
  const lockSteps = resolve.steps as Step[];
  const lockCheckout = lockSteps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  assert.equal(lockCheckout?.with?.["persist-credentials"], false);
  assert.equal(lockCheckout?.with?.ref, "${{ steps.source.outputs.sha }}");
  const resolution = lockSteps.find(
    (step) => step.name === "Resolve root lock without lifecycle scripts",
  );
  const lockCommand =
    'command = ["npm", "install", "--package-lock-only", ' +
    '"--ignore-scripts", "--no-audit", "--no-fund"]';
  assert.ok(resolution?.run?.includes(lockCommand));
  const lockJob = JSON.stringify(resolve);
  assert.ok(!lockJob.includes("secrets."));
  assert.ok(!lockJob.includes("create-pull-request"));
  assert.ok(!lockJob.includes("git push"));
  assert.ok(!lockJob.includes("npm run deploy"));
});

for (const preset of [undefined, "", "contracts"] as const) {
  test(`contract capture keeps legacy allowlist for preset ${String(preset)}`, async () => {
    const value = await fixture();
    try {
      for (const name of [...CONTRACT_PATHS, ...EXCLUDED_PATHS]) {
        put(value.root, name, `generated ${name}\n`);
      }
      const added = "generated/graphql/new.ts";
      // Only the exact two GraphQL outputs belong to this preset.
      put(value.root, added, "ignored and deliberately not selected\n");
      const result = execute(value, preset);
      assert.equal(result.status, 0, result.stderr);
      const captured = output(value, "contracts");
      assert.deepEqual(
        captured.receipt.changed_paths,
        CONTRACT_PATHS.toSorted(),
      );
      assert.deepEqual(
        captured.receipt.excluded_paths,
        EXCLUDED_PATHS.toSorted(),
      );
      assert.ok(!captured.patch.includes(Buffer.from(added)));
      const commands = captured.receipt.commands.map(
        (entry: { command: string }) => entry.command,
      );
      assert.deepEqual(commands, [
        "npm ci",
        "METAGRAPH_PRODUCTION_BUILD=0 METAGRAPH_PRESERVE_PROBE_HEALTH=1 npm run build",
        "npm run build --workspace=packages/client",
        "cd apps/ui && node scripts/generate-openapi-docs.ts",
      ]);
      for (const name of CONTRACT_PATHS) {
        const body = readFileSync(path.join(value.root, name));
        assert.equal(captured.receipt.output_sha256[name], hash(body));
      }
    } finally {
      rmSync(value.base, { recursive: true, force: true });
    }
  });
}

test("catalog capture adds only the two curated catalog documents to the contract allowlist", async () => {
  const value = await fixture();
  try {
    for (const name of CATALOG_PATHS)
      put(value.root, name, `generated ${name}\n`);
    refused(value, "contracts", /Unexpected generation changes/);
    const unexpected = "apps/ui/content/docs/other.mdx";
    put(value.root, unexpected, "unrelated content\n");
    refused(value, "catalog", /Unexpected generation changes/);
    rmSync(path.join(value.root, unexpected));

    const result = execute(value, "catalog");
    assert.equal(result.status, 0, result.stderr);
    const captured = output(value, "catalog");
    assert.deepEqual(captured.receipt.changed_paths, CATALOG_PATHS.toSorted());
    for (const name of CATALOG_PATHS) {
      const body = readFileSync(path.join(value.root, name));
      assert.equal(captured.receipt.output_sha256[name], hash(body));
    }
  } finally {
    rmSync(value.base, { recursive: true, force: true });
  }
});

test("logo capture includes ignored binary additions and display deletions losslessly", async () => {
  const value = await fixture();
  try {
    const manifest = await writeDerivatives(path.join(value.root, LOGOS));
    const result = execute(value, "logos");
    assert.equal(result.status, 0, result.stderr);
    const captured = output(value, "logos");
    const png = `${LOGOS}/${manifest.entries[0].sharing_path}`;
    const deleted = `${LOGOS}/display/removed.webp`;
    const changed = [MANIFEST, IDENTITY, deleted, png].sort();
    assert.deepEqual(captured.receipt.changed_paths, changed);
    assert.equal(captured.receipt.output_sha256[deleted], null);
    assert.ok(captured.patch.includes(Buffer.from("GIT binary patch")));
    assert.equal(captured.receipt.manifest_entries, 1);
    assert.equal(captured.receipt.unique_sharing_paths, 1);
    const original = `${LOGOS}/mark.png`;
    const source = readFileSync(path.join(value.root, original));
    assert.equal(captured.receipt.original_sha256[original], hash(source));
    const bytes = readFileSync(path.join(value.root, png));
    assert.equal(captured.receipt.sharing_output_sha256[png], hash(bytes));
    const manifestBytes = readFileSync(path.join(value.root, MANIFEST));
    assert.equal(captured.receipt.manifest_sha256, hash(manifestBytes));
    const identityBytes = readFileSync(path.join(value.root, IDENTITY));
    const identityHash = hash(identityBytes);
    const identity = JSON.parse(identityBytes.toString("utf8"));
    assert.equal(identity.version, 1);
    assert.match(identity.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(captured.receipt.sharing_identity, identity);
    assert.equal(captured.receipt.sharing_identity_sha256, identityHash);
    assert.equal(captured.receipt.output_sha256[IDENTITY], identityHash);
    const display = `${LOGOS}/display/${manifest.entries[0].display_path}`;
    const displayBytes = readFileSync(path.join(value.root, display));
    const displayHash = captured.receipt.display_output_sha256[display];
    assert.equal(displayHash, hash(displayBytes));
    assert.deepEqual(captured.receipt.sharing_policy, manifest.sharing);
    const commands = captured.receipt.commands.map(
      (entry: { command: string }) => entry.command,
    );
    assert.deepEqual(commands, [
      "npm ci --ignore-scripts",
      "npm run build:logo-thumbnails",
      "npm run validate:logo-thumbnails",
    ]);
    const restored = path.join(value.base, "restored");
    const clone = ["clone", "-q", "--no-hardlinks", value.root, restored];
    execFileSync("git", clone);
    const patch = path.join(captured.directory, "generated-logo.patch");
    git(restored, "apply", "--binary", patch);
    for (const name of captured.receipt.changed_paths as string[]) {
      const file = path.join(restored, name);
      const expected = captured.receipt.output_sha256[name];
      if (expected === null) assert.equal(existsSync(file), false);
      else assert.equal(hash(readFileSync(file)), expected);
    }
    assert.deepEqual(readFileSync(path.join(restored, original)), source);
  } finally {
    rmSync(value.base, { recursive: true, force: true });
  }
});

test("logo capture records the identity hash when generation is unchanged", async () => {
  const value = await fixture();
  try {
    await writeDerivatives(path.join(value.root, LOGOS));
    git(value.root, "add", "--force", LOGOS);
    git(
      value.root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "generated baseline",
    );
    value.source = git(value.root, "rev-parse", "HEAD").toString().trim();
    const identityBytes = readFileSync(path.join(value.root, IDENTITY));
    const result = execute(value, "logos");
    assert.equal(result.status, 0, result.stderr);
    const captured = output(value, "logos");
    assert.deepEqual(captured.receipt.changed_paths, []);
    assert.deepEqual(captured.receipt.output_sha256, {});
    assert.equal(captured.patch.byteLength, 0);
    const identity = JSON.parse(identityBytes.toString("utf8"));
    assert.equal(identity.version, 1);
    assert.match(identity.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(captured.receipt.sharing_identity, identity);
    assert.equal(captured.receipt.sharing_identity_sha256, hash(identityBytes));
  } finally {
    rmSync(value.base, { recursive: true, force: true });
  }
});

test("logo capture refuses JSON outside the two exact display indexes", async () => {
  const value = await fixture();
  try {
    await writeDerivatives(path.join(value.root, LOGOS));
    const unexpected = [
      `${LOGOS}/display/unexpected.json`,
      `${LOGOS}/display/nested/sharing-identity.json`,
    ];
    for (const name of unexpected) {
      put(value.root, name, "{}\n");
      refused(value, "logos", /Unexpected logo output path/);
      rmSync(path.join(value.root, name));
    }
  } finally {
    rmSync(value.base, { recursive: true, force: true });
  }
});

test("empty generation captures an empty patch rather than the whole diff", async () => {
  const value = await fixture();
  try {
    put(value.root, EXCLUDED_PATHS[0], "excluded drift\n");
    const result = execute(value, "contracts");
    assert.equal(result.status, 0, result.stderr);
    const captured = output(value, "contracts");
    assert.deepEqual(captured.receipt.changed_paths, []);
    assert.equal(captured.patch.byteLength, 0);
  } finally {
    rmSync(value.base, { recursive: true, force: true });
  }
});

test("logo capture refuses a manifest hash detached from its PNG bytes", async () => {
  const value = await fixture();
  try {
    const manifest = await writeDerivatives(path.join(value.root, LOGOS));
    manifest.entries[0].sharing_sha256 = "0".repeat(64);
    put(value.root, MANIFEST, JSON.stringify(manifest));
    refused(value, "logos", /Manifest byte identity mismatch/);
  } finally {
    rmSync(value.base, { recursive: true, force: true });
  }
});

test("capture refuses unknown presets, wrong source and cross-preset drift", async () => {
  const value = await fixture();
  try {
    refused(value, "unknown", /preset/i);
    const wrong = execute(value, "contracts", "0".repeat(40));
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stderr, /source HEAD|source|HEAD/i);
    put(value.root, "src/changed.ts", "source change\n");
    refused(value, "logos", /Unexpected generation changes/);
    rmSync(path.join(value.root, "src"), { recursive: true });
    put(value.root, CONTRACT_PATHS[0], "cross-preset drift\n");
    refused(value, "logos", /Unexpected generation changes/);
  } finally {
    rmSync(value.base, { recursive: true, force: true });
  }
});

test("capture refuses symlink ancestors, symlink files and executable outputs", async () => {
  const value = await fixture();
  try {
    const target = path.join(value.root, CONTRACT_PATHS[0]);
    const outside = path.join(value.base, "outside.json");
    writeFileSync(outside, "external sentinel\n");
    rmSync(target);
    symlinkSync(outside, target);
    refused(value, "contracts", /Symlink/);
    rmSync(target);
    put(value.root, CONTRACT_PATHS[0], "generated\n");
    chmodSync(target, 0o755);
    refused(value, "contracts", /executable/i);
    chmodSync(target, 0o644);
    const docs = path.join(value.root, "apps/ui/content/docs/api-reference");
    rmSync(docs, { recursive: true });
    const externalDocs = path.join(value.base, "external-docs");
    mkdirSync(externalDocs);
    writeFileSync(path.join(externalDocs, "intro.mdx"), "external sentinel\n");
    symlinkSync(externalDocs, docs, "dir");
    refused(value, "contracts", /Symlink/);
    assert.equal(readFileSync(outside, "utf8"), "external sentinel\n");
  } finally {
    rmSync(value.base, { recursive: true, force: true });
  }
});

for (const operation of ["modify", "delete"] as const) {
  test(`logo capture refuses ${operation} of a tracked sharing object`, async () => {
    const value = await fixture();
    try {
      const manifest = await writeDerivatives(path.join(value.root, LOGOS));
      git(value.root, "add", "--force", LOGOS);
      git(
        value.root,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "-qm",
        "generated baseline",
      );
      value.source = git(value.root, "rev-parse", "HEAD").toString().trim();
      const relative = manifest.entries[0].sharing_path;
      const file = path.join(value.root, LOGOS, relative);
      if (operation === "delete") rmSync(file);
      else writeFileSync(file, "changed immutable bytes");
      refused(value, "logos", /sharing|immutable/i);
    } finally {
      rmSync(value.base, { recursive: true, force: true });
    }
  });
}

const DOCS = "apps/ui/content/docs/api-reference/";
const COMMIT_JOBS = ["commit-request", "commit-regenerate", "commit-push"];
const SYNC_PATHS = CONTRACT_PATHS.slice(0, 5);
const CAPTURE_STEP = "Capture the contract artifact patch";
const APPLY_STEP = "Apply only the contract artifact paths";
const PUSH_STEP = "Commit and push one fast-forward commit";
const READ_PATHS = 'mapfile -t paths <<< "$CONTRACT_ARTIFACT_PATHS"';
const COMMIT =
  'git commit --quiet -m "chore(contracts): regenerate for $BRANCH" -- ' +
  '"${paths[@]}"';

function jobStep(job: string, name: string): Step {
  const selected = (workflow.jobs[job].steps as Step[]).filter(
    (step) => step.name === name,
  );
  assert.equal(selected.length, 1, `${job} has one step named ${name}`);
  return selected[0];
}

function bash(script: string, cwd: string, env: Record<string, string>) {
  // Actions' `shell: bash` is `bash --noprofile --norc -eo pipefail {0}`.
  const args = ["--noprofile", "--norc", "-eo", "pipefail", "-c", script];
  return spawnSync("bash", args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("commit-to-branch commits only the sync job's paths, built the sync job's way", () => {
  const listed = workflow.env.CONTRACT_ARTIFACT_PATHS.split("\n");
  assert.deepEqual(listed, SYNC_PATHS);
  const sync = workflow.jobs.sync;
  const opened = (sync.steps as Step[]).find((step) =>
    step.uses?.startsWith("peter-evans/create-pull-request@"),
  );
  assert.equal(
    opened?.with?.["add-paths"],
    "${{ env.CONTRACT_ARTIFACT_PATHS }}",
  );
  // The list lives once, so neither job can widen it alone.
  const raw = readFileSync(workflowFile, "utf8");
  for (const name of SYNC_PATHS) {
    const lines = raw.split("\n").filter((line) => line.trim() === name);
    assert.equal(lines.length, 1, `${name} is listed exactly once`);
  }
  const build = (steps: Step[]) =>
    steps
      .filter(
        (step) =>
          step.uses?.startsWith("actions/setup-node@") ||
          step.run === "npm ci" ||
          step.run === "npm run build",
      )
      .map((step) => ({ uses: step.uses, with: step.with, run: step.run }));
  const regenerate = workflow.jobs["commit-regenerate"];
  assert.deepEqual(build(regenerate.steps), build(sync.steps));
  assert.equal(build(regenerate.steps).length, 3);
  const checkout = (regenerate.steps as Step[]).find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  assert.equal(checkout?.with?.["fetch-depth"], 0);
  assert.equal(checkout?.with?.["persist-credentials"], false);
  assert.equal(checkout?.with?.ref, "${{ needs.commit-request.outputs.sha }}");
  const capture = jobStep("commit-regenerate", CAPTURE_STEP);
  assert.ok(capture.run?.includes(READ_PATHS));
  const push = jobStep("commit-push", PUSH_STEP);
  assert.ok(push.run?.includes(COMMIT));
  assert.ok(!/--force|\+HEAD:/.test(push.run ?? ""));
});

test("commit-to-branch is gated, least-privilege and keeps inputs out of scripts", () => {
  const raw = readFileSync(workflowFile, "utf8");
  assert.ok(!raw.includes("pull_request_target"));
  const request = workflow.jobs["commit-request"];
  assert.match(request.if, /workflow_dispatch/);
  assert.match(request.if, /inputs\.mode == 'commit-to-branch'/);
  assert.deepEqual(request.permissions, {
    contents: "read",
    "pull-requests": "read",
  });
  const regenerate = workflow.jobs["commit-regenerate"];
  assert.deepEqual(regenerate.needs, "commit-request");
  assert.deepEqual(regenerate.permissions, { contents: "read" });
  const push = workflow.jobs["commit-push"];
  assert.deepEqual(push.needs, ["commit-request", "commit-regenerate"]);
  assert.equal(push.if, "needs.commit-regenerate.outputs.changed == 'true'");
  assert.deepEqual(push.permissions, {
    contents: "read",
    "pull-requests": "read",
  });
  const secrets: string[] = [];
  for (const job of COMMIT_JOBS) {
    for (const step of workflow.jobs[job].steps as Step[]) {
      // Inputs and outputs reach a script only through env.
      assert.ok(!step.run?.includes("${{"), `${job}: ${step.name}`);
      if (step.uses?.startsWith("actions/checkout@")) {
        assert.equal(step.with?.["persist-credentials"], false);
      }
      for (const [key, value] of Object.entries(step.env ?? {})) {
        if (value.includes("secrets.")) secrets.push(`${job}/${key}`);
      }
      assert.ok(!JSON.stringify(step.with ?? {}).includes("secrets."));
    }
  }
  // The push token is in scope for exactly one step, which runs no npm.
  assert.deepEqual(secrets, ["commit-push/PUSH_TOKEN"]);
  const pushStep = jobStep("commit-push", PUSH_STEP);
  assert.equal(pushStep.env?.PUSH_TOKEN, "${{ secrets.RELEASE_PLEASE_TOKEN }}");
  for (const step of push.steps as Step[]) {
    assert.ok(!/\b(npm|npx|node)\b/.test(step.run ?? ""), step.name);
    assert.ok(!step.uses?.startsWith("actions/setup-node@"), step.name);
  }
  const check = jobStep(
    "commit-request",
    "Require a same-repository branch with an open PR into main",
  );
  for (const guard of [
    ".protected",
    "rules/branches/$BRANCH",
    "default_branch",
    ".head.repo.full_name == env.GITHUB_REPOSITORY",
    '.base.ref == "main"',
  ]) {
    assert.ok(check.run?.includes(guard), guard);
  }
});

test("commit-to-branch refuses every branch name outside the strict form", () => {
  const step = jobStep("commit-request", "Validate the branch name");
  assert.equal(step.env?.BRANCH, "${{ inputs.branch }}");
  const run = (branch: string, ref = "refs/heads/main") =>
    bash(step.run!, tmpdir(), { BRANCH: branch, GITHUB_REF: ref });
  for (const branch of [
    "a",
    "feat/route-docs",
    "ci/contract-sync-branch",
    "renovate/zod-4.x",
    "fix/Issue_123.v2",
  ]) {
    const result = run(branch);
    assert.equal(result.status, 0, `${branch}: ${result.stderr}`);
  }
  for (const branch of [
    "",
    "main",
    "master",
    "HEAD",
    "gh-pages",
    "release-please--branches--main",
    "../main",
    "a..b",
    "a//b",
    "/a",
    "a/",
    "-a",
    ".a",
    "a/.b",
    "a.",
    "a.lock",
    "a.lock/b",
    "a b",
    "a;id",
    "$(id)",
    "a\nmain",
    "a?b",
    "a%2Fb",
    "a@{0}",
    "x".repeat(201),
  ]) {
    const result = run(branch);
    assert.notEqual(result.status, 0, JSON.stringify(branch));
    assert.match(result.stderr, /Refused/, JSON.stringify(branch));
  }
  const elsewhere = run("feat/route-docs", "refs/heads/feat/route-docs");
  assert.notEqual(elsewhere.status, 0);
  assert.match(elsewhere.stderr, /dispatch commit-to-branch from main/);
});

test("commit-to-branch applies only regular-file edits to the listed paths", () => {
  const step = jobStep("commit-push", APPLY_STEP);
  const base = mkdtempSync(path.join(tmpdir(), "contract-commit-"));
  try {
    const root = path.join(base, "repository");
    const runner = path.join(base, "runner");
    mkdirSync(path.join(runner, "contract-commit"), { recursive: true });
    mkdirSync(root);
    for (const name of [...SYNC_PATHS, "src/other.ts"]) {
      put(root, name, `committed ${name}\n`);
    }
    git(root, "init", "-q");
    git(root, "config", "core.fileMode", "true");
    git(root, "add", "--", ...SYNC_PATHS, "src/other.ts");
    git(
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "fixture",
    );
    const head = git(root, "rev-parse", "HEAD").toString().trim();
    const patch = path.join(runner, "contract-commit", "contracts.patch");
    const output = path.join(runner, "output");
    const apply = (edit: () => void, source = head) => {
      edit();
      writeFileSync(patch, git(root, "diff", "--binary", "--no-renames"));
      git(root, "checkout", "-q", "--", ".");
      writeFileSync(output, "");
      const result = bash(step.run!, root, {
        CONTRACT_ARTIFACT_PATHS: SYNC_PATHS.join("\n"),
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: runner,
        SOURCE_SHA: source,
      });
      git(root, "reset", "-q", "--hard", head);
      return result;
    };
    const openapi = path.join(root, SYNC_PATHS[0]);
    const accepted = apply(() => writeFileSync(openapi, "regenerated\n"));
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(readFileSync(output, "utf8"), "changed=true\n");
    const other = path.join(root, "src/other.ts");
    const outside = apply(() => writeFileSync(other, "widened\n"));
    assert.notEqual(outside.status, 0);
    assert.match(outside.stderr, /outside CONTRACT_ARTIFACT_PATHS/);
    const mode = apply(() => chmodSync(openapi, 0o755));
    assert.notEqual(mode.status, 0);
    assert.match(mode.stderr, /file mode/);
    const moved = apply(
      () => writeFileSync(openapi, "regenerated\n"),
      "0".repeat(40),
    );
    assert.notEqual(moved.status, 0);
    assert.match(moved.stderr, /not the PR head/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("commit-to-branch also regenerates and admits the PR-only derived files", () => {
  const extra = workflow.env.PR_GENERATED_PATHS.split("\n");
  assert.deepEqual(extra, [
    "generated/graphql/schema.ts",
    "generated/graphql/types.ts",
    "generated/metagraphed-client.ts",
    "packages/client/dist/index.js",
    "packages/client/dist/index.cjs",
    "apps/ui/content/docs/api-reference/",
  ]);
  const names = (workflow.jobs["commit-regenerate"].steps as Step[]).map(
    (step) => step.name,
  );
  const built = names.indexOf("Build");
  assert.ok(built >= 0);
  assert.equal(names[built + 1], "Generate the client bundles");
  assert.equal(names[built + 2], "Generate the GraphQL types");
  assert.equal(names[built + 3], "Generate the API reference pages");
  assert.equal(names[built + 4], CAPTURE_STEP);

  const step = jobStep("commit-push", APPLY_STEP);
  const base = mkdtempSync(path.join(tmpdir(), "contract-commit-"));
  try {
    const root = path.join(base, "repository");
    const runner = path.join(base, "runner");
    mkdirSync(path.join(runner, "contract-commit"), { recursive: true });
    mkdirSync(root);
    const page = "apps/ui/content/docs/api-reference/chain/index.mdx";
    const sibling = "apps/ui/content/docs/api-reference-notes.mdx";
    const derived = extra.filter((name) => !name.endsWith("/"));
    const files = [...SYNC_PATHS, ...derived, page, sibling];
    for (const name of files) put(root, name, `committed ${name}\n`);
    git(root, "init", "-q");
    git(root, "add", "--", ...files);
    git(
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "fixture",
    );
    const head = git(root, "rev-parse", "HEAD").toString().trim();
    const patch = path.join(runner, "contract-commit", "contracts.patch");
    const output = path.join(runner, "output");
    const apply = (name: string) => {
      writeFileSync(path.join(root, name), "regenerated\n");
      writeFileSync(patch, git(root, "diff", "--binary", "--no-renames"));
      git(root, "checkout", "-q", "--", ".");
      writeFileSync(output, "");
      const result = bash(step.run!, root, {
        CONTRACT_ARTIFACT_PATHS: SYNC_PATHS.join("\n"),
        PR_GENERATED_PATHS: extra.join("\n"),
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: runner,
        SOURCE_SHA: head,
      });
      git(root, "reset", "-q", "--hard", head);
      return result;
    };
    for (const name of [...derived, page]) {
      const accepted = apply(name);
      assert.equal(accepted.status, 0, `${name}: ${accepted.stderr}`);
    }
    // A sibling sharing the directory's prefix is not beneath it.
    const outside = apply(sibling);
    assert.notEqual(outside.status, 0);
    assert.match(outside.stderr, /outside CONTRACT_ARTIFACT_PATHS/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

/** A repository with one committed API reference page and one source file. */
function docsRepository(base: string) {
  const root = path.join(base, "repository");
  const runner = path.join(base, "runner");
  mkdirSync(path.join(runner, "contract-commit"), { recursive: true });
  mkdirSync(root);
  const files = [...SYNC_PATHS, `${DOCS}chain/index.mdx`, "src/other.ts"];
  for (const name of files) put(root, name, `committed ${name}\n`);
  git(root, "init", "-q");
  git(root, "add", "--", ...files);
  const identity = ["user.name=Fixture", "user.email=fixture@example.invalid"];
  git(
    root,
    ...[
      ...identity,
      "commit.gpgsign=false",
      "core.hooksPath=/dev/null",
    ].flatMap((setting) => ["-c", setting]),
    "commit",
    "-qm",
    "fixture",
  );
  return {
    root,
    runner,
    head: git(root, "rev-parse", "HEAD").toString().trim(),
    patch: path.join(runner, "contract-commit", "contracts.patch"),
    output: path.join(runner, "output"),
  };
}

test("commit-to-branch commits the page of a new route, and adds nothing else", () => {
  const capture = jobStep("commit-regenerate", CAPTURE_STEP);
  const step = jobStep("commit-push", APPLY_STEP);
  const base = mkdtempSync(path.join(tmpdir(), "contract-commit-"));
  try {
    const { root, runner, head, patch, output } = docsRepository(base);
    const env = {
      CONTRACT_ARTIFACT_PATHS: SYNC_PATHS.join("\n"),
      PR_GENERATED_PATHS: DOCS,
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: runner,
      SOURCE_SHA: head,
    };
    const clean = () => {
      git(root, "reset", "-q", "--hard", head);
      git(root, "clean", "-fdq");
    };
    const page = `${DOCS}subnets/new-route.mdx`;
    const menu = `${DOCS}subnets/meta.json`;

    // The build leaves new pages untracked, and a new file elsewhere is not
    // the capture's to take.
    put(root, page, "a new page\n");
    put(root, menu, "{}\n");
    put(root, "src/new.ts", "not a page\n");
    rmSync(path.join(runner, "contract-commit"), { recursive: true });
    writeFileSync(output, "");
    const captured = bash(capture.run!, root, env);
    assert.equal(captured.status, 0, captured.stderr);
    assert.equal(readFileSync(output, "utf8"), "changed=true\n");
    clean();
    writeFileSync(output, "");
    const accepted = bash(step.run!, root, env);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.deepEqual(
      git(root, "diff", "--cached", "--name-status").toString().split("\n"),
      [`A\t${menu}`, `A\t${page}`, ""],
    );
    clean();

    const refusedAfter = (edit: () => void) => {
      edit();
      git(root, "add", "--all");
      writeFileSync(
        patch,
        git(root, "diff", "--cached", "--binary", "--no-renames"),
      );
      clean();
      writeFileSync(output, "");
      const result = bash(step.run!, root, env);
      clean();
      assert.notEqual(result.status, 0);
      return result.stderr;
    };
    assert.match(
      refusedAfter(() => put(root, `${DOCS}subnets/run.ts`, "code\n")),
      /adds a file outside the API reference/,
    );
    assert.match(
      refusedAfter(() => put(root, "src/new.ts", "code\n")),
      /outside CONTRACT_ARTIFACT_PATHS/,
    );
    assert.match(
      refusedAfter(() => {
        mkdirSync(path.join(root, `${DOCS}subnets`), { recursive: true });
        symlinkSync("../../secret", path.join(root, page));
      }),
      /file mode/,
    );
    assert.match(
      refusedAfter(() => rmSync(path.join(root, `${DOCS}chain/index.mdx`))),
      /removes a file/,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a generated page that is not committed fails the docs check and is named", () => {
  const validate = parse(
    readFileSync(
      new URL("../.github/workflows/validate.yml", import.meta.url),
      "utf8",
    ),
  );
  const [step, ...others] = (validate.jobs.ui.steps as Step[]).filter(
    ({ name }) => name === "Build API reference docs (drift check)",
  );
  assert.equal(others.length, 0);
  const base = mkdtempSync(path.join(tmpdir(), "docs-drift-"));
  try {
    const { root } = docsRepository(base);
    // The generator, writing what the case asks for.
    const bin = path.join(base, "bin");
    put(bin, "node", '#!/bin/sh\n[ -z "$PAGE" ] || echo page > "$PAGE"\n');
    chmodSync(path.join(bin, "node"), 0o755);
    const run = (page: string) =>
      bash(step!.run!, path.join(root, "apps/ui"), {
        PATH: `${bin}:${process.env.PATH}`,
        PAGE: page,
      });
    const reference = "content/docs/api-reference/chain";
    const current = run("");
    assert.equal(current.status, 0, current.stdout);
    const missing = run(`${reference}/new-route.mdx`);
    assert.notEqual(missing.status, 0);
    assert.match(
      missing.stdout,
      /chain\/new-route\.mdx\n::error::.*not committed/,
    );
    rmSync(path.join(root, "apps/ui", reference, "new-route.mdx"));
    const stale = run(`${reference}/index.mdx`);
    assert.notEqual(stale.status, 0);
    assert.match(stale.stdout, /is stale/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
