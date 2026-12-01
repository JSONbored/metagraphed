import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { repoRoot } from "./lib.ts";
import { pipedLogSteps } from "./workflow-pipe-status.ts";
import {
  OBSERVABILITY_TOKEN_ENV,
  buildStepScripts,
  instrumentedScripts,
  stepsMissingObservabilityToken,
  workflowSteps,
} from "./workflow-observability.ts";

const workflowRoot = path.join(repoRoot, ".github/workflows");
const workflows = (await fs.readdir(workflowRoot))
  .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
  .sort();
const errors: string[] = [];

// Deploy-only workflows that intentionally never check out repo content are exempt from the
// "missing checkout action" rule below. ui-preview-deploy.yml (workflow_run-triggered, holds
// CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID) downloads a PRE-BUILT artifact from the separate,
// checkout-less "UI Preview Build" job and deploys it -- checking out ANY code, even the trusted
// default branch, in a job that also holds Cloudflare secrets would be a step backward from the
// "never combine repo content with secrets in the same job" split this pair of workflows exists to
// enforce, not a step forward. A narrow, named exception here (not a heuristic that could silently
// exempt a future workflow that SHOULD have a checkout) is the correct fix, not a decorative
// checkout added purely to satisfy this check.
const NO_CHECKOUT_BY_DESIGN = new Set(["ui-preview-deploy.yml"]);

// Both halves of the observability rule are DERIVED (see
// scripts/workflow-observability.ts): which scripts are instrumented, and
// which scripts each workflow step reaches. Nothing here is hand-listed.
const scriptSources = await readScriptSources(path.join(repoRoot, "scripts"));
const instrumented = instrumentedScripts(scriptSources);
const packageJson = JSON.parse(
  await fs.readFile(path.join(repoRoot, "package.json"), "utf8"),
) as { scripts?: Record<string, string> };
const buildSteps = buildStepScripts(
  scriptSources.get("scripts/build.ts") ?? "",
);
const observabilityContext = {
  npmScripts: packageJson.scripts ?? {},
  buildStepScripts: buildSteps,
  instrumented,
};

// Guards against this rule passing VACUOUSLY, which is the same failure mode
// it exists to catch. If either derivation silently returns nothing -- the
// import specifier in observability.ts's consumers changes, or build.ts stops
// declaring steps as nodeStep(...) -- every workflow trivially satisfies the
// rule and the regression walks straight back in. Fail instead of pass.
check(
  instrumented.size > 0,
  "scripts/workflow-observability.ts",
  "found no scripts importing ./observability.ts -- the instrumentation scan is broken, so the workflow token rule below proves nothing",
);
check(
  [...buildSteps.production].some((script) => instrumented.has(script)),
  "scripts/workflow-observability.ts",
  "scripts/build.ts's productionSteps() no longer declares any instrumented script as a nodeStep() -- either the step list moved (so the publish build is no longer checked) or the instrumentation was dropped",
);

/** How many steps piped a report into `tee` -- see the rule in the loop. */
let pipedLogStepCount = 0;

