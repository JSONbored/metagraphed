import assert from "node:assert/strict";
import { describe, test } from "vitest";

import { generateBaselineOverlaySet } from "../scripts/generated-overlays.ts";
import {
  decisionDescribesRegistration,
  findUnmaterializedMaintainerReviews,
  loadSupersededSubnetOverlays,
  overlayDescribesRegistration,
  partitionOverlaysByRegistration,
  reviewPredatesTenure,
  tenureStart,
} from "../scripts/lib.ts";
import {
  catalogRows,
  catalogText,
  renderCatalog,
} from "../scripts/lib/readme-catalog.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

// SN7 as the chain has it: re-registered at 9,568,319 by a new team, while the
// curated manifest still describes the team registered at 2,627,691.
const nativeSnapshot = {
  captured_at: "2026-12-09T12:05:10Z",
  subnets: [
    {
      netuid: 7,
      name: "Tensorader",
      raw_name: "Tensorader",
      status: "active",
      registered_at_block: 9_568_319,
    },
    {
      netuid: 12,
      name: "Horde",
      raw_name: "Horde",
      status: "active",
      registered_at_block: 2_256_433,
    },
    {
      netuid: 136,
      name: "glagolitic_vede",
      raw_name: "glagolitic_vede",
      status: "active",
      registered_at_block: 9_685_809,
    },
  ],
};
const previousTeam = {
  schema_version: 1,
  netuid: 7,
  registered_at_block: 2_627_691,
  name: "Allways",
  slug: "allways",
  status: "active",
  categories: ["defi"],
  website_url: "https://all-ways.io/",
  source_repo: "https://github.com/entrius/allways",
  curation: { level: "maintainer-reviewed" },
  surfaces: [],
};
const sameTeam = {
  schema_version: 1,
  netuid: 12,
  registered_at_block: 2_256_433,
  name: "Compute Horde",
  slug: "compute-horde",
  status: "active",
  categories: ["compute"],
  website_url: "https://computehorde.io",
  surfaces: [],
};

describe("a manifest describes one registration of its netuid", () => {
  test("applies only at the chain's registration block", () => {
    const [sn7, sn12] = nativeSnapshot.subnets;
    assert.equal(overlayDescribesRegistration(previousTeam, sn7), false);
    assert.equal(overlayDescribesRegistration(sameTeam, sn12), true);
  });

  test("a manifest naming no block applies to no registration", () => {
    const { registered_at_block: _, ...unbound } = sameTeam;
    assert.equal(
      overlayDescribesRegistration(unbound, nativeSnapshot.subnets[1]),
      false,
    );
  });

  test("a chain row without a block cannot tell registrations apart", () => {
    assert.equal(
      overlayDescribesRegistration(previousTeam, { netuid: 7 }),
      true,
    );
    assert.equal(overlayDescribesRegistration(previousTeam, undefined), true);
  });

  test("partitions the previous team's manifest out", () => {
    const { current, superseded } = partitionOverlaysByRegistration(
      [previousTeam, sameTeam],
      nativeSnapshot,
    );
    assert.deepEqual(
      current.map((o) => o.slug),
      ["compute-horde"],
    );
    assert.deepEqual(
      superseded.map((o) => o.slug),
      ["allways"],
    );
  });
});

describe("a snapshot that lists no subnets", () => {
  test("cannot set any manifest aside", () => {
    const { current, superseded } = partitionOverlaysByRegistration(
      [previousTeam, sameTeam],
      {},
    );
    assert.deepEqual(
      current.map((o) => o.slug),
      ["allways", "compute-horde"],
    );
    assert.deepEqual(superseded, []);
  });
});

