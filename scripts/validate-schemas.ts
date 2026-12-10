import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { PUBLIC_ARTIFACTS, isComputedArtifact } from "../src/contracts.ts";
import {
  listJsonFiles,
  listJsonFilesRecursive,
  loadCandidates,
  loadEntities,
  loadProviders,
  loadSubnets,
  loadSupersededSubnetOverlays,
  readJson,
  repoRoot,
} from "./lib.ts";
import {
  R2_STAGING_RELATIVE_ROOT,
  artifactStorageTierForPath,
} from "../src/artifact-storage.ts";
import { DEFAULT_SS58_PREFIX, decodeSs58 } from "../src/ss58.ts";
import { createComponentValidatorCompiler } from "./lib/component-validator.ts";
import { addAjvFormats } from "./lib/ajv-formats.ts";

// ajv-formats' default export resolves to the CJS module namespace rather than
// the plugin function under this project's NodeNext + esModuleInterop
// resolution -- cast to its real callable signature rather than fight the
// interop. Mirrors validate-openapi-examples.ts.

// Schemas + registry/artifact documents are read for validation only, never
// trusted for control flow. Mirrors the readJson/readArtifactJson precedent
// in lib.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const ajv = new Ajv2020({
  allErrors: true,
  allowUnionTypes: true,
  strict: false,
  validateFormats: true,
});
addAjvFormats(ajv);

const providerSchema = await readJson(
  path.join(repoRoot, "schemas/provider.schema.json"),
);
const subnetSchema = await readJson(
  path.join(repoRoot, "schemas/subnet-manifest.schema.json"),
);
const candidateSchema = await readJson(
  path.join(repoRoot, "schemas/candidate-surface.schema.json"),
);
const providerSubmissionSchema = await readJson(
  path.join(repoRoot, "schemas/provider-submission.schema.json"),
);
const entitySchema = await readJson(
  path.join(repoRoot, "schemas/entity.schema.json"),
);
// #5551: public-artifacts.schema.json documents the top-level shape of every
// generated artifact served from metagraph.sh/metagraph (schema_version: 1,
// network: "finney", the required per-kind properties). Registered explicitly
// so it's addSchema'd under its $id here — rather than only ajv.compile()'d for
// syntax by the generic loop below — and its `$defs` can be $ref'd to validate
// real artifact data against it (see the public-artifact loop after the
// per-component validation).
const publicArtifactsSchema = await readJson(
  path.join(repoRoot, "schemas/public-artifacts.schema.json"),
);
const openapi = await readJson(
  path.join(repoRoot, "public/metagraph/openapi.json"),
);

for (const schema of [
  providerSchema,
  subnetSchema,
  candidateSchema,
  providerSubmissionSchema,
  entitySchema,
  publicArtifactsSchema,
]) {
  ajv.addSchema(schema, schema.$id);
}
const explicitlyRegisteredSchemaIds = new Set([
  providerSchema.$id,
  subnetSchema.$id,
  candidateSchema.$id,
  providerSubmissionSchema.$id,
  entitySchema.$id,
  publicArtifactsSchema.$id,
]);
for (const schemaPath of await listJsonFiles(path.join(repoRoot, "schemas"))) {
  const schema = await readJson(schemaPath);
  if (!explicitlyRegisteredSchemaIds.has(schema.$id)) {
    ajv.compile(schema);
  }
}
ajv.addSchema(
  {
    $id: "https://metagraph.sh/openapi-components.schema.json",
    components: openapi.components,
  },
  "https://metagraph.sh/openapi-components.schema.json",
);

const compileComponentValidator = createComponentValidatorCompiler(ajv);

const validators = {
  provider: ajv.getSchema(providerSchema.$id),
  subnet: ajv.getSchema(subnetSchema.$id),
  candidate: ajv.getSchema(candidateSchema.$id),
  providerSubmission: ajv.getSchema(providerSubmissionSchema.$id),
  entity: ajv.getSchema(entitySchema.$id),
};

