import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  BEGIN,
  END,
  curatedSubnetOverlays,
  focusTags,
  injectedReadme,
  links,
  renderCatalog,
} from "../scripts/lib/readme-catalog.ts";

describe("readme-catalog focusTags", () => {
  test("strips provenance prefix + exact tags, keeps real focus tags (sorted)", () => {
    const tags = focusTags({
      categories: [
        "inference",
        "official-source-repo", // PROVENANCE_PREFIX official-
        "baseline-curated", // PROVENANCE_PREFIX baseline-
        "identity-reviewed", // PROVENANCE_PREFIX identity-
        "pilot", // PROVENANCE_EXACT
        "root", // PROVENANCE_EXACT
        "system", // PROVENANCE_EXACT
        "native-only", // PROVENANCE_EXACT
        "macrocosmos", // PROVENANCE_EXACT
        "agents",
      ],
    });
    assert.deepEqual(tags, ["agents", "inference"]);
  });

  test("tolerates a missing categories array", () => {
    assert.deepEqual(focusTags({}), []);
  });
});

describe("readme-catalog links", () => {
  test("renders site/docs/repo in order when all three are present", () => {
    assert.equal(
      links({
        website_url: "https://s",
        docs_url: "https://d",
        source_repo: "https://r",
      }),
      "[site](https://s) · [docs](https://d) · [repo](https://r)",
    );
  });

  test("includes only the present links, preserving order", () => {
    assert.equal(links({ docs_url: "https://d" }), "[docs](https://d)");
    assert.equal(
      links({ website_url: "https://s", source_repo: "https://r" }),
      "[site](https://s) · [repo](https://r)",
    );
  });

  test("falls back to an em-dash when an overlay has none of the three", () => {
    assert.equal(links({}), "—");
  });
});

describe("readme-catalog renderCatalog", () => {
  test("ranks focus areas by count, breaking ties alphabetically", () => {
    const overlays = [
      { netuid: 1, categories: ["b-focus", "a-focus"] },
      { netuid: 2, categories: ["b-focus"] },
      { netuid: 3, categories: ["c-focus"] },
    ];
    const focusLine = renderCatalog(overlays)
      .split("\n")
      .find((line) => line.startsWith("**Focus areas:**"));
    // b-focus (2) leads; a-focus and c-focus tie at 1 -> alphabetical (a before c).
    assert.equal(
      focusLine,
      "**Focus areas:** `b-focus` 2 · `a-focus` 1 · `c-focus` 1",
    );
  });

  test("truncates the Focus areas line to 12 entries", () => {
    const overlays = Array.from({ length: 20 }, (_, index) => ({
      netuid: index + 1,
      categories: [`focus-${String(index).padStart(2, "0")}`],
    }));
    const focusLine = renderCatalog(overlays)
      .split("\n")
      .find((line) => line.startsWith("**Focus areas:**"));
    assert.equal((focusLine!.match(/`focus-\d+`/g) || []).length, 12);
  });

  test("excludes root (netuid 0) from the curated-subnets count and stats, but still lists it", () => {
    const overlays = [
      {
        netuid: 0,
        name: "root",
        website_url: "https://bittensor.com",
        categories: ["root", "system", "chain-rpc"],
      },
      { netuid: 1, name: "Apex", website_url: "https://apex.example" },
      { netuid: 2, name: "Targon" },
    ];
    const rendered = renderCatalog(overlays);
    const summaryLine = rendered
      .split("\n")
      .find((line) => line.startsWith("**"));
    assert.equal(
      summaryLine,
      "**2 subnets registered on chain**, each under its on-chain name; **2 with a curated profile** — 1 with a site, 0 with docs, 0 with a public repo. Live health, search and history at **[metagraph.sh](https://metagraph.sh)**; per-subnet JSON at `https://api.metagraph.sh/api/v1/subnets/{netuid}`. Root (SN0) is base-layer chain infrastructure, listed below but not counted as a subnet.",
    );
    assert.ok(rendered.includes("`SN0`"), "root is still listed in the body");
  });
});

describe("readme-catalog curatedSubnetOverlays (#8352)", () => {
  test("excludes root (netuid 0), keeps every other overlay", () => {
    const overlays = [
      { netuid: 0, name: "root" },
      { netuid: 1, name: "Apex" },
      { netuid: 2, name: "Targon" },
    ];
    assert.deepEqual(
      curatedSubnetOverlays(overlays).map((o) => o.netuid),
      [1, 2],
    );
  });

  test("is the single source renderCatalog's own count agrees with", () => {
    // Regression guard for the exact bug this was extracted to fix:
    // generate-catalog-docs.ts's frontmatter description used to compute
    // "curated subnets" via the raw, unfiltered overlay length and silently
    // disagreed with renderCatalog's own body text by one (root/SN0). Both
    // consumers must derive from this one function, not their own filter.
    const overlays = [
      { netuid: 0, name: "root" },
      { netuid: 1, name: "Apex" },
      { netuid: 2, name: "Targon" },
    ];
    const bodyCount = curatedSubnetOverlays(overlays).length;
    const summaryLine = renderCatalog(overlays)
      .split("\n")
      .find((line) => line.startsWith("**"))!;
    assert.ok(summaryLine.includes(`**${bodyCount} with a curated profile**`));
  });

  test("returns everything when there's no root overlay at all", () => {
    const overlays = [{ netuid: 1 }, { netuid: 2 }];
    assert.equal(curatedSubnetOverlays(overlays).length, 2);
  });
});

describe("readme-catalog injectedReadme", () => {
  const catalog = "CATALOG_BODY";

  test("splices the catalog between the markers without mutating outside content", () => {
    const readme = `intro text\n${BEGIN}\nOLD\n${END}\ntrailer text`;
    const out = injectedReadme(readme, catalog);
    assert.ok(out.startsWith("intro text\n"));
    assert.ok(out.endsWith("trailer text"));
    assert.ok(out.includes(`${BEGIN}\n\n${catalog}\n\n${END}`));
    assert.ok(!out.includes("OLD"));
  });

  test("throws when a marker is missing", () => {
    assert.throws(
      () => injectedReadme(`only ${BEGIN} here`, catalog),
      /missing/,
    );
    assert.throws(
      () => injectedReadme("no markers at all", catalog),
      /missing/,
    );
  });

  test("throws when the markers are out of order (END before BEGIN)", () => {
    assert.throws(
      () => injectedReadme(`${END} preamble ${BEGIN}`, catalog),
      /missing/,
    );
  });
});
