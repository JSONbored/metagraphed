import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test, vi } from "vitest";
import { GraphQLObjectType } from "graphql";
import { emitTypes, pascalCase } from "../schemas-src/graphql/emit.ts";
import { PROJECTED_TYPES } from "../schemas-src/graphql/published-names.ts";
import {
  DECLARED,
  checkComponentParity,
  extractSdl,
  type OpenApiDocument,
} from "../scripts/validate-graphql-component-parity.ts";

const openapi = JSON.parse(
  readFileSync("public/metagraph/openapi.json", "utf8"),
) as OpenApiDocument;

// Every test here runs at least one FULL-SURFACE parity check (~13s under
// coverage instrumentation on a loaded runner), and the two that run two
// crossed vitest's default 30s ceiling twice on 2026-08-13 -- a structural
// flake, not nondeterminism. The budget is measured headroom for irreducible
// work: nothing in this file waits on anything that could hang.
vi.setConfig({ testTimeout: 120_000 });

const sdl = extractSdl(readFileSync("generated/graphql/schema.ts", "utf8"))!;

describe("Zod -> GraphQL type emitter (#10214)", () => {
  test("emits an object type for every registry component that has fields", () => {
    const { types } = emitTypes();
    assert.ok(
      types.size > 250,
      `expected the registry to yield the full type system, got ${types.size}`,
    );
    for (const name of [
      "SelfHealthArtifact",
      "SelfHealthLane",
      "BuildSummaryArtifact",
    ]) {
      assert.ok(
        types.get(name) instanceof GraphQLObjectType,
        `${name} missing`,
      );
    }
  });

  test("a pinned literal version is an Int, not a Float", () => {
    // z.literal(1) emits {type:"number", const:1}. Reading `type` before
    // `const` published Float for all 68 components that pin schema_version
    // that way, against Int on the 140 using z.int() -- the same field, two
    // types, decided by which Zod call the author reached for.
    const { types } = emitTypes();
    const field = types.get("SelfHealthArtifact")!.getFields().schema_version;
    assert.equal(field.type.toString(), "Int!");
  });

  test("drops properties GraphQL cannot name rather than inventing one", () => {
    const { unnameable } = emitTypes();
    // `x-metagraphed` is an OpenAPI vendor extension on the OpenApiArtifact.
    // Renaming it to `xMetagraphed` would publish a field name that appears in
    // no contract, so it is reported and skipped instead.
    assert.ok(
      unnameable.includes("OpenApiArtifact.x-metagraphed"),
      `expected the vendor extension to be reported, got ${unnameable.join(", ")}`,
    );
    for (const entry of unnameable) {
      assert.match(
        entry,
        /[.-]/,
        "an unnameable entry names the path it was dropped from",
      );
    }
  });

  test("publishes a z.null() property as a nullable String, and reports it", () => {
    const { nullOnly, types } = emitTypes();
    // buildContractsArtifact hardcodes `status_domain: null`, so z.null() is
    // faithful -- and GraphQL has no null type. This USED to drop the field
    // and report it, which held for exactly as long as one assertion named
    // the one entry: `field_sources_usd.storage` became the second and third
    // and left the schema silently, on two components (#10214). Publishing a
    // nullable String makes the emitter total -- every declared property
    // reaches the schema -- so a field can no longer leave the contract by
    // being typed in a way the emitter had no case for.
    assert.ok(
      nullOnly.includes("ContractsArtifact.status_domain"),
      `expected the null-only field to be reported, got ${nullOnly.join(", ")}`,
    );
    assert.equal(
      String(types.get("ContractsArtifact")!.getFields().status_domain.type),
      "String",
      "a null-only field is published nullable: null is the only value it can carry",
    );
    // Every reported entry is published, not just the one named above.
    for (const entry of nullOnly) {
      const [component, ...path] = entry.split(".");
      const type = types.get(component);
      if (!type) continue; // a nested path, named for its parent component
      const field = type.getFields()[path[path.length - 1]];
      if (!field) continue;
      assert.equal(
        String(field.type),
        "String",
        `${entry} is reported as null-only but published as ${String(field.type)}`,
      );
    }
  });

  test("pascalCase joins on any non-alphanumeric boundary", () => {
    assert.equal(pascalCase("subnet_health"), "SubnetHealth");
    assert.equal(pascalCase("coverage-gaps"), "CoverageGaps");
    assert.equal(pascalCase("already"), "Already");
  });
});