describe("a maintainer decision backs one registration", () => {
  const decision = {
    netuid: 7,
    registered_at_block: 2_627_691,
    decision: "maintainer-reviewed",
  };

  test("never the next team on the netuid", () => {
    assert.equal(decisionDescribesRegistration(decision, previousTeam), true);
    assert.equal(
      decisionDescribesRegistration(decision, {
        ...previousTeam,
        registered_at_block: 9_568_319,
      }),
      false,
    );
    assert.equal(
      decisionDescribesRegistration(
        { netuid: 7, decision: "maintainer-reviewed" },
        previousTeam,
      ),
      false,
    );
  });

  test("never a missing manifest or another netuid's", () => {
    assert.equal(decisionDescribesRegistration(decision, undefined), false);
    assert.equal(
      decisionDescribesRegistration(decision, { ...previousTeam, netuid: 8 }),
      false,
    );
  });

  test("a manifest naming no block is matched by its netuid alone", () => {
    const { registered_at_block: _, ...unbound } = previousTeam;
    assert.equal(decisionDescribesRegistration(decision, unbound), true);
  });

  test("is not reported unmaterialized against the next registration", () => {
    const next = {
      netuid: 7,
      slug: "sn-7",
      registered_at_block: 9_568_319,
      curation: { level: "candidate-discovered" },
    };
    assert.deepEqual(
      findUnmaterializedMaintainerReviews([decision], new Map([[7, next]])),
      [],
    );
  });
});

describe("the overlay set after a re-registration", () => {
  test("serves the netuid from the chain and keeps the old manifest aside", async () => {
    const overlaySet = (await generateBaselineOverlaySet({
      candidates: [],
      existingGeneratedOverlays: [],
      maintainerReviewedDecisions: [
        {
          netuid: 7,
          registered_at_block: 2_627_691,
          slug: "allways",
          decision: "maintainer-reviewed",
          reviewed_at: "2026-06-06T00:00:00.000Z",
          source_urls: ["https://all-ways.io/"],
        },
      ],
      manualOverlays: [previousTeam, sameTeam],
      nativeSnapshot,
      providers: [],
      verification: { schema_version: 1, results: [] },
    })) as Row;

    assert.deepEqual(
      overlaySet.manualOverlays.map((o: Row) => o.slug),
      ["compute-horde"],
    );
    assert.deepEqual(
      overlaySet.supersededOverlays.map((o: Row) => o.slug),
      ["allways"],
    );
    const sn7 = overlaySet.generatedOverlays.find((o: Row) => o.netuid === 7);
    assert.ok(sn7, "SN7 gets the chain-derived overlay");
    assert.equal(sn7.slug, "sn-7");
    assert.equal(sn7.name, "Tensorader");
    assert.equal(sn7.registered_at_block, 9_568_319);
    assert.equal(sn7.website_url ?? null, null);
    assert.equal(sn7.source_repo ?? null, null);
    assert.notEqual(sn7.curation.level, "maintainer-reviewed");
  });
});

describe("the committed registry's superseded manifests", () => {
  test("are each a registration the chain no longer has, or a closed tenure", async () => {
    const { readFile } = await import("node:fs/promises");
    const native = JSON.parse(
      await readFile("registry/native/finney-subnets.json", "utf8"),
    ) as Row;
    const blockByNetuid = new Map(
      (native.subnets as Row[]).map((s) => [s.netuid, s.registered_at_block]),
    );
    const superseded = await loadSupersededSubnetOverlays();
    // SN7's previous team, re-registered at 9,568,319, keeps the loop honest.
    assert.ok(
      superseded.some((o) => o.netuid === 7),
      superseded.map((o) => o.slug).join(" "),
    );
    // SN39's Basilica tenure closed at 9,544,103 within its registration.
    assert.ok(
      superseded.some(
        (o) => o.netuid === 39 && Number.isInteger(o.held_until_block),
      ),
      superseded.map((o) => o.slug).join(" "),
    );
    for (const overlay of superseded) {
      if (Number.isInteger(overlay.held_until_block)) continue;
      assert.notEqual(
        overlay.registered_at_block,
        blockByNetuid.get(overlay.netuid),
        String(overlay.slug),
      );
    }
  });
});

