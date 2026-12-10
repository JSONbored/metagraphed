import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "vitest";
import { repoRoot } from "../scripts/lib.ts";
import { CATALOG_DOCS_COMMITTED_PATH } from "../scripts/lib/readme-catalog.ts";

// The refresh registers subnets by writing curated overlays, and the catalog
// (README.md's section and the docs catalog page) is rendered from those
// overlays. Before this, the refresh validated the catalog without ever
// regenerating it, so the first refresh that added a subnet failed its own
// validate:ui-docs-drift and no refresh could land.

const PIPELINE = readFileSync(
  path.join(repoRoot, "scripts/pipeline.ts"),
  "utf8",
);
const WORKFLOW = readFileSync(
  path.join(repoRoot, ".github/workflows/sync-subnets.yml"),
  "utf8",
);

function refreshSteps(): string[] {
  const start = PIPELINE.indexOf("function refreshCommands(");
  assert.ok(start >= 0, "refreshCommands not found in scripts/pipeline.ts");
  const end = PIPELINE.indexOf("\nfunction ", start + 1);
  const body = PIPELINE.slice(start, end < 0 ? undefined : end);
  return [...body.matchAll(/step\("([^"]+)"/g)].map((match) => match[1]!);
}

// The steps that write registry/subnets overlays the catalog renders from.
const OVERLAY_WRITERS = ["sync:subnets", "curate:baseline", "review:promote"];
const CATALOG_CHECKS = ["validate:readme-catalog", "validate:ui-docs-drift"];

describe("the registry refresh regenerates the catalog it validates", () => {
  test("readme:catalog runs after every overlay write and before every catalog check", () => {
    const steps = refreshSteps();
    const at = steps.indexOf("readme:catalog");
    assert.ok(
      at >= 0,
      `the refresh never runs readme:catalog: ${steps.join(", ")}`,
    );
    for (const writer of OVERLAY_WRITERS) {
      const writes = steps.lastIndexOf(writer);
      assert.ok(writes >= 0, `${writer} is no longer a refresh step`);
      assert.ok(writes < at, `${writer} writes overlays after readme:catalog`);
    }
    for (const check of CATALOG_CHECKS) {
      const checks = steps.indexOf(check);
      assert.ok(checks >= 0, `${check} is no longer a refresh step`);
      assert.ok(at < checks, `${check} runs before readme:catalog`);
    }
  });

  test("the sync workflow carries both catalog destinations in its patch", () => {
    const destinations = [
      "README.md",
      path.relative(repoRoot, CATALOG_DOCS_COMMITTED_PATH),
    ];
    const allowed = WORKFLOW.match(/allowed_paths=\(\n([\s\S]*?)\n\s*\)/);
    assert.ok(allowed, "allowed_paths not found in sync-subnets.yml");
    const paths = allowed[1]!.split("\n").map((line) => line.trim());
    const cases = [...WORKFLOW.matchAll(/^\s*([^\s()]+\|[^\s]+)\)\s*;;$/gm)];
    assert.equal(
      cases.length,
      2,
      "expected the untracked and the changed-file case patterns",
    );
    for (const destination of destinations) {
      assert.ok(
        paths.includes(destination),
        `${destination} is not in allowed_paths`,
      );
      for (const pattern of cases) {
        assert.ok(
          pattern[1]!.split("|").includes(destination),
          `${destination} is refused by a case pattern`,
        );
      }
    }
  });
});