const errors: string[] = [];

for (const provider of await loadProviders()) {
  validate(validators.provider, provider, `provider:${provider.id}`);
}

for (const subnet of await loadSubnets()) {
  validate(validators.subnet, subnet, `subnet:${subnet.slug}`);
}

// Every committed manifest names the registration it describes: the schema
// leaves the field optional only so a fixture can omit it, and a manifest
// without it applies to no registration (overlayDescribesRegistration).
for (const file of await listJsonFiles(
  path.join(repoRoot, "registry/subnets"),
)) {
  const manifest = (await readJson(file)) as Record<string, unknown>;
  if (
    !Number.isInteger(manifest.registered_at_block) ||
    (manifest.registered_at_block as number) < 0
  ) {
    errors.push(
      `${path.relative(repoRoot, file)}: registered_at_block must name the registration this manifest describes (the chain's NetworkRegisteredAt; \`npm run subnet:new\` fills it in)`,
    );
  }
}

// A manifest of a previous registration no longer applies, but it stays the
// record of that registration and is held to the same schema.
for (const subnet of await loadSupersededSubnetOverlays()) {
  validate(
    validators.subnet,
    subnet,
    `subnet:${subnet.slug}@${subnet.registered_at_block}`,
  );
}

for (const candidate of await loadCandidates()) {
  validate(validators.candidate, candidate, `candidate:${candidate.id}`);
}

for (const entity of await loadEntities()) {
  validate(validators.entity, entity, `entity:${entity.ss58}`);
}

// registry/entities/<ss58>.json -- the filename IS the address (no slug), so a
// mismatch means the file was renamed/copied without updating its own `ss58`
// field, which would silently mislabel a DIFFERENT address than the filename
// implies. Checked directly against the files rather than loadEntities()'s
// already-deduped-by-ss58 view, which doesn't retain the source path.
for (const filePath of await listJsonFiles(
  path.join(repoRoot, "registry/entities"),
)) {
  const entity = await readJson(filePath);
  const expectedName = `${entity?.ss58}.json`;
  if (path.basename(filePath) !== expectedName) {
    errors.push(
      `registry/entities/${path.basename(filePath)}: filename must match its own ss58 field (expected ${expectedName})`,
    );
  }
  // #8372: the schema's `ss58` pattern only checks the base58 CHARSET and
  // length -- a typo'd or truncated address passes it while decoding to a
  // different (or no) public key. A nametag points at one specific address
  // by definition, so mislabeling a real, valid-but-wrong address is the
  // exact failure this registry must not ship; decode it for real.
  const decoded = decodeSs58(entity?.ss58);
  if (!decoded) {
    errors.push(
      `registry/entities/${path.basename(filePath)}: ss58 "${entity?.ss58}" failed checksum validation (not a decodable ss58 address)`,
    );
  } else if (decoded.prefix !== DEFAULT_SS58_PREFIX) {
    errors.push(
      `registry/entities/${path.basename(filePath)}: ss58 "${entity?.ss58}" has network prefix ${decoded.prefix}, expected ${DEFAULT_SS58_PREFIX} (Bittensor)`,
    );
  }
}

// #5476: enforce the direct-provider-profile intake fixture against its actual
// schema (patterns, additionalProperties:false, the nested provider sub-schema)
// rather than validate-intake.ts's weaker presence-only checks. The authority
// narrowing to community/provider-claimed stays enforced there, on top of this.
const providerSubmissionExample = await readJson(
  path.join(repoRoot, "docs/examples/submissions/direct-provider-profile.json"),
);
validate(
  validators.providerSubmission,
  providerSubmissionExample,
  "direct-provider-profile example",
);

const artifactTargets = await artifactValidationTargets();
for (const artifact of artifactTargets) {
  const validator = compileComponentValidator(artifact.schema_ref);
  validate(
    validator,
    await readJson(artifact.file_path),
    `artifact:${artifact.label}`,
  );
}