describe("the README catalog lists the chain's subnets", () => {
  const rows = catalogRows(nativeSnapshot, [previousTeam, sameTeam]);

  test("every registered netuid under its on-chain name", () => {
    assert.deepEqual(
      rows.map((row) => [row.netuid, row.name, row.curated]),
      [
        [7, "Tensorader", false],
        [12, "Horde", true],
        [136, "glagolitic_vede", false],
      ],
    );
  });

  test("never with the previous team's links", () => {
    const rendered = renderCatalog(rows);
    assert.ok(!rendered.includes("all-ways.io"), rendered);
    assert.ok(!rendered.includes("entrius/allways"), rendered);
    assert.ok(rendered.includes("https://computehorde.io"));
    assert.ok(
      rendered.startsWith(
        "**3 subnets registered on chain**, each under its on-chain name; **1 with a curated profile**",
      ),
      rendered,
    );
  });
});

describe("an on-chain name is inert in the catalog", () => {
  // The subnet's owner sets its on-chain name, and the catalog writes it into
  // README.md and an MDX page.
  const hostile =
    "<img src=x onerror=alert(1)>{process.exit(1)}](https://evil.example)\n# x";

  test("no tag, expression, link or heading survives", () => {
    const rows = catalogRows(
      {
        subnets: [
          { netuid: 9, name: hostile, raw_name: hostile, status: "active" },
        ],
      },
      [],
    );
    const rendered = renderCatalog(rows);
    const item = rendered.split("\n").find((line) => line.startsWith("- "))!;
    assert.ok(
      item.startsWith("- **[&lt;img src=x onerror=alert\\(1\\)&gt;"),
      item,
    );
    for (const raw of ["<img", "{process", "](https://evil", "\n# x"]) {
      assert.ok(!rendered.includes(raw), `${raw} in ${item}`);
    }
    // The only link on the line is the catalog's own.
    assert.equal(item.match(/\]\(/g)?.length, 1, item);
  });

  test("control characters and line separators become one space", () => {
    assert.equal(
      catalogText("a\u0000b\u001f\u007fc\u0085 d \r\n\te"),
      "a b c d e",
    );
  });

  test("ordinary names stay readable", () => {
    assert.equal(catalogText("glagolitic_vede"), "glagolitic\\_vede");
    assert.equal(catalogText("Compute Horde"), "Compute Horde");
    assert.equal(catalogText("AT&T"), "AT&amp;T");
  });
});