for (const workflow of workflows) {
  const content = await fs.readFile(path.join(workflowRoot, workflow), "utf8");
  check(
    content.includes("permissions:"),
    workflow,
    "missing top-level permissions",
  );
  check(
    content.includes("concurrency:"),
    workflow,
    "missing concurrency guard",
  );
  check(
    !/\bcontinue-on-error:\s*true\b/.test(content),
    workflow,
    "must not mask failures with continue-on-error",
  );
  // The sibling of the rule above: the other way a workflow keeps running a
  // check while discarding its verdict. See scripts/workflow-pipe-status.ts
  // for what it cost (#10564) and why `shell: bash` is the fix.
  for (const step of pipedLogSteps(parseYaml(content))) {
    pipedLogStepCount += 1;
    check(
      step.preservesStatus,
      workflow,
      `step "${step.name}" pipes into \`tee\`, so the script's exit status is discarded -- declare \`shell: bash\` (Actions' opt-in to \`-eo pipefail\`) or \`set -o pipefail\` in the run block`,
    );
  }
  check(
    !/\$\{\{\s*github\.event\.(issue|comment|pull_request)\.(body|title)/.test(
      content,
    ),
    workflow,
    "untrusted GitHub event text is interpolated directly",
  );
  check(
    !/run:\s*\|[\s\S]*<<EOF/.test(content),
    workflow,
    "predictable heredoc delimiter in run block",
  );
  check(
    !/discord(?:app)?\.com\/api\/webhooks|DISCORD_SUBMISSION_WEBHOOK_URL/i.test(
      content,
    ),
    workflow,
    "Discord notifications must be sent by the private Cloudflare gate, not GitHub Actions",
  );
  // No failure alerts: a failed run's own GitHub notification is the signal.
  // Reach: a webhook URL held in a secret or variable, under any name that
  // says WEBHOOK; a literal Discord URL is the rule above's.
  check(
    !/\$\{\{\s*(?:secrets|vars)\.\w*WEBHOOK\w*\s*\}\}/i.test(content),
    workflow,
    "workflows must not post alerts to a webhook; a failed run's GitHub notification is the signal",
  );
  check(
    NO_CHECKOUT_BY_DESIGN.has(workflow) ||
      /uses:\s+actions\/checkout@/.test(content),
    workflow,
    "missing checkout action",
  );
  // A step that runs an instrumented script without the token gets
  // initObservability()'s early return: no client, no capture, no complaint.
  for (const { step, scripts } of stepsMissingObservabilityToken(
    content,
    observabilityContext,
  )) {
    check(
      false,
      workflow,
      `step "${step}" runs ${scripts.join(", ")} (instrumented via scripts/observability.ts) without ${OBSERVABILITY_TOKEN_ENV} in scope -- its error reporting would silently no-op`,
    );
  }
  for (const match of content.matchAll(/uses:\s+([^\s#]+)/g)) {
    const actionRef = match[1].replace(/^['"]|['"]$/g, "");
    if (actionRef.startsWith("./") || actionRef.startsWith("docker://")) {
      continue;
    }
    check(
      /@[a-f0-9]{40}$/i.test(actionRef),
      workflow,
      `action ref must be pinned to a full commit SHA: ${actionRef}`,
    );
  }
  if (workflow === "validate.yml") {
    // There is NO reduced "ugc" lane to forge — every PR runs the full
    // validation. The only PR-derived input is the deletion-filtered submitted-
    // file list, computed inline in this trusted workflow (a checkout-local
    // action could be PR-controlled) and consumed only to diff-scope the
    // reproducible-artifact verifier.
    check(
      !content.includes("uses: ./.github/actions/classify-validation-route"),
      workflow,
      "validate workflow must not route CI through PR-controlled local actions",
    );
    check(
      content.includes("git diff --name-only") &&
        content.includes("--diff-filter=d") &&
        content.includes("> submitted-artifact-files.txt") &&
        !content.includes("PY_ROUTE") &&
        !content.includes("mode=ugc"),
      workflow,
      "validate workflow must compute the submitted-artifact diff inline and run no reduced ugc lane",
    );
    check(
      content.includes("--changed-files submitted-artifact-files.txt"),
      workflow,
      "validate workflow must verify submitted artifacts from the deletion-filtered list",
    );
    check(
      content.includes(
        "git status --porcelain --untracked-files=all -- public/",
      ) &&
        content.includes("Committed derived artifacts under public/ are stale"),
      workflow,
      "validate workflow must detect rebuilt-but-untracked public artifacts after build",
    );
    // The Codecov split, checked STRUCTURALLY rather than by step name.
    //
    // This rule used to look each step up by an exact literal
    // ("Upload coverage to Codecov (fork PR tokenless)"), which made the step's
    // TITLE part of the contract: renaming it to say what it now covers failed
    // CI while changing nothing the rule cares about. A step's name is prose.
    // What the rule is actually about is which upload carries the token, and
    // that is readable from the steps themselves.
    const codecovSteps = workflowSteps(content).filter((step) =>
      step.block.includes("uses: codecov/codecov-action@"),
    );
    // Matched on `lcov*.info` / `vitest*.xml` rather than the exact former
    // paths: the uploads are matrix-driven since #10414
    // (`./${{ matrix.cov }}/lcov.info`), and a gate keyed to a literal path
    // goes silently blind the moment the path becomes an expression — it
    // stops finding ANY upload and reports the split as missing, which is the
    // opposite of what it checks. The rule is "a coverage upload exists on
    // both the token and tokenless paths", not "the path is spelled this way".
    // Codecov's verdict must be computed ONCE, over every leg (#10414).
    //
    // The workflow shards the suite, so the reports arrive from four runners.
    // They are merged by a single `coverage` job and uploaded once; Codecov is
    // never asked to merge concurrent uploads, which is what silently reported
    // 95.77% (-2.17%) when it fired on 2 of 4. Two things keep that true and
    // neither fails loudly on its own:
    //
    //   - `after_n_builds` must be 1, or Codecov waits for uploads that a
    //     consolidated workflow will never send (or, if raised, fires early
    //     again the moment the shard count changes).
    //   - the legs must publish ARTIFACTS, not upload directly. A leg that
    //     uploads reintroduces both the partial-merge race and N GPG-verified
    //     CLI downloads of a signature that races its own key propagation.
    const legCount = (content.match(/args: --pass=/g) ?? []).length;
    if (legCount > 0) {
      const codecovYml = readFileSync(
        path.join(repoRoot, "codecov.yml"),
        "utf8",
      );
      const afterN = Number(
        /after_n_builds:\s*(\d+)/.exec(codecovYml)?.[1] ?? NaN,
      );
      check(
        afterN === 1,
        workflow,
        `codecov.yml after_n_builds is ${afterN}, but the ${legCount} test legs publish artifacts merged by a single upload -- anything but 1 makes Codecov wait for uploads that never arrive, or compute its verdict on a partial merge`,
      );
      check(
        content.includes("actions/download-artifact") &&
          content.includes("pattern: coverage-*"),
        workflow,
        "sharded test legs must publish coverage as artifacts for one merged Codecov upload, not upload per leg",
      );
      // Every leg must be named in the merge job -- in the existence check AND
      // in both Codecov `files:` lists (token and tokenless). Changing the
      // shard count and missing one of those four places is not hypothetical:
      // it happened twice while writing this, and the failure is silent. A
      // leg left out of `files:` is simply not counted, which reads as a
      // coverage drop; a leg left out of the existence check removes the only
      // thing that would have said so.
      const legIds = [
        ...content.matchAll(/\n\s+id: (\S+)\n\s+args: --pass=/g),
      ].map((m) => m[1]);
      const missing = legIds.filter(
        (id) =>
          !content.includes(`lcov-${id}.info`) ||
          !content.includes(`vitest-${id}.xml`) ||
          !new RegExp(`for f in [^;]*lcov-${id}\\b`).test(content),
      );
      check(
        legIds.length > 0 && missing.length === 0,
        workflow,
        `test matrix leg(s) missing from the coverage merge job: ${missing.join(", ") || "(no legs parsed)"} -- every leg must appear in both Codecov files: lists and the per-leg existence check`,
      );
    }

    const coverageUploads = codecovSteps.filter(
      (step) => step.block.includes("lcov") && step.block.includes(".info"),
    );
    const tokenless = codecovSteps.filter(
      (step) => !step.block.includes("secrets.CODECOV_TOKEN"),
    );
    const tokenlessCoverage = tokenless.filter(
      (step) => step.block.includes("lcov") && step.block.includes(".info"),
    );
    const tokenlessResults = tokenless.filter(
      (step) => step.block.includes("vitest") && step.block.includes(".xml"),
    );
    check(
      content.includes(
        "github.event.pull_request.head.repo.full_name == github.repository",
      ) &&
        content.includes(
          "github.event.pull_request.head.repo.full_name != github.repository",
        ) &&
        // One of each: a trusted upload that carries the token, and an
        // untrusted one that must not.
        coverageUploads.some((step) =>
          step.block.includes("token: ${{ secrets.CODECOV_TOKEN }}"),
        ) &&
        tokenlessCoverage.length > 0 &&
        // A tokenless upload that swallows its own failure reports nothing and
        // hides that it reported nothing.
        tokenlessCoverage.every((step) =>
          step.block.includes("fail_ci_if_error: true"),
        ) &&
        // Codecov rejects an unprefixed branch from an untrusted upload, so
        // both tokenless steps must send owner:branch.
        tokenlessResults.length > 0 &&
        [...tokenlessCoverage, ...tokenlessResults].every((step) =>
          usesForkBranchPrefix(step.block),
        ),
      workflow,
      "validate workflow must split Codecov coverage uploads into trusted-token and tokenless paths",
    );
  }
  if (
    ["validate.yml", "sync-subnets.yml", "publish-cloudflare.yml"].includes(
      workflow,
    )
  ) {
    const usesRefreshPipeline = content.includes("npm run pipeline:refresh");
    check(
      usesRefreshPipeline || content.includes("npm run validate:docs"),
      workflow,
      "workflow must validate public documentation contracts",
    );
    check(
      usesRefreshPipeline ||
        content.includes("npm run validate:private-boundary"),
      workflow,
      "workflow must validate private reviewer and notification boundaries",
    );
  }
  if (workflow === "publish-cloudflare.yml") {
    check(
      !content.includes("npm run pipeline:refresh"),
      workflow,
      "publish workflow must not refresh live registry data during deployment",
    );
    check(
      !/^\s+cache:\s*npm\s*$/m.test(content),
      workflow,
      "publish workflow must not restore shared npm caches on the Cloudflare release path",
    );
    const refreshJob = workflowJobBlock(content, "refresh");
    const publishJob = workflowJobBlock(content, "publish");
    const publicationRequest = stepBlock(
      refreshJob,
      "Validate registry publication request",
    );
    const requestIndex = refreshJob.indexOf(publicationRequest);
    const checkoutIndex = refreshJob.indexOf("uses: actions/checkout@");
    check(
      publicationRequest.includes("id: publication-request") &&
        publicationRequest.includes("shell: bash") &&
        publicationRequest.includes('case "$PUBLISH_MODE" in') &&
        publicationRequest.includes("publish|dry-run)") &&
        publicationRequest.includes(
          'if [ "$PUBLISH_MODE" = "publish" ] && [ "$GITHUB_REF" != "refs/heads/main" ]; then',
        ) &&
        publicationRequest.includes("exit 1") &&
        requestIndex >= 0 &&
        checkoutIndex >= 0 &&
        requestIndex < checkoutIndex,
      workflow,
      "publish workflow must refuse production publication outside main before checkout",
    );
    check(
      !publishJob.includes('METAGRAPH_WRITE_PROBE_RESULTS: "1"'),
      workflow,
      "publish job must not write live probe results during deployment",
    );
    check(
      refreshJob.includes('METAGRAPH_PRODUCTION_BUILD: "1"') &&
        refreshJob.includes("npm run build"),
      workflow,
      "publish workflow refresh job must prepare R2 artifacts with the production probe-health build path",
    );
    check(
      !refreshJob.includes("npm run r2:manifest"),
      workflow,
      "publish workflow refresh job must not regenerate the R2 manifest outside the production build timestamp context",
    );
    check(
      /\brefresh:\n[\s\S]*\bpublish:\n[\s\S]*needs:\s+refresh/.test(content),
      workflow,
      "publish workflow must isolate refresh tooling from Cloudflare publishing secrets",
    );
    check(
      !/python3\s+-m\s+pip\s+install[\s\S]*\buv==/.test(content),
      workflow,
      "publish workflow must not install uv from PyPI in a secret-bearing path",
    );
    check(
      content.includes("astral-sh/setup-uv@") &&
        content.includes("cloudflare-publish-artifacts"),
      workflow,
      "publish workflow must pass refreshed artifacts from the isolated refresh job",
    );
    check(
      content.includes("publish_mode:") &&
        content.includes("Use workflow_dispatch publish_mode=dry-run"),
      workflow,
      "publish workflow must expose an explicit validation-only dry-run mode",
    );
    check(
      content.includes(
        "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required for main publish runs",
      ),
      workflow,
      "publish workflow must fail closed when Cloudflare publishing secrets are missing",
    );
    check(
      refreshJob.includes('METAGRAPH_PRODUCTION_BUILD: "1"'),
      workflow,
      "publish workflow refresh job must explicitly use the production build path",
    );
    check(
      content.includes("steps.cloudflare-secrets.outputs.dry_run != 'true'"),
      workflow,
      "publish workflow must skip deploy/upload steps only in explicit dry-run mode",
    );
    const finalPublishGuard = stepBlock(
      content,
      "Re-restore reviewed artifacts and run final publish guards",
    );
    check(
      finalPublishGuard.includes("npm run assert:probe-health") &&
        finalPublishGuard.includes("npm run scan:public-safety") &&
        finalPublishGuard.includes("npm run validate:private-boundary"),
      workflow,
      "publish workflow must run final probe-health and safety guards after restoring reviewed artifacts",
    );
    const finalGuardIndex = content.indexOf(
      "- name: Re-restore reviewed artifacts and run final publish guards",
    );
    const cloudflareSecretsIndex = content.indexOf(
      "- name: Check Cloudflare publishing secrets",
    );
    check(
      finalGuardIndex !== -1 &&
        cloudflareSecretsIndex !== -1 &&
        finalGuardIndex < cloudflareSecretsIndex,
      workflow,
      "publish workflow must run final publish guards before Cloudflare upload decisions",
    );
  }
}

// The same vacuous-pass guard the observability rule carries. `pipedLogSteps`
// reads a PARSED workflow, so a YAML shape change (a step list that stops being
// a sequence, a `run:` that becomes a mapping) would silently yield nothing and
// every workflow would satisfy the pipe rule by finding no pipes at all. The
// sweeps are the population it exists for, so if they ever stop being visible
// the rule has to fail rather than pass.
check(
  pipedLogStepCount > 0,
  "scripts/validate-workflows.ts",
  "found no run steps piping into `tee` -- the scan is broken, so the exit-status rule above proves nothing",
);

if (errors.length > 0) {
  console.error(`Workflow validation failed with ${errors.length} issue(s):`);
  for (const error of errors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

console.log(
  `Validated ${workflows.length} workflow file(s); ${pipedLogStepCount} step(s) pipe a report into \`tee\` and preserve its exit status.`,
);

function check(condition: unknown, workflow: string, message: string): void {
  if (!condition) {
    errors.push(`${workflow}: ${message}`);
  }
}

/** Every .ts/.mjs/.js file under scripts/, keyed by repo-relative path. */
async function readScriptSources(dir: string): Promise<Map<string, string>> {
  const sources = new Map<string, string>();
  for (const entry of await fs.readdir(dir, {
    withFileTypes: true,
    recursive: true,
  })) {
    if (!/\.(?:ts|mjs|js)$/.test(entry.name)) continue;
    const full = path.join(entry.parentPath, entry.name);
    sources.set(
      path.relative(repoRoot, full).split(path.sep).join("/"),
      await fs.readFile(full, "utf8"),
    );
  }
  return sources;
}

function workflowJobBlock(content: string, jobName: string): string {
  const match = content.match(
    new RegExp(
      String.raw`^  ${escapeRegExp(jobName)}:\n[\s\S]*?(?=^  [A-Za-z0-9_-]+:\n|(?![\s\S]))`,
      "m",
    ),
  );
  return match?.[0] || "";
}

/** Whether an upload sends Codecov the owner-prefixed branch it requires from
 * an untrusted (tokenless) uploader. */
function usesForkBranchPrefix(block: string): boolean {
  return /override_branch:\s*\$\{\{\s*github\.event\.pull_request\.head\.repo\.owner\.login\s*\}\}:\$\{\{\s*github\.event\.pull_request\.head\.ref\s*\}\}/.test(
    block,
  );
}

function stepBlock(content: string, stepName: string): string {
  const match = content.match(
    new RegExp(
      String.raw`^      - name: ${escapeRegExp(stepName)}\n[\s\S]*?(?=^      - name: |(?![\s\S]))`,
      "m",
    ),
  );
  return match?.[0] || "";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