// #5551: additionally validate each real artifact against
// public-artifacts.schema.json's own top-level contract, keyed by the artifact
// id (hyphens -> underscores) to the schema property of the same name — e.g.
// `api-index` -> `api_index` -> `$defs.genericArtifact`, `contracts` ->
// `$defs.contractsArtifact`. This enforces the constraints that schema promises
// (schema_version: 1, network: "finney", required per-kind fields), which were
// previously only ajv.compile()-syntax-checked and fs.access()-existence-checked
// (scripts/validate.ts), never validated against real data. Artifacts the
// schema does not document (e.g. openapi) carry no matching property and are
// skipped; the per-component schema_ref check above still covers every artifact.
const publicArtifactProperties = publicArtifactsSchema.properties || {};
const publicArtifactValidators = new Map<string, Validator>();
for (const artifact of artifactTargets) {
  const propertyKey = artifact.label.split(":")[0].replace(/-/g, "_");
  const propertyRef = publicArtifactProperties[propertyKey]?.$ref;
  if (!propertyRef) {
    continue;
  }
  if (!publicArtifactValidators.has(propertyRef)) {
    publicArtifactValidators.set(
      propertyRef,
      ajv.compile({ $ref: publicArtifactsSchema.$id + propertyRef }),
    );
  }
  validate(
    publicArtifactValidators.get(propertyRef),
    await readJson(artifact.file_path),
    `public-artifact:${artifact.label}`,
  );
}

if (errors.length > 0) {
  console.error(`Schema validation failed with ${errors.length} issue(s):`);
  for (const error of errors.slice(0, 80)) {
    console.error(`- ${error}`);
  }
  if (errors.length > 80) {
    console.error(`- ... ${errors.length - 80} more`);
  }
  process.exit(1);
}

console.log("JSON Schema validation passed.");

async function artifactValidationTargets(): Promise<Row[]> {
  const targets: Row[] = [];
  for (const artifact of PUBLIC_ARTIFACTS) {
    // A live-computed artifact writes no file, so there is nothing here to
    // validate against its schema — validate-api's per-route response
    // validation exercises that schema instead. Derived from the entry's own
    // `computed` flag in src/contracts.ts, never a second list here.
    if (!artifact.schema_ref || isComputedArtifact(artifact.id)) {
      continue;
    }

    if (
      artifact.path.includes("{netuid}") ||
      artifact.path.includes("{slug}") ||
      artifact.path.includes("{date}") ||
      artifact.path.includes("{surface_id}")
    ) {
      const filePaths =
        artifact.id === "provider-endpoints"
          ? (
              await listJsonFilesRecursive(
                templatedArtifactDirectory(artifact.id),
              )
            ).filter((filePath) => path.basename(filePath) === "endpoints.json")
          : (
              await listJsonFiles(templatedArtifactDirectory(artifact.id))
            ).filter(
              // capture-fixtures.ts writes this report/summary file alongside
              // the real per-surface fixture-detail records in the same
              // directory (build-artifacts.ts already excludes it the same
              // way when reading fixtures back in) -- it has no request/
              // response and was never meant to validate as one.
              (filePath) => path.basename(filePath) !== "_capture-report.json",
            );
      for (const filePath of filePaths) {
        targets.push({
          file_path: filePath,
          label: `${artifact.id}:${path.basename(filePath)}`,
          schema_ref: artifact.schema_ref,
        });
      }
      continue;
    }

    const filePath = artifactFilePath(artifact.path);
    // The artifact says it is file-backed but the build produced no file. Report
    // that as itself instead of letting readJson() below die on a bare
    // `ENOENT ... public/metagraph/<x>.json`, which names neither the artifact
    // nor the one-line fix -- the failure mode that cost a full CI cycle when
    // /api/v1/networks was added as a computed route (#8761).
    if (!existsSync(filePath)) {
      errors.push(
        `artifact:${artifact.id}: no file at ${path.relative(repoRoot, filePath)}. ` +
          `Run \`npm run build\` if it should be generated; if this route is ` +
          `computed live and writes no file, pass COMPUTED_LIVE to its ` +
          `artifact() entry in src/contracts.ts.`,
      );
      continue;
    }

    targets.push({
      file_path: filePath,
      label: artifact.id,
      schema_ref: artifact.schema_ref,
    });
  }
  return targets.sort((a, b) => a.label.localeCompare(b.label));
}