describe("a subnet that changed hands within one registration", () => {
  // SN72's owner key moved and SN39 relaunched as a new project under the
  // same key, both without a re-registration: the chain's registration block
  // did not move, so the previous team's tenure is closed by a curator.
  const chain = { netuid: 72, registered_at_block: 5_064_327 };
  const previous = {
    netuid: 72,
    slug: "natix",
    registered_at_block: 5_064_327,
    held_until_block: 9_000_000,
  };
  const successor = {
    netuid: 72,
    slug: "coldev",
    registered_at_block: 5_064_327,
    held_from_block: 9_000_000,
  };

  test("a closed tenure never applies; its successor does", () => {
    assert.equal(overlayDescribesRegistration(previous, chain), false);
    assert.equal(overlayDescribesRegistration(previous, undefined), false);
    assert.equal(overlayDescribesRegistration(successor, chain), true);
    const { current, superseded } = partitionOverlaysByRegistration(
      [previous, successor],
      { subnets: [chain] },
    );
    assert.deepEqual(
      [current.map((o) => o.slug), superseded.map((o) => o.slug)],
      [["coldev"], ["natix"]],
    );
  });

  test("a decision backs only the tenure it reviewed", () => {
    const reviewedPrevious = {
      netuid: 72,
      registered_at_block: 5_064_327,
      decision: "maintainer-reviewed",
    };
    assert.equal(
      decisionDescribesRegistration(reviewedPrevious, previous),
      true,
    );
    assert.equal(
      decisionDescribesRegistration(reviewedPrevious, successor),
      false,
    );
    assert.equal(
      decisionDescribesRegistration(
        { ...reviewedPrevious, held_from_block: 9_000_000 },
        successor,
      ),
      true,
    );
  });

  test("a tenure starts at its own block, else its registration's", () => {
    assert.equal(tenureStart(successor), 9_000_000);
    assert.equal(tenureStart(previous), 5_064_327);
    assert.equal(tenureStart({ netuid: 72 }), undefined);
    assert.equal(tenureStart({ netuid: 72, held_from_block: "9" }), undefined);
  });

  test("a generated successor keeps the tenure boundary and fresh review state", async () => {
    const url = "https://example.com/subnet";
    const earlier = {
      ...previous,
      slug: "earlier",
      held_until_block: 8_000_000,
    };
    const mostRecent = { ...previous, held_from_block: 8_000_000 };
    const { generatedOverlays, supersededOverlays } =
      await generateBaselineOverlaySet({
        nativeSnapshot: { subnets: [{ ...chain, name: "coldev" }] },
        manualOverlays: [mostRecent, earlier],
        existingGeneratedOverlays: [],
        maintainerReviewedDecisions: [
          { ...chain, decision: "maintainer-reviewed", source_urls: [url] },
        ],
        candidates: [
          {
            id: "sn-72-website",
            netuid: 72,
            kind: "website",
            name: "Subnet website",
            url,
            source_urls: [url],
          },
        ],
        providers: [],
        verification: {
          results: [{ candidate_id: "sn-72-website", classification: "live" }],
        },
      });

    assert.deepEqual(supersededOverlays, [mostRecent, earlier]);
    const [generated] = generatedOverlays;
    assert.ok(generated);
    assert.equal(generated.held_from_block, mostRecent.held_until_block);
    assert.equal((generated.curation as Row).level, "machine-verified");
  });
});

describe("a manifest reviewed before its own tenure began", () => {
  // Head 9,691,187 captured 2026-12-10T10:27:45Z; block 9,321,589 is then
  // 369,598 blocks (about 51 days) earlier, 2026-10-20.
  const snapshot = {
    captured_at: "2026-12-10T10:27:45Z",
    chain_state: { block: 9_691_187 },
  };
  const reviewed = (at: string, extra: Row = {}) => ({
    netuid: 103,
    registered_at_block: 9_321_589,
    curation: { reviewed_at: at },
    ...extra,
  });

  test("describes an earlier team, and says when its tenure began", () => {
    assert.equal(
      reviewPredatesTenure(reviewed("2026-07-16T00:00:00Z"), snapshot)?.slice(
        0,
        10,
      ),
      "2026-10-20",
    );
  });

  test("a review after the start, or within a day before it, passes", () => {
    assert.equal(
      reviewPredatesTenure(reviewed("2026-11-01T00:00:00Z"), snapshot),
      null,
    );
    assert.equal(
      reviewPredatesTenure(reviewed("2026-10-19T12:00:00Z"), snapshot),
      null,
    );
  });

  test("a tenure is measured from its own start", () => {
    // Reviewed after the registration but before the successor's tenure.
    assert.notEqual(
      reviewPredatesTenure(
        reviewed("2026-11-01T00:00:00Z", { held_from_block: 9_600_000 }),
        snapshot,
      ),
      null,
    );
  });

  test("nothing to compare is no finding", () => {
    assert.equal(reviewPredatesTenure(reviewed(""), snapshot), null);
    assert.equal(
      reviewPredatesTenure(reviewed("2026-07-16T00:00:00Z"), undefined),
      null,
    );
    assert.equal(
      reviewPredatesTenure(
        { netuid: 1, curation: { reviewed_at: "2026-07-16T00:00:00Z" } },
        snapshot,
      ),
      null,
    );
    assert.equal(
      reviewPredatesTenure(reviewed("2026-07-16T00:00:00Z"), {
        captured_at: "2026-12-10T10:27:45Z",
        chain_state: {},
      }),
      null,
    );
  });
});