describe("graphql component parity gate (#10214)", () => {
  test("the committed SDL declares every field its components publish", () => {
    const report = checkComponentParity(sdl, openapi);
    assert.deepEqual(
      report.violations,
      [],
      "a component field GraphQL does not expose is drift, not a choice",
    );
    // A floor against the gate going BLIND (pairing nothing and reporting no
    // violations), not a target. It moves down as shared shapes get
    // registered and their duplicate mirrors collapse -- #10214 took this
    // from 324 to 299 by giving 41 inlined copies their names back -- so it
    // is set well under the current count. Blindness reads near zero.
    assert.ok(
      report.comparedTypes > 250,
      `only ${report.comparedTypes} types compared`,
    );
    assert.ok(
      report.comparedFields > 2000,
      `only ${report.comparedFields} fields compared`,
    );
  });

  test("it FAILS when a type stops declaring a field its component publishes", () => {
    // Delete SelfHealth.stale_lane_count -- one of the fields this gate was
    // written to catch. Without this the gate is only ever run against a
    // passing tree, which proves it runs, not that it can fail.
    const broken = sdl.replace(/^ {2}stale_lane_count: Int!\n/m, "");
    assert.notEqual(broken, sdl, "the fixture field must exist to be removed");
    const report = checkComponentParity(broken, openapi);
    assert.ok(
      report.violations.some((v) =>
        v.startsWith("SelfHealth.stale_lane_count"),
      ),
      `expected the removed field to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("a DECLARED omission is accepted, and a stale one fails", () => {
    const broken = sdl.replace(/^ {2}stale_lane_count: Int!\n/m, "");
    const key = "SelfHealth.stale_lane_count";
    const accepted = checkComponentParity(broken, openapi, {
      [key]: "under test",
    });
    assert.ok(
      !accepted.violations.some((v) => v.startsWith(key)),
      "a declared omission must not be reported as a violation",
    );
    assert.deepEqual(
      accepted.stale,
      [],
      "the entry matches a live omission, so it is not stale",
    );

    // Same entry against the UNBROKEN schema: the omission is gone, so the
    // exemption has to go with it. This is what stops the list from growing.
    const fixed = checkComponentParity(sdl, openapi, { [key]: "under test" });
    assert.deepEqual(fixed.stale, [key]);
  });

  test("resolver-built pagination views are skipped, not compared", () => {
    const report = checkComponentParity(sdl, openapi);
    assert.ok(
      report.projections.length > 0,
      "the list views the resolvers build are not mirrors and must be skipped",
    );
    assert.ok(
      report.projections.some((p) => p.startsWith("EndpointList ")),
      `expected EndpointList among the projections, got ${report.projections.join(", ")}`,
    );
  });
});

/** Rewrite one field inside ONE named type, so a fixture cannot land on a
 * same-named field in another type and quietly test nothing. */
function inType(
  source: string,
  typeName: string,
  find: RegExp,
  replace: string,
): string {
  const start = source.search(new RegExp(`^type ${typeName} \\{$`, "m"));
  assert.notEqual(start, -1, `no type ${typeName} in the SDL`);
  const end = source.indexOf("\n}\n", start) + "\n}\n".length;
  const block = source.slice(start, end);
  const rewritten = block.replace(find, replace);
  assert.notEqual(rewritten, block, `${find} did not match inside ${typeName}`);
  return source.slice(0, start) + rewritten + source.slice(end);
}

describe("declared projections (#10214)", () => {
  test("every declared projection is checked, and against real fields", () => {
    const report = checkComponentParity(sdl, openapi);
    assert.deepEqual(report.violations, []);
    assert.equal(
      report.projectedTypes,
      Object.keys(PROJECTED_TYPES).length,
      "every declaration must be reached -- a skipped one is unchecked",
    );
    // These 15 types were reached by ZERO gates before this pass: the mirror
    // traversal seeds from Query's `Mirrors GET` annotations and a
    // resolver-built type has none, so nothing ever compared their fields.
    assert.ok(
      report.projectedFields > 100,
      `only ${report.projectedFields} projected fields compared`,
    );
  });

  test("it FAILS when a projection promises non-null over a nullable field", () => {
    // The response-shaped outage this pass exists for: graphql-js cannot hold
    // a null in a non-null position, so it nulls the whole surrounding object
    // and attaches an error. `Surface.status` is nullable in its component.
    const broken = inType(
      sdl,
      "Surface",
      /^ {2}status: String$/m,
      "    status: String!",
    );
    const report = checkComponentParity(broken, openapi);
    assert.ok(
      report.violations.some((v) => /the SDL declares it non-null/.test(v)),
      `expected a non-null violation, got: ${report.violations.join("; ")}`,
    );
  });

  test("it FAILS on a field neither the component nor `added` supplies", () => {
    const broken = inType(
      sdl,
      "Surface",
      /^type Surface \{$/m,
      "  type Surface {\n    invented_field: String",
    );
    const report = checkComponentParity(broken, openapi);
    assert.ok(
      report.violations.some((v) =>
        v.startsWith("Surface.invented_field -- neither"),
      ),
      `expected the invented field to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("a resolver-added field's declared TYPE is checked against the SDL", () => {
    // The type is declared here because nothing else knows it -- a
    // resolver-added field has no component to read a shape from. An unchecked
    // spelling would make the generator emit a field the schema never had.
    const report = checkComponentParity(sdl, openapi, DECLARED, {
      ...PROJECTED_TYPES,
      GlobalHealth: {
        ...PROJECTED_TYPES.GlobalHealth,
        added: { ...PROJECTED_TYPES.GlobalHealth.added, status: "Int!" },
      },
    });
    assert.ok(
      report.violations.some((v) =>
        v.startsWith(
          "GlobalHealth.status -- declared as resolver-added Int!, the SDL publishes",
        ),
      ),
      `expected the wrong spelling to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("a stale `added` entry fails, so the list can only shrink", () => {
    // OpportunityEntry declares `validator_headroom` as resolver-added. Remove
    // it from the SDL and the declaration has to go too -- otherwise `added`
    // accumulates permissions for fields that no longer exist.
    const broken = inType(
      sdl,
      "OpportunityEntry",
      /^ {2}validator_headroom: Int\n/m,
      "",
    );
    const report = checkComponentParity(broken, openapi);
    assert.ok(
      report.violations.some((v) =>
        v.startsWith(
          "OpportunityEntry.validator_headroom -- declared as resolver-added",
        ),
      ),
      `expected the stale added entry to be reported, got: ${report.violations.join("; ")}`,
    );
  });
});

// Scalar identity (#10377's blind spot). Until this check, `String` against
// `JSON` read as agreement, so an emitter that retyped 348 fields as JSON
// would have passed every gate in the repo.
describe("scalar identity", () => {
  test("no field is published as JSON over a component that has a shape", () => {
    const report = checkComponentParity(sdl, openapi);
    assert.deepEqual(report.violations, []);
    assert.deepEqual(report.stale, []);
    // Was 50, and 24 before #10409 counted the projections. Zero is the whole
    // point of #10214: every one of them is a published type now, so there is
    // no field left that a caller can reach but not select into.
    assert.equal(report.undertyped, 0);
  });

  test("it FAILS when a field is retyped to a different scalar", () => {
    // The whole class the gate was blind to: a `String` where the component
    // publishes an OBJECT throws at serialization and nulls the surrounding
    // object, and the old comparison read it as agreement.
    const broken = inType(
      sdl,
      "SubnetHyperparameters",
      /^ {2}hyperparameters: Hyperparameters\n/m,
      "    hyperparameters: String\n",
    );
    const report = checkComponentParity(broken, openapi);
    assert.ok(
      report.violations.some((v) =>
        v.startsWith(
          "SubnetHyperparameters.hyperparameters -- the SDL declares String",
        ),
      ),
      `expected the retyped field to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("it FAILS on a NEW under-typing that is not declared", () => {
    const broken = inType(
      sdl,
      "SubnetHyperparameters",
      /^ {2}hyperparameters: Hyperparameters\n/m,
      "    hyperparameters: JSON\n",
    );
    const report = checkComponentParity(broken, openapi);
    assert.ok(
      report.violations.some((v) =>
        v.includes("declare it in JSON_UNDERTYPED or publish the type"),
      ),
      `expected the new under-typing to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  // The shrink-only rule, proven on an INJECTED declaration rather than a live
  // one. `JSON_UNDERTYPED` is empty as of #10214, and a rule that can only be
  // demonstrated while something still violates it is a rule that stops being
  // tested on the day it finally works -- which is this day. `Adapter.snapshot`
  // is the field the old fixture used, when it was one of the 50.
  describe("the shrink-only rule, on an injected declaration", () => {
    test("a declared under-typing that is still live is accepted, not a violation", () => {
      const undertyped = inType(
        sdl,
        "Adapter",
        /^ {2}snapshot: AdapterArtifactSnapshot\n/m,
        "    snapshot: JSON\n",
      );
      const report = checkComponentParity(
        undertyped,
        openapi,
        DECLARED,
        PROJECTED_TYPES,
        {
          "Adapter.snapshot": "AdapterArtifactSnapshot",
        },
      );
      assert.deepEqual(report.stale, []);
      assert.equal(report.undertyped, 1);
      assert.ok(
        !report.violations.some((v) => v.startsWith("Adapter.snapshot")),
        `a declared under-typing must not also be a violation, got: ${report.violations.join("; ")}`,
      );
    });

    test("a CLOSED under-typing makes its declaration stale, so the list shrinks", () => {
      // The SDL as committed already publishes the shape, which is what closing
      // it means -- so the declaration below names a gap that no longer exists.
      const report = checkComponentParity(
        sdl,
        openapi,
        DECLARED,
        PROJECTED_TYPES,
        {
          "Adapter.snapshot": "AdapterArtifactSnapshot",
        },
      );
      assert.ok(
        report.stale.includes("Adapter.snapshot"),
        `expected the closed under-typing to be reported stale, got: ${report.stale.join("; ")}`,
      );
      assert.equal(report.undertyped, 0);
    });
  });

  test("a Float over an Int component field is a WIDENING and stays allowed", () => {
    // 13 fields declare it deliberately for a computed value whose component
    // holds whole numbers today. The dangerous direction -- Int over Float --
    // is the separate narrowing check.
    const report = checkComponentParity(sdl, openapi);
    assert.ok(
      !report.violations.some((v) =>
        v.includes("ChainTurnoverNetwork.stability_score"),
      ),
    );
  });
});

// Paginated views (#10404). They used to be SKIPPED wholesale on the rule "two
// or more pagination fields the component lacks means this is a view" -- true
// of the paging and false of the 158 fields behind it.
describe("paginated views", () => {
  test("all 28 are declared, and their drops are the whole set", () => {
    const report = checkComponentParity(sdl, openapi);
    assert.deepEqual(report.violations, []);
    // 27, up from 25: `SubnetList <- SubnetsArtifact` and
    // `ProviderList <- ProvidersArtifact` are inside this check for the first
    // time (#10772). Their Query fields carried `route: null`, and the walk
    // reaches a type only through a `Mirrors GET` annotation -- so the two
    // busiest list views in the schema were the ones no gate could see.
    // 28 (#14194): SubnetSurfaceList pages one subnet's surfaces.
    assert.equal(report.projections.length, 28);
    // Every projection's drops, not just the paginated ones -- `dropped` is
    // the whole set on all 38, which is what makes an undeclared drop a
    // failure rather than a silence.
    //
    // 194 -> 195 (#10441): Surface.revenue. The published Surface component
    // gained a structured declaration block -- what a surface measures and on
    // what terms -- and the projection drops it alongside probe, review and
    // verification until #10476 models it as its own SDL type. This number is
    // a completeness pin rather than a shrink-only ceiling, so it moves with a
    // deliberate drop; it moving WITHOUT one is the failure it exists to catch.
    //
    // 195 -> 193 (#10214): BlockChainEvents was declared over the WRONG
    // component -- `BlockEventsArtifact`, the other block route -- and dropped
    // its three unused envelope fields (ref/limit/offset). Pointed at the
    // component openapi.json actually names for /blocks/{ref}/chain-events, it
    // drops one instead (`count`, which the resolver republishes as
    // `event_count`). Net -2, and the two it stopped dropping were fields that
    // never existed on this payload.
    //
    // 193 -> 195 (#10790): EconomicsList.tao_usd and .tao_usd_unavailable.
    // `withAlphaUsdEconomics` stamps the USD overlay on the REST payload at
    // serve time and this field's own loader does not run it, so the GraphQL
    // economics view is TAO-only -- declared as two drops rather than left as
    // two fields the component publishes and the view silently omits.
    //
    // 195 -> 196 (MET-7458): EconomicsList.tao_usd_age_seconds, the same
    // overlay's age of a refused reading, dropped for the same reason.
    // 196 -> 195 (#14087): Subnet now exposes registered_at_block.
    // 195 -> 194 (#14116): EconomicsList exposes the same chain_state as REST.
    // 194 -> 199 (#14194): SubnetSurfaceList drops the document's envelope and
    // the subnet's name and slug, as SurfaceList does for the whole registry.
    assert.equal(report.droppedFields, 199);
    assert.ok(!PROJECTED_TYPES.EconomicsList.dropped?.includes("chain_state"));
  });

  test("it FAILS when a component field is neither published nor declared dropped", () => {
    // The whole point: a field vanishing from a published view used to be a
    // silence. `min_incident_samples` is the threshold behind an incident
    // count -- the confident-zeros class (#9803).
    const report = checkComponentParity(sdl, openapi, DECLARED, {
      ...PROJECTED_TYPES,
      GlobalIncidents: {
        ...PROJECTED_TYPES.GlobalIncidents,
        dropped: [],
      },
    });
    assert.ok(
      report.violations.some((v) =>
        v.startsWith(
          "GlobalIncidents.min_incident_samples -- GlobalIncidentsArtifact publishes it",
        ),
      ),
      `expected the undeclared drop to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("a STALE drop fails, so the list only shrinks", () => {
    const report = checkComponentParity(sdl, openapi, DECLARED, {
      ...PROJECTED_TYPES,
      GlobalIncidents: {
        ...PROJECTED_TYPES.GlobalIncidents,
        dropped: [
          ...(PROJECTED_TYPES.GlobalIncidents.dropped ?? []),
          "surfaces",
        ],
      },
    });
    assert.ok(
      report.violations.some((v) =>
        v.startsWith(
          "GlobalIncidents.surfaces -- declared as dropped, and the SDL publishes it",
        ),
      ),
      `expected the stale drop to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("a drop naming a field the component does not publish is a typo", () => {
    const report = checkComponentParity(sdl, openapi, DECLARED, {
      ...PROJECTED_TYPES,
      GlobalIncidents: {
        ...PROJECTED_TYPES.GlobalIncidents,
        dropped: [
          ...(PROJECTED_TYPES.GlobalIncidents.dropped ?? []),
          "min_incident_sample",
        ],
      },
    });
    assert.ok(
      report.violations.some((v) => v.includes("publishes no such field")),
      `expected the typo to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("a rename that names a field the component lacks fails", () => {
    // `items` IS the component's row array under another name; declaring the
    // wrong source silently compares nothing.
    const report = checkComponentParity(sdl, openapi, DECLARED, {
      ...PROJECTED_TYPES,
      BlockList: { ...PROJECTED_TYPES.BlockList, itemsFrom: "rows" },
    });
    assert.ok(
      report.violations.some((v) =>
        v.startsWith("BlockList.items -- declared as renaming"),
      ),
      `expected the bad rename to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("an UNDECLARED paginated view is a violation, not a skip", () => {
    const { GlobalIncidents: _dropped, ...withoutOne } = PROJECTED_TYPES;
    const report = checkComponentParity(sdl, openapi, DECLARED, withoutOne);
    assert.ok(
      report.violations.some((v) =>
        v.startsWith("GlobalIncidents -- pages over GlobalIncidentsArtifact"),
      ),
      `expected the undeclared view to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  // ── scalar identity, on the projections too (#10409) ──────────────────────
  //
  // The mirror pass got this in #10377 and the projection pass did not, so on
  // 39 resolver-built and 25 paginated types a `String` over an object read as
  // agreement -- the same blind spot, left open on a third of the surface.
  // These drive the PROJECTION side specifically: a mutation that only the
  // projection pass can reach must still be reported.
  test("it FAILS when a PROJECTION retypes a field to a different scalar", () => {
    const broken = inType(
      sdl,
      "Subnet",
      /^ {2}netuid: Int!\n/m,
      "    netuid: String!\n",
    );
    const report = checkComponentParity(broken, openapi);
    assert.ok(
      report.violations.some(
        (v) =>
          v.startsWith("Subnet.netuid -- the SDL declares String") &&
          v.includes("SubnetIndexEntry emits Int"),
      ),
      `expected the retyped projection field to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("it FAILS on a NEW under-typing inside a projection", () => {
    const broken = inType(
      sdl,
      "Subnet",
      /^ {2}netuid: Int!\n/m,
      "    netuid: JSON\n",
    );
    const report = checkComponentParity(broken, openapi);
    assert.ok(
      report.violations.some(
        (v) =>
          v.startsWith("Subnet.netuid -- the SDL declares JSON") &&
          v.includes("declare it in JSON_UNDERTYPED or publish the type"),
      ),
      `expected the new projection under-typing to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("a projection's published type name resolves through PROJECTED_TYPES", () => {
    // `SubnetsArtifact.subnets` emits `[SubnetIndexEntry!]` and the SDL
    // publishes `[Subnet!]`. That is not a rename -- it is the projection
    // declared over it, and reading only PUBLISHED_TYPE_NAMES would report
    // every one of the 39 as a type mismatch. Dropping the declaration must
    // make the pair unresolvable again.
    const { Subnet: _dropped, ...withoutSubnet } = PROJECTED_TYPES;
    const report = checkComponentParity(sdl, openapi, DECLARED, withoutSubnet);
    assert.ok(
      report.violations.some((v) =>
        v.startsWith(
          "SubnetList.items -- the SDL declares [Subnet!], SubnetsArtifact emits [SubnetIndexEntry!]",
        ),
      ),
      `expected the unresolvable name to be reported, got: ${report.violations.join("; ")}`,
    );
  });
});
