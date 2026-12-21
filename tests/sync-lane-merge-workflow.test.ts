import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "vitest";
import { parse } from "yaml";
import { repoRoot } from "../scripts/lib.ts";

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
}

interface Job {
  needs?: string;
  if?: string;
  uses?: string;
  with?: Record<string, string>;
  secrets?: Record<string, string>;
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  "timeout-minutes"?: number;
  steps?: Step[];
}

const MERGE_WORKFLOW = "./.github/workflows/merge-sync-pr.yml";
const LANES = [
  ["sync-client-version.yml", "bump"],
  ["sync-contract-artifacts.yml", "sync"],
  ["sync-mcp-version.yml", "bump"],
  ["sync-subnets.yml", "pull-request"],
  ["sync-weekly-digests.yml", "sync"],
] as const;

function readWorkflow(name: string) {
  return parse(
    readFileSync(path.join(repoRoot, ".github/workflows", name), "utf8"),
  );
}

describe("sync lanes share the checked merge contract (#14360)", () => {
  for (const [name, producerName] of LANES) {
    test(`${name} delegates only a created PR to the isolated merge workflow`, () => {
      const workflow = readWorkflow(name);
      const producer = workflow.jobs[producerName] as Job;
      const merge = workflow.jobs.merge as Job;

      assert.equal(
        producer.outputs?.["pr-number"],
        "${{ steps.pr.outputs.pull-request-number }}",
      );
      assert.equal(merge.needs, producerName);
      assert.equal(merge.if, `needs.${producerName}.outputs.pr-number != ''`);
      assert.equal(merge.uses, MERGE_WORKFLOW);
      assert.deepEqual(merge.with, {
        "pr-number": `\${{ needs.${producerName}.outputs.pr-number }}`,
      });
      assert.deepEqual(merge.secrets, {
        RELEASE_PLEASE_TOKEN: "${{ secrets.RELEASE_PLEASE_TOKEN }}",
      });
      assert.equal(merge.steps, undefined);

      const producerSource = JSON.stringify(producer);
      assert.ok(!producerSource.includes("RELEASE_PLEASE_TOKEN"));
      for (const command of [
        "gh pr close",
        "gh pr reopen",
        "gh pr checks",
        "gh pr merge",
      ]) {
        assert.ok(
          !producerSource.includes(command),
          `${name} still runs ${command}`,
        );
      }
    });
  }

  test(
    "the reusable workflow reopens with the PAT and waits for required checks",
    () => {
      const workflow = readWorkflow("merge-sync-pr.yml");
      const call = workflow.on.workflow_call;
      assert.equal(call.inputs["pr-number"].required, true);
      assert.equal(call.inputs["pr-number"].type, "string");
      assert.equal(call.secrets.RELEASE_PLEASE_TOKEN.required, true);
      assert.deepEqual(workflow.permissions, { contents: "read" });

      const job = workflow.jobs.merge as Job;
      assert.deepEqual(job.permissions, {
        contents: "write",
        "pull-requests": "write",
      });
      assert.ok(
        (job["timeout-minutes"] ?? 0) >= 90,
        "the merge job must have room for a complete repository CI run",
      );
      assert.equal(job.steps?.length, 2);

      const jobSource = JSON.stringify(job);
      assert.ok(!jobSource.includes("actions/checkout"));
      assert.ok(!/\b(?:npm|npx|node)\b/.test(jobSource));

      const [reopen, merge] = job.steps!;
      for (const step of [reopen, merge]) {
        assert.equal(step.env?.GH_TOKEN, "${{ secrets.RELEASE_PLEASE_TOKEN }}");
        assert.equal(step.env?.PR_NUMBER, "${{ inputs.pr-number }}");
      }
      assert.match(
        reopen.run ?? "",
        /gh pr close "\$PR_NUMBER"\n\s+gh pr reopen "\$PR_NUMBER"/,
      );
      assert.match(
        merge.run ?? "",
        /sleep 60\n\s+gh pr checks "\$PR_NUMBER" --watch --fail-fast\n\s+gh pr merge "\$PR_NUMBER" --squash/,
      );
    },
  );

  test(
    "the public validator's no-checkout exemption is scoped to the merge workflow",
    () => {
      const validator = readFileSync(
        path.join(repoRoot, "scripts/validate-workflows.ts"),
        "utf8",
      );
      assert.match(
        validator,
        /workflow === "merge-sync-pr\.yml" \|\|\s+\/uses:\\s\+actions\\\/checkout@\/\.test\(content\)/,
      );
    },
  );
});