function artifactFilePath(artifactPath: string): string {
  const relativePath = artifactPath.replace(/^\/metagraph\//, "");
  const tier = artifactStorageTierForPath(artifactPath);
  const r2Path = path.join(repoRoot, R2_STAGING_RELATIVE_ROOT, relativePath);
  if (tier === "r2" && existsSync(r2Path)) {
    return r2Path;
  }
  return path.join(repoRoot, "public/metagraph", relativePath);
}

function templatedArtifactDirectory(artifactId: string): string {
  const directories: Record<string, string> = {
    ...netuidArtifactDirectories(),
    ...slugArtifactDirectories(),
    "health-history": "health/history",
    "schema-snapshot": "schemas",
    "fixture-detail": "fixtures",
  };
  const relativeDir = directories[artifactId];
  const template = PUBLIC_ARTIFACTS.find(
    (artifact) => artifact.id === artifactId,
  )?.path;
  const tier = artifactStorageTierForPath(template || "");
  const r2Dir = path.join(repoRoot, R2_STAGING_RELATIVE_ROOT, relativeDir);
  if (tier === "r2" && existsSync(r2Dir)) {
    return r2Dir;
  }
  return path.join(repoRoot, "public/metagraph", relativeDir);
}

function netuidArtifactDirectories(): Record<string, string> {
  return {
    "agent-catalog-subnet": "agent-catalog",
    "candidates-subnet": "candidates",
    "endpoints-subnet": "endpoints",
    "evidence-subnet": "evidence",
    "subnet-overview": "overview",
    "health-badge": "health/badges",
    "health-subnet": "health/subnets",
    "profile-detail": "profiles",
    "subnet-detail": "subnets",
    "subnet-gaps": "review/gaps",
    "surfaces-subnet": "surfaces",
    "verification-subnet": "verification/subnets",
  };
}

function slugArtifactDirectories(): Record<string, string> {
  return {
    adapter: "adapters",
    "provider-detail": "providers",
    "provider-endpoints": "providers",
  };
}

type Validator = ((value: unknown) => boolean) & {
  errors?: ErrorObject[] | null;
};

function validate(
  validator: Validator | undefined,
  value: unknown,
  label: string,
): void {
  if (!validator!(value)) {
    for (const error of validator!.errors || []) {
      errors.push(
        `${label}${error.instancePath}: ${formatErrorMessage(error, value)}`,
      );
    }
  }
}

// ajv's default `error.message` for an `enum` keyword is the unhelpful "must
// be equal to one of the allowed values" with no indication of what those
// values actually are. Reproduce: set a surface's `kind` to an invalid value,
// run `node scripts/validate-schemas.ts`, and see the bare message. Fix:
// append the allowed values (and the offending value, when resolvable) for
// enum-keyword errors only; every other keyword's message is unchanged.
function formatErrorMessage(error: ErrorObject, value: unknown): string {
  if (error.keyword !== "enum") {
    return error.message ?? "";
  }
  const allowed = ((error.params?.allowedValues as unknown[]) || []).join(", ");
  const actual = valueAtInstancePath(value, error.instancePath);
  const gotSuffix =
    actual === undefined ? "" : ` (got ${JSON.stringify(actual)})`;
  return `${error.message}: ${allowed}${gotSuffix}`;
}

function valueAtInstancePath(document: unknown, instancePath: string): unknown {
  if (!instancePath) return undefined;
  const segments = instancePath
    .split("/")
    .slice(1)
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
  let value: unknown = document;
  for (const segment of segments) {
    if (value == null) return undefined;
    value = (value as Row)[segment];
  }
  return value;
}
