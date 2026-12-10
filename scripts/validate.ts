import { existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import { firstPartyLogoUrl } from "./cache-identity-logos.ts";
import {
  backfilledIdentityUrl,
  socialAccounts,
  subnetContact,
  flattenSurfaces,
  withSurfaceFreshness,
  loadCandidates,
  loadVerification,
  loadNativeSnapshot,
  loadProviders,
  loadSubnets,
  isCredentialedUrl,
  isValidUrl,
  normalizePublicHttpUrl,
  buildSubnetGaps,
  nativeNameQuality,
  subnetDisplayName,
  listJsonFiles,
  listJsonFilesRecursive,
  cleanDescription,
  deriveDomainTags,
  subnetLifecycle,
  publicMetagraphRoot,
  readJson,
  registrySurfaceKey,
  repoRoot,
  resolveWithinRoot,
  slugify,
  stableStringify,
  subnetSurfaceKey,
  findUnmaterializedMaintainerReviews,
  decisionDescribesRegistration,
  overlayDescribesRegistration,
  reviewPredatesTenure,
  tenureStart,
  loadSurfaceProbeEvidence,
} from "./lib.ts";
import { deadLinkUrls, loadLinkStatusRecords } from "./link-status.ts";
import {
  R2_STAGING_RELATIVE_ROOT,
  artifactStorageTierForRelativePath,
} from "../src/artifact-storage.ts";
import { API_QUERY_COLLECTIONS, API_ROUTES } from "../src/contracts.ts";
import {
  type GithubSignalEntry,
  githubSignalsForSubnet,
  loadGithubSignals,
} from "./github-signals.ts";

// ---------------------------------------------------------------------------
// Enum vocabularies, READ FROM the JSON Schemas this file validates against.
//
// These were hand-written `new Set([...])` literals restating enums that
// schemas/subnet-manifest.schema.json and provider.schema.json already declare -- a
// third copy, alongside src/contracts.ts's QUERY_ENUMS (which at least has
// scripts/validate-schema-enums.ts diffing it against the published OpenAPI). Nothing
// checked these: a value ADDED to a schema kept failing here as "invalid kind" until
// someone remembered the second list existed, and a value REMOVED from a schema kept
// passing.
//
// Reading them out of the schema removes the copy rather than guarding it. `schemaEnum`
// THROWS when the path or its `enum` is missing, so a schema refactor that moves one of
// these surfaces as a loud startup failure rather than as a silently empty Set that
// rejects every real record.
const subnetManifestSchema = await readJson(
  path.join(repoRoot, "schemas/subnet-manifest.schema.json"),
);
const providerSchema = await readJson(
  path.join(repoRoot, "schemas/provider.schema.json"),
);

function schemaEnum(
  document: unknown,
  pointer: string[],
  label: string,
): Set<string> {
  let node: unknown = document;
  for (const key of pointer) {
    node = (node as Record<string, unknown> | undefined)?.[key];
  }
  const values = (node as { enum?: unknown } | undefined)?.enum;
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(
      `${label}: no enum at ${pointer.join("/")} -- the schema moved, and this ` +
        "validator would otherwise silently reject every record",
    );
  }
  return new Set(values.map(String));
}

const providerKinds = schemaEnum(
  providerSchema,
  ["properties", "kind"],
  "provider.kind",
);

const authorities = schemaEnum(
  subnetManifestSchema,
  ["$defs", "surface", "properties", "authority"],
  "surface.authority",
);

const subnetStatuses = schemaEnum(
  subnetManifestSchema,
  ["properties", "status"],
  "subnet.status",
);

const surfaceKinds = schemaEnum(
  subnetManifestSchema,
  ["$defs", "surface", "properties", "kind"],
  "surface.kind",
);

const probeMethods = schemaEnum(
  subnetManifestSchema,
  ["$defs", "probe", "properties", "method"],
  "probe.method",
);
const probeExpectations = schemaEnum(
  subnetManifestSchema,
  ["$defs", "probe", "properties", "expect"],
  "probe.expect",
);
const coverageLevels = new Set(["native-only", "manifested", "probed"]);
const subnetTypes = new Set(["root", "application"]);
const nativeNameQualities = new Set(["chain", "placeholder", "empty"]);
const candidateStates = new Set([
  "schema-invalid",
  "schema-valid",
  "maintainer-review",
  "verified",
  "stale",
  "rejected",
]);
const curationLevels = schemaEnum(
  subnetManifestSchema,
  ["$defs", "curation", "properties", "level"],
  "curation.level",
);
const reviewStates = new Set([
  "unreviewed",
  "machine-generated",
  "maintainer-reviewed",
  "needs-review",
  "stale",
]);
const verificationClassifications = new Set([
  "live",
  "redirected",
  "auth-required",
  "dead",
  "unsafe",
  "unsupported",
  "rate-limited",
  "transient",
  "timeout",
  "content-mismatch",
  "wrong-chain",
  "unknown",
]);
const reviewDecisions = new Set([
  "maintainer-reviewed",
  "needs-review",
  "stale",
]);

const slugPattern = /^[a-z0-9][a-z0-9-]*$/;

// Registry documents (providers/subnets/surfaces/candidates/artifacts) are
// untrusted, deeply-nested JSON validated field-by-field below -- never
// trusted for control flow. Mirrors the readJson/readArtifactJson precedent
// in lib.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const errors: string[] = [];

function assert(condition: unknown, message: string): void {
  if (!condition) {
    errors.push(message);
  }
}

function assertPublicHttpUrl(owner: string, key: string, value: unknown): void {
  assert(
    normalizePublicHttpUrl(value),
    `${owner}: ${key} must be a public HTTP(S) URL`,
  );
}

function validateProvider(provider: Row): void {
  assert(
    provider.schema_version === 1,
    `${provider.id || "provider"}: schema_version must be 1`,
  );
  assert(
    slugPattern.test(provider.id || ""),
    `${provider.id || "provider"}: invalid provider id`,
  );
  assert(Boolean(provider.name), `${provider.id}: name is required`);
  assert(
    providerKinds.has(provider.kind),
    `${provider.id}: invalid provider kind`,
  );
  assertPublicHttpUrl(provider.id, "website_url", provider.website_url);
  for (const key of ["docs_url", "github_url", "team_url", "contact_url"]) {
    if (provider[key] === undefined) {
      continue;
    }
    assertPublicHttpUrl(provider.id, key, provider[key]);
  }
  if (provider.logo_url !== undefined) {
    assertPublicHttpUrl(provider.id, "logo_url", provider.logo_url);
  }
  for (const [key, value] of Object.entries(provider.social || {})) {
    assertPublicHttpUrl(provider.id, `social.${key}`, value);
  }
  assert(
    authorities.has(provider.authority),
    `${provider.id}: invalid authority`,
  );
}

function validateSubnet(
  subnet: Row,
  providerIds: Set<string>,
  surfaceIds: Set<string>,
  surfaceLocators: Set<string>,
  registryVerificationEvidence: Row,
): void {
  assert(
    subnet.schema_version === 1,
    `${subnet.slug || "subnet"}: schema_version must be 1`,
  );
  assert(
    Number.isInteger(subnet.netuid) && subnet.netuid >= 0,
    `${subnet.slug}: netuid must be a non-negative integer`,
  );
  assert(Boolean(subnet.name), `${subnet.slug}: name is required`);
  assert(
    slugPattern.test(subnet.slug || ""),
    `${subnet.name || "subnet"}: invalid slug`,
  );
  assert(subnetStatuses.has(subnet.status), `${subnet.slug}: invalid status`);
  assert(
    Array.isArray(subnet.categories),
    `${subnet.slug}: categories must be an array`,
  );
  if (subnet.docs_url !== undefined) {
    assert(
      isValidUrl(subnet.docs_url),
      `${subnet.slug}: docs_url must be a URL`,
    );
  }
  for (const key of [
    "source_repo",
    "dashboard_url",
    "website_url",
    "logo_url",
  ]) {
    if (subnet[key] !== undefined && subnet[key] !== null) {
      assert(
        isValidUrl(subnet[key]),
        `${subnet.slug}: ${key} must be a URL or null`,
      );
    }
  }
  validateCuration(subnet.slug, subnet.curation);
  validateLinks(subnet.slug, subnet.links || []);
  if (subnet.project_publisher !== undefined) {
    const publisher = subnet.project_publisher;
    assert(
      providerIds.has(publisher?.provider_id),
      `${subnet.slug}: project_publisher must reference a registered provider`,
    );
    assert(
      normalizePublicHttpUrl(publisher?.source_url)?.startsWith("https://"),
      `${subnet.slug}: project_publisher.source_url must be a public HTTPS URL`,
    );
  }
  assert(
    Array.isArray(subnet.surfaces),
    `${subnet.slug}: surfaces must be an array`,
  );

  for (const surface of subnet.surfaces || []) {
    const surfaceKey = `${subnet.slug}:${surface.id || "surface"}`;
    assert(
      slugPattern.test(surface.id || ""),
      `${surfaceKey}: invalid surface id`,
    );
    assert(
      !surfaceIds.has(surface.id),
      `${surfaceKey}: duplicate global surface id`,
    );
    surfaceIds.add(surface.id);
    const locator = subnetSurfaceKey(surface, subnet.netuid);
    assert(
      !surfaceLocators.has(locator),
      `${surfaceKey}: duplicate public surface locator ${locator}`,
    );
    surfaceLocators.add(locator);
    assert(Boolean(surface.name), `${surfaceKey}: name is required`);
    assert(surfaceKinds.has(surface.kind), `${surfaceKey}: invalid kind`);
    assert(isValidUrl(surface.url), `${surfaceKey}: url must be a URL`);
    assert(
      providerIds.has(surface.provider),
      `${surfaceKey}: unknown provider ${surface.provider}`,
    );
    assert(
      typeof surface.auth_required === "boolean",
      `${surfaceKey}: auth_required must be boolean`,
    );
    assert(
      authorities.has(surface.authority),
      `${surfaceKey}: invalid authority`,
    );
    assert(
      typeof surface.public_safe === "boolean",
      `${surfaceKey}: public_safe must be boolean`,
    );

    if (surface.schema_url !== undefined) {
      assert(
        isValidUrl(surface.schema_url),
        `${surfaceKey}: schema_url must be a URL`,
      );
    }
    if (surface.source_urls !== undefined) {
      assert(
        Array.isArray(surface.source_urls),
        `${surfaceKey}: source_urls must be an array`,
      );
      for (const sourceUrl of surface.source_urls || []) {
        assert(
          isValidUrl(sourceUrl),
          `${surfaceKey}: source_urls must contain URLs`,
        );
      }
    }
    if (surface.verification !== undefined) {
      validateVerification(`${surfaceKey}:verification`, surface.verification);
    }
    if (surface.authority === "registry-observed") {
      assert(
        Array.isArray(surface.source_urls) && surface.source_urls.length > 0,
        `${surfaceKey}: source_urls required`,
      );
      const verificationEvidence =
        registryVerificationEvidence.byCandidateId.get(surface.id) ||
        registryVerificationEvidence.byLocator.get(
          subnetSurfaceKey(surface, subnet.netuid),
        );
      assert(
        verificationEvidence !== undefined,
        `${surfaceKey}: registry-observed surface requires verification evidence`,
      );
      if (verificationEvidence !== undefined) {
        validatePromotionEvidence(
          `${surfaceKey}:verification evidence`,
          verificationEvidence,
        );
        assert(
          verificationEvidence.candidate_id === undefined ||
            verificationEvidence.candidate_id === surface.id,
          `${surfaceKey}: verification evidence must match surface id`,
        );
        assert(
          verificationEvidence.provider === undefined ||
            verificationEvidence.provider === surface.provider,
          `${surfaceKey}: verification evidence must match provider`,
        );
        assert(
          ["live", "redirected"].includes(verificationEvidence.classification),
          `${surfaceKey}: promoted registry-observed surface must be live or redirected`,
        );
      }
    }

    if (surface.probe !== undefined) {
      assert(
        typeof surface.probe.enabled === "boolean",
        `${surfaceKey}: probe.enabled must be boolean`,
      );
      assert(
        probeMethods.has(surface.probe.method),
        `${surfaceKey}: invalid probe.method`,
      );
      assert(
        probeExpectations.has(surface.probe.expect),
        `${surfaceKey}: invalid probe.expect`,
      );
      if (surface.probe.timeout_ms !== undefined) {
        assert(
          Number.isInteger(surface.probe.timeout_ms) &&
            surface.probe.timeout_ms >= 1000 &&
            surface.probe.timeout_ms <= 30000,
          `${surfaceKey}: probe.timeout_ms must be between 1000 and 30000`,
        );
      }
    }

    if (surface.kind === "openapi") {
      assert(
        surface.schema_status === "machine-readable",
        `${surfaceKey}: openapi surfaces must reference a machine-readable schema`,
      );
      if (surface.authority === "registry-observed") {
        assert(
          isValidUrl(surface.schema_url || surface.url),
          `${surfaceKey}: registry-observed openapi surface must provide a schema URL`,
        );
      }
    }
  }
}

function validateCuration(key: string, curation: Row): void {
  assert(
    curation && typeof curation === "object",
    `${key}: curation is required`,
  );
  assert(curationLevels.has(curation?.level), `${key}: invalid curation.level`);
  assert(
    reviewStates.has(curation?.review_state),
    `${key}: invalid curation.review_state`,
  );
  assert(
    curation.reviewed_at === null ||
      curation.reviewed_at === undefined ||
      typeof curation.reviewed_at === "string",
    `${key}: reviewed_at must be string or null`,
  );
  assert(
    curation.verified_at === null ||
      curation.verified_at === undefined ||
      typeof curation.verified_at === "string",
    `${key}: verified_at must be string or null`,
  );
  assert(
    curation.source_count === undefined ||
      (Number.isInteger(curation.source_count) && curation.source_count >= 0),
    `${key}: curation.source_count must be non-negative integer`,
  );
  assert(
    Array.isArray(curation.gap_notes || []),
    `${key}: curation.gap_notes must be an array`,
  );
}

function validateLinks(key: string, links: Row[]): void {
  assert(Array.isArray(links), `${key}: links must be an array`);
  for (const [index, link] of links.entries()) {
    assert(Boolean(link.label), `${key}: links[${index}].label is required`);
    assert(isValidUrl(link.url), `${key}: links[${index}].url must be a URL`);
    if (link.source_url !== undefined) {
      assert(
        isValidUrl(link.source_url),
        `${key}: links[${index}].source_url must be a URL`,
      );
    }
  }
}

function validatePublicSafeJson(
  value: unknown,
  pathSegments: (string | number)[] = [],
): void {
  if (Array.isArray(value)) {
    for (const [index, nested] of value.entries()) {
      validatePublicSafeJson(nested, [...pathSegments, index]);
    }
    return;
  }

  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      validatePublicSafeJson(nested, [...pathSegments, key]);
    }
    return;
  }

  if (typeof value === "string" && isCredentialedUrl(value)) {
    assert(
      false,
      `${pathSegments.join(".") || "value"}: must not expose credentialed URL query parameters`,
    );
  }
}

function validateVerification(key: string, verification: Row): void {
  assert(
    verification && typeof verification === "object",
    `${key}: verification must be an object`,
  );
  assert(
    verificationClassifications.has(verification.classification),
    `${key}: invalid classification`,
  );
  assert(
    typeof verification.verified_at === "string",
    `${key}: verified_at is required`,
  );
  if (
    verification.redirect_target !== undefined &&
    verification.redirect_target !== null
  ) {
    assert(
      isValidUrl(verification.redirect_target),
      `${key}: redirect_target must be a URL or null`,
    );
  }
  if (verification.homepage !== undefined && verification.homepage !== null) {
    assert(
      isValidUrl(verification.homepage),
      `${key}: homepage must be a URL or null`,
    );
  }
}

function validatePromotionEvidence(key: string, verification: Row): void {
  assert(
    verification && typeof verification === "object",
    `${key}: verification evidence must be an object`,
  );
  assert(
    verificationClassifications.has(verification.classification),
    `${key}: invalid classification`,
  );
  if (
    verification.redirect_target !== undefined &&
    verification.redirect_target !== null
  ) {
    assert(
      isValidUrl(verification.redirect_target),
      `${key}: redirect_target must be a URL or null`,
    );
  }
}

function validateNativeSnapshot(snapshot: Row): Set<number> {
  assert(
    snapshot.schema_version === 1,
    "native snapshot: schema_version must be 1",
  );
  assert(
    snapshot.network === "finney",
    "native snapshot: network must be finney",
  );
  assert(
    Boolean(snapshot.captured_at),
    "native snapshot: captured_at is required",
  );
  assert(
    snapshot.source?.kind === "bittensor-sdk",
    "native snapshot: source.kind must be bittensor-sdk",
  );
  assert(
    Array.isArray(snapshot.subnets),
    "native snapshot: subnets must be an array",
  );
  assert(
    snapshot.subnets.length > 0,
    "native snapshot: subnets must not be empty",
  );

  let previousNetuid = -1;
  const netuids = new Set<number>();
  for (const subnet of snapshot.subnets || []) {
    const key = `native:${subnet.netuid}`;
    assert(
      Number.isInteger(subnet.netuid) && subnet.netuid >= 0,
      `${key}: netuid must be a non-negative integer`,
    );
    assert(
      subnet.netuid > previousNetuid,
      `${key}: native subnets must be unique and sorted by netuid`,
    );
    previousNetuid = subnet.netuid;
    netuids.add(subnet.netuid);
    assert(Boolean(subnet.name), `${key}: name is required`);
    assert(
      nativeNameQualities.has(subnet.native_name_quality || "chain"),
      `${key}: invalid native_name_quality`,
    );
    if (subnet.raw_name !== undefined && subnet.raw_name !== null) {
      assert(
        typeof subnet.raw_name === "string",
        `${key}: raw_name must be a string or null`,
      );
    }
    assert(
      typeof subnet.symbol === "string",
      `${key}: symbol must be a string`,
    );
    assert(
      subnet.status === "active",
      `${key}: status must be active in v1 snapshot`,
    );
    assert(subnetTypes.has(subnet.subnet_type), `${key}: invalid subnet_type`);
    assert(
      Number.isInteger(subnet.block) && subnet.block >= 0,
      `${key}: block must be a non-negative integer`,
    );
    assert(
      Number.isInteger(subnet.participant_count) &&
        subnet.participant_count >= 0,
      `${key}: participant_count must be a non-negative integer`,
    );
    assert(
      Number.isInteger(subnet.tempo) && subnet.tempo >= 0,
      `${key}: tempo must be a non-negative integer`,
    );
    assert(
      Number.isInteger(subnet.registered_at_block) &&
        subnet.registered_at_block >= 0,
      `${key}: registered_at_block must be a non-negative integer`,
    );
    assert(
      Number.isInteger(subnet.mechanism_count) && subnet.mechanism_count >= 1,
      `${key}: mechanism_count must be a positive integer`,
    );
  }

  const root = (snapshot.subnets as Row[]).find(
    (subnet) => subnet.netuid === 0,
  );
  assert(
    root?.subnet_type === "root",
    "native snapshot: netuid 0 must be labeled root",
  );
  return netuids;
}

function validateCandidate(
  candidate: Row,
  nativeNetuids: Set<number>,
  providerIds: Set<string>,
): void {
  const key = `candidate:${candidate.id || "unknown"}`;
  assert(candidate.schema_version === 1, `${key}: schema_version must be 1`);
  assert(slugPattern.test(candidate.id || ""), `${key}: invalid id`);
  assert(
    Number.isInteger(candidate.netuid) && candidate.netuid >= 0,
    `${key}: netuid must be a non-negative integer`,
  );
  assert(
    nativeNetuids.has(candidate.netuid),
    `${key}: candidate netuid is not in native snapshot`,
  );
  assert(candidateStates.has(candidate.state), `${key}: invalid state`);
  assert(Boolean(candidate.name), `${key}: name is required`);
  assert(surfaceKinds.has(candidate.kind), `${key}: invalid kind`);
  assert(
    normalizePublicHttpUrl(candidate.url) && !isCredentialedUrl(candidate.url),
    `${key}: url must be a public HTTP(S) URL without credentials`,
  );
  assert(isValidUrl(candidate.source_url), `${key}: source_url must be a URL`);
  if (candidate.source_urls !== undefined) {
    assert(
      Array.isArray(candidate.source_urls),
      `${key}: source_urls must be an array`,
    );
    for (const sourceUrl of candidate.source_urls || []) {
      assert(isValidUrl(sourceUrl), `${key}: source_urls must contain URLs`);
    }
  }
  if (candidate.source_tier !== undefined) {
    assert(
      [
        "native-chain",
        "provider-claimed",
        "third-party-index",
        "community-docs",
      ].includes(candidate.source_tier),
      `${key}: invalid source_tier`,
    );
  }
  if (candidate.confidence !== undefined) {
    assert(
      ["low", "medium", "high"].includes(candidate.confidence),
      `${key}: invalid confidence`,
    );
  }
  if (candidate.verification !== undefined && candidate.verification !== null) {
    validateVerification(`${key}:verification`, candidate.verification);
  }
  assert(
    providerIds.has(candidate.provider),
    `${key}: unknown provider ${candidate.provider}`,
  );
  assert(
    typeof candidate.auth_required === "boolean",
    `${key}: auth_required must be boolean`,
  );
  assert(
    typeof candidate.public_safe === "boolean",
    `${key}: public_safe must be boolean`,
  );
}

function validateReviewDecision(
  decision: Row,
  nativeNetuids: Set<number>,
): void {
  const key = `review:${decision.netuid ?? "unknown"}`;
  assert(
    Number.isInteger(decision.netuid) && decision.netuid >= 0,
    `${key}: netuid must be a non-negative integer`,
  );
  assert(
    nativeNetuids.has(decision.netuid),
    `${key}: netuid is not in native snapshot`,
  );
  assert(slugPattern.test(decision.slug || ""), `${key}: invalid slug`);
  assert(reviewDecisions.has(decision.decision), `${key}: invalid decision`);
  assert(
    typeof decision.reviewed_at === "string",
    `${key}: reviewed_at is required`,
  );
  assert(
    ["low", "medium", "high"].includes(decision.confidence),
    `${key}: invalid confidence`,
  );
  assert(
    Array.isArray(decision.source_urls),
    `${key}: source_urls must be an array`,
  );
  for (const sourceUrl of decision.source_urls || []) {
    assert(isValidUrl(sourceUrl), `${key}: source_urls must contain URLs`);
  }
  assert(
    typeof decision.notes === "string" && decision.notes.length > 0,
    `${key}: notes are required`,
  );
}

function buildExpectedGeneratedSubnet(
  nativeSnapshot: Row,
  overlay: Row | undefined,
  candidateCount: number,
  githubSignals: Map<string, GithubSignalEntry>,
): Row {
  const surfaceCount = overlay?.surfaces?.length || 0;
  const probedSurfaceCount =
    (overlay?.surfaces as Row[] | undefined)?.filter(
      (surface) => surface.probe?.enabled,
    ).length || 0;
  const coverageLevel =
    surfaceCount === 0
      ? "native-only"
      : probedSurfaceCount > 0
        ? "probed"
        : "manifested";
  const nativeSubnet = nativeSnapshot.subnet;
  const slug = overlay?.slug || `sn-${nativeSubnet.netuid}`;
  const nameQuality = nativeNameQuality(nativeSubnet);
  const nativeName =
    typeof nativeSubnet.raw_name === "string"
      ? nativeSubnet.raw_name
      : nativeSubnet.name || null;
  // Same shared derivation the build uses -- this check compares its own
  // recomputation against the build's output, so a second copy of this
  // expression is exactly how the two come to disagree while both look right.
  const displayName = subnetDisplayName(nativeSubnet, overlay?.name);
  const nativeSlug =
    nameQuality === "chain" && nativeName
      ? slugify(nativeName)
      : nativeSubnet.netuid === 0
        ? "root"
        : `sn-${nativeSubnet.netuid}`;

  const categories =
    overlay?.categories ||
    (nativeSubnet.netuid === 0 ? ["root", "system"] : ["native-only"]);
  return {
    block: nativeSubnet.block,
    candidate_count: candidateCount,
    categories,
    // Mirror mergeSubnet's derived domain tags (issue #345) so the per-subnet
    // detail artifact stays reproducible from registry inputs.
    derived_categories: deriveDomainTags({
      description: nativeSubnet.chain_identity?.description,
      additional: nativeSubnet.chain_identity?.additional,
      categories,
    }),
    coverage_level: coverageLevel,
    curation_level:
      overlay?.curation?.level || (overlay ? "candidate-discovered" : "native"),
    dashboard_url: overlay?.dashboard_url || null,
    description:
      cleanDescription(nativeSubnet.chain_identity?.description) ||
      cleanDescription(overlay?.description) ||
      null,
    docs_url: overlay?.docs_url || null,
    gaps: buildSubnetGaps(overlay?.surfaces || [], overlay),
    mechanism_count: nativeSubnet.mechanism_count,
    name: displayName,
    native_name: nativeName,
    native_name_quality: nameQuality,
    native_slug: nativeSlug,
    netuid: nativeSubnet.netuid,
    notes: overlay?.notes || null,
    participant_count: nativeSubnet.participant_count,
    probed_surface_count: probedSurfaceCount,
    provenance: {
      existence: {
        authority: "native-chain",
        captured_at: nativeSnapshot.captured_at,
        method: nativeSnapshot.source.method,
        network: nativeSnapshot.network,
        source_kind: nativeSnapshot.source.kind,
      },
      identity: {
        display_name_source: overlay?.name
          ? "curated-overlay"
          : nameQuality === "chain"
            ? "native-chain"
            : "fallback",
        native_name_quality: nameQuality,
      },
      interface_metadata: overlay
        ? overlay.curation?.level || "curated-overlay"
        : "none",
    },
    lifecycle: subnetLifecycle(nativeSubnet),
    // #8288: mirrors build-artifacts.ts's mergeSubnet exactly -- the raw
    // chain_identity.logo_url is resolved to its first-party cached copy (or
    // null) before the placeholder/overlay backfill, so this reproducibility
    // check compares against what the build actually serves, not the raw
    // third-party URL the build no longer emits.
    logo_url: backfilledIdentityUrl(
      overlay?.logo_url,
      firstPartyLogoUrl(nativeSubnet.chain_identity?.logo_url),
    ),
    registered_at_block: nativeSubnet.registered_at_block,
    slug,
    // Mirror mergeSubnet's display backfill (overlay wins, else chain
    // github_repo, junk-guarded) so the reproducibility check matches.
    source_repo: backfilledIdentityUrl(
      overlay?.source_repo,
      nativeSubnet.chain_identity?.github_repo,
    ),
    // #6639: mirrors mergeSubnet's own githubSignalsForSubnet call exactly.
    ...githubSignalsForSubnet(githubSignals, overlay, nativeSubnet),
    status: nativeSubnet.status,
    subnet_type: nativeSubnet.subnet_type,
    surface_count: surfaceCount,
    symbol: nativeSubnet.symbol,
    tempo: nativeSubnet.tempo,
    website_url: backfilledIdentityUrl(
      overlay?.website_url,
      nativeSubnet.chain_identity?.subnet_url,
    ),
    curation: overlay?.curation || {
      level: overlay ? "candidate-discovered" : "native",
      review_state: "unreviewed",
      reviewed_at: null,
      verified_at: null,
      source_count: 0,
      gap_notes: [],
    },
    // Mirror mergeSubnet's partnership passthrough (#5171) so the per-subnet
    // detail artifact reproducibility check matches the generator.
    partnership: overlay?.partnership || null,
    links: overlay?.links || [],
    // Mirror mergeSubnet's #745 social backfill (overlay wins, else sanitized
    // on-chain `additional`) so the reproducibility check matches the generator.
    social: socialAccounts(
      nativeSubnet.chain_identity?.additional,
      overlay?.social,
    ),
    // Mirror mergeSubnet's overlay-curated support contact.
    contact: subnetContact(overlay?.contact),
  };
}

async function readArtifactJson(relativePath: string): Promise<Row> {
  return readJson(artifactPathForRelative(relativePath));
}

function artifactPath(relativePath: string): string {
  return artifactPathForRelative(relativePath);
}

function artifactPathForRelative(relativePath: string): string {
  const tier = artifactStorageTierForRelativePath(relativePath);
  const r2Path = path.join(repoRoot, R2_STAGING_RELATIVE_ROOT, relativePath);
  if (tier === "r2" && existsSync(r2Path)) {
    return r2Path;
  }
  return path.join(repoRoot, "public/metagraph", relativePath);
}

async function validateR2OnlyArtifactsStayOutOfPublicGit(): Promise<void> {
  const files = await listJsonFilesRecursive(publicMetagraphRoot);
  for (const filePath of files) {
    const relativePath = path
      .relative(publicMetagraphRoot, filePath)
      .replace(/\\/g, "/");
    assert(
      artifactStorageTierForRelativePath(relativePath) !== "r2",
      `${relativePath}: R2-only artifact must be staged under ${R2_STAGING_RELATIVE_ROOT}, not public/metagraph`,
    );
  }
}

// Every field a list route advertises in its `sort` enum must exist on the rows
// that route serves (#9710).
//
// workers/list-query.ts sorts with a FLAT `row[key]` lookup and deliberately
// sinks rows whose value is null/undefined to the end. Those two together mean
// a sort field no row carries is not an error and not a no-op the caller can
// see: every row sinks, the original order survives, `meta.pagination.sort`
// echoes the field back, and the response says it is ranked when it is not. A
// wrong answer that announces itself as the right one.
//
// Four collections were shipping that way when this check was written -- gaps
// (`gap_count`), curation (`curation_level`, reachable only at `curation.level`),
// rpc-endpoints (`layer`/`publication_state`/`pool_eligible`/`score`, emitted by
// the sibling resource artifact but not this one), and health-subnets (`name`,
// fixed at the producer in #9715: the prober received subnet_name on its input
// surface and dropped it before the per-netuid rollup).
//
// WHAT THIS CANNOT SEE. It reads BUILT artifacts, so a collection served from
// KV or computed live is skipped -- /api/v1/health and /api/v1/incidents today.
// tests/artifacts.test.ts asserts that skipped set is exactly those two, so a
// route falling out of coverage fails rather than going quiet; both were
// verified against live responses.
//
// Driven off the contract rather than a hand-kept list, so a collection added
// later is covered the day it is added.
async function validateAdvertisedSortFieldsExist(): Promise<void> {
  const collections = API_QUERY_COLLECTIONS as Record<string, Row>;
  for (const apiRoute of API_ROUTES as Row[]) {
    const collectionName = apiRoute.query_collection as string | null;
    const artifactRelative = String(apiRoute.artifact_path || "").replace(
      /^\/metagraph\//,
      "",
    );
    // A templated artifact path needs a concrete id to read; the same collection
    // is reached through an untemplated sibling route, which this loop covers.
    if (
      !collectionName ||
      !artifactRelative ||
      artifactRelative.includes("{")
    ) {
      continue;
    }
    const collection = collections[collectionName];
    const sortFields = (collection?.sort_fields as string[]) || [];
    if (sortFields.length === 0) continue;

    const artifactFullPath = artifactPathForRelative(artifactRelative);
    // Not every contract artifact is produced by THIS build (some are published
    // by other lanes). Absent is not a failure here -- the freshness gates own
    // that question.
    if (!existsSync(artifactFullPath)) continue;

    const artifact = await readJson(artifactFullPath);
    const rows = artifact[collection.data_key as string];
    if (!Array.isArray(rows) || rows.length === 0) continue;

    const present = new Set<string>();
    for (const row of rows as Row[]) {
      if (row && typeof row === "object" && !Array.isArray(row)) {
        for (const key of Object.keys(row)) present.add(key);
      }
    }
    for (const field of sortFields) {
      assert(
        present.has(field),
        `${apiRoute.path}: sort enum advertises "${field}", but no row in ` +
          `${artifactRelative} carries that key — the sort would silently ` +
          `return the list unordered while meta echoes the field back`,
      );
    }
  }
}

/**
 * How long the on-chain capture may go unrefreshed before this fails (#9748).
 *
 * SIZED ON WHAT ACTUALLY DRIFTS. The capture sat at 54 days once, and by then
 * 82 of 129 subnets disagreed with the live chain -- 28 of them renamed
 * outright, including SN53, which served "EfficientFrontier" for eight weeks
 * while the chain said "engy". Since #9767 the SERVED name follows this file,
 * so its age is no longer a housekeeping matter: a stale capture is wrong
 * output.
 *
 * 21 days is comfortably under the point where that many renames accumulate
 * and comfortably over any normal gap between refreshes.
 */
const NATIVE_CAPTURE_MAX_AGE_DAYS = 21;

/**
 * Fails rather than warns, and can be cleared with one command.
 *
 * A warning is what this had before -- nothing -- and 54 days is what nothing
 * bought. The producer is `npm run sync:subnets`, run by a person, so the
 * failure names it: a gate you clear with one command is a reminder with
 * teeth, not a blocker. It starts green because #9761 refreshed the capture.
 *
 * Deterministic apart from the clock, which is the one thing it is measuring.
 */
function validateNativeCaptureFreshness(nativeSnapshot: Row): void {
  const capturedAt = Date.parse(String(nativeSnapshot.captured_at ?? ""));
  if (!Number.isFinite(capturedAt)) {
    errors.push(
      `registry/native/finney-subnets.json: captured_at is missing or unparseable ("${nativeSnapshot.captured_at}") — the freshness of the chain capture cannot be established, and since #9767 the served subnet name follows it`,
    );
    return;
  }
  const ageDays = Math.floor((Date.now() - capturedAt) / 86_400_000);
  if (ageDays > NATIVE_CAPTURE_MAX_AGE_DAYS) {
    errors.push(
      `registry/native/finney-subnets.json is ${ageDays} days old (limit ${NATIVE_CAPTURE_MAX_AGE_DAYS}). Since #9767 the served subnet name follows this capture, so a stale one is wrong output, not just old data — at 54 days, 82 of 129 subnets disagreed with the live chain and 28 had been renamed. Refresh it with \`npm run sync:subnets\`.`,
    );
  }
}

async function validateGeneratedArtifacts(
  nativeSnapshot: Row,
  overlays: Row[],
  candidates: Row[],
): Promise<void> {
  await validateR2OnlyArtifactsStayOutOfPublicGit();
  await validateAdvertisedSortFieldsExist();
  validateNativeCaptureFreshness(nativeSnapshot);

  const providersArtifact = await readArtifactJson("providers.json");
  const subnetsArtifact = await readArtifactJson("subnets.json");
  const profilesArtifact = await readArtifactJson("profiles.json");
  const surfacesArtifact = await readArtifactJson("surfaces.json");
  const candidatesArtifact = await readArtifactJson("candidates.json");
  const curationArtifact = await readArtifactJson("curation.json");
  const gapsArtifact = await readArtifactJson("gaps.json");
  const reviewQueueArtifact = await readArtifactJson("review-queue.json");
  const verificationArtifact = await readArtifactJson(
    "verification/latest.json",
  );
  const coverageArtifact = await readArtifactJson("coverage.json");
  const contractsArtifact = await readArtifactJson("contracts.json");
  const apiIndexArtifact = await readArtifactJson("api-index.json");
  const changelogArtifact = await readArtifactJson("changelog.json");
  const searchArtifact = await readArtifactJson("search.json");
  const freshnessArtifact = await readArtifactJson("freshness.json");
  const sourceHealthArtifact = await readArtifactJson("source-health.json");
  const sourceSnapshotsArtifact = await readArtifactJson(
    "source-snapshots.json",
  );
  const evidenceLedgerArtifact = await readArtifactJson("evidence-ledger.json");
  const rpcEndpointsArtifact = await readArtifactJson("rpc-endpoints.json");
  const endpointsArtifact = await readArtifactJson("endpoints.json");
  const endpointPoolsArtifact = await readArtifactJson("rpc/pools.json");
  const r2ManifestArtifact = await readArtifactJson("r2-manifest.json");
  const schemaDriftArtifact = await readArtifactJson("schema-drift.json");
  const schemaIndexArtifact = await readArtifactJson("schemas/index.json");
  const reviewCurationArtifact = await readArtifactJson("review/curation.json");
  const reviewGapPrioritiesArtifact = await readArtifactJson(
    "review/gap-priorities.json",
  );
  const reviewAdapterCandidatesArtifact = await readArtifactJson(
    "review/adapter-candidates.json",
  );
  const reviewDecisionsArtifact = await readArtifactJson(
    "review/maintainer-decisions.json",
  );

  for (const [artifactName, artifact] of [
    ["public candidates", candidatesArtifact],
    ["public review queue", reviewQueueArtifact],
    ["public verification", verificationArtifact],
  ] as [string, Row][]) {
    validatePublicSafeJson(artifact, [artifactName]);
  }

  const nativeNetuids = (nativeSnapshot.subnets as Row[]).map(
    (subnet) => subnet.netuid,
  );
  const generatedNetuids = (subnetsArtifact.subnets as Row[]).map(
    (subnet) => subnet.netuid,
  );
  assert(
    JSON.stringify(generatedNetuids) === JSON.stringify(nativeNetuids),
    "generated subnets.json must have count/key parity with native snapshot",
  );

  const overlayByNetuid = new Map(
    overlays.map((overlay) => [overlay.netuid, overlay]),
  );
  const candidateIds = new Set(candidates.map((candidate) => candidate.id));
  const activeNetuids = new Set(nativeNetuids);
  const activeOverlays = overlays.filter((overlay) =>
    activeNetuids.has(overlay.netuid),
  );
  // #1006: mirror the build's per-surface freshness stamp (last_verified_at is
  // added inside flattenSurfaces; `stale` is computed against the same committed
  // captured_at) so the per-subnet detail artifact stays reproducible.
  // #8689: same probe evidence the build uses, via the same loader.
  const surfaceProbeEvidence = await loadSurfaceProbeEvidence();
  // Same map, same source, same third argument as the build (#9909): this
  // check compares its own output against the build's, so a different
  // subnet_name here would fail artifact parity rather than catch anything.
  const nativeByNetuid = new Map(
    (nativeSnapshot.subnets as Row[]).map((nativeSubnet) => [
      nativeSubnet.netuid,
      nativeSubnet,
    ]),
  );
  // Same store, same loader, same fourth argument as the build (#9914) — this
  // check compares its own output against the build's, so a different dead-link
  // set here would fail artifact parity rather than catch anything.
  const deadLinks = deadLinkUrls(await loadLinkStatusRecords());
  const surfaces = withSurfaceFreshness(
    flattenSurfaces(
      activeOverlays,
      surfaceProbeEvidence,
      nativeByNetuid,
      deadLinks,
    ),
    Date.parse(nativeSnapshot.captured_at),
  );
  // #1002: mirror the build's candidate ↔ curated-surface dedup. A candidate
  // sharing a curated surface's registrySurfaceKey is already promoted, so the
  // per-subnet detail artifact counts/lists only the non-superseded candidates.
  const curatedSurfaceIdByRegistryKey = new Map(
    surfaces.map((surface) => [registrySurfaceKey(surface), surface.id]),
  );
  const activeCandidatesByNetuid = Map.groupBy(
    candidates.filter(
      (candidate) =>
        !curatedSurfaceIdByRegistryKey.has(registrySurfaceKey(candidate)),
    ),
    (candidate) => candidate.netuid,
  );
  const endpointsByNetuid = Map.groupBy(
    (endpointsArtifact.endpoints as Row[] | undefined) || [],
    (endpoint) => endpoint.netuid,
  );
  // Group surfaces by netuid once (mirrors activeCandidatesByNetuid /
  // endpointsByNetuid above) instead of re-filtering the full flat list every
  // subnet iteration — the lone O(netuids x surfaces) scan among pre-grouped
  // reads (#2097). Map.groupBy preserves order, so the byte-equality assertion
  // below holds; the `|| []` fallback covers zero-surface overlays.
  const surfacesByNetuid = Map.groupBy(surfaces, (surface) => surface.netuid);
  // #6639: mirrors the build's own committed-signals load (mergeSubnet in
  // build-artifacts.ts) so the reproducibility check matches.
  const githubSignals = await loadGithubSignals();
  const expectedSubnetsByNetuid = new Map(
    (nativeSnapshot.subnets as Row[]).map((nativeSubnet) => [
      nativeSubnet.netuid,
      buildExpectedGeneratedSubnet(
        {
          captured_at: nativeSnapshot.captured_at,
          network: nativeSnapshot.network,
          source: nativeSnapshot.source,
          subnet: nativeSubnet,
        },
        overlayByNetuid.get(nativeSubnet.netuid),
        activeCandidatesByNetuid.get(nativeSubnet.netuid)?.length || 0,
        githubSignals,
      ),
    ]),
  );

  for (const subnet of subnetsArtifact.subnets) {
    assert(
      coverageLevels.has(subnet.coverage_level),
      `generated:${subnet.netuid}: invalid coverage_level`,
    );
    assert(
      subnet.coverage_level !== "native-only",
      `generated:${subnet.netuid}: active subnet must be curated`,
    );
    const detailPath = artifactPath(`subnets/${subnet.netuid}.json`);
    try {
      const detailArtifact = await readJson(detailPath);
      const subnetCandidates =
        activeCandidatesByNetuid.get(subnet.netuid) || [];
      const subnetSurfaces = surfacesByNetuid.get(subnet.netuid) || [];
      const subnetEndpoints = endpointsByNetuid.get(subnet.netuid) || [];
      const expectedDetailArtifact = {
        schema_version: 1,
        generated_at: subnetsArtifact.generated_at,
        subnet: expectedSubnetsByNetuid.get(subnet.netuid),
        candidate_surfaces: subnetCandidates,
        candidates: subnetCandidates,
        endpoints: subnetEndpoints,
        gaps: expectedSubnetsByNetuid.get(subnet.netuid)?.gaps,
        surfaces: subnetSurfaces,
        verified_surfaces: subnetSurfaces,
      };
      assert(
        stableStringify(detailArtifact) ===
          stableStringify(expectedDetailArtifact),
        `generated:${subnet.netuid}: per-subnet detail artifact is not reproducible from registry inputs`,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        assert(
          false,
          `generated:${subnet.netuid}: missing per-subnet detail artifact`,
        );
        continue;
      }
      throw error;
    }
  }

  // --- Flywheel-preservation invariant (#343) -------------------------------
  // completeness_score / missing_* must derive ONLY from curated signals — the
  // curated `primary_links` and verified surface kinds — never from chain-derived
  // / backfilled passthrough fields. Otherwise auto-enrichment would silently
  // satisfy gaps and drain the SN74 curation queue (gaps are the product). This
  // gates Wave 4 enrichment: (a) re-derive `missing_required` from the profile's
  // curated inputs and assert it matches, so no hidden field can feed it; and
  // (b) assert chain-backfilled index links (display-only) never satisfy
  // completeness. See ADR 0003 / docs/integration-readiness.md.
  const indexByNetuid = new Map(
    (subnetsArtifact.subnets as Row[]).map((subnet) => [subnet.netuid, subnet]),
  );
  const REQUIRED_IDENTITY = [
    ["source-repo", "source_repo"],
    ["website", "website_url"],
  ];
  for (const profile of profilesArtifact.profiles) {
    const links = profile.primary_links || {};
    const supported = new Set(profile.supported_interface_kinds || []);
    const expectedMissingRequired = REQUIRED_IDENTITY.filter(
      ([kind, linkField]) => !(links[linkField] || supported.has(kind)),
    ).map(([kind]) => kind);
    assert(
      stableStringify([...(profile.missing_required || [])].sort()) ===
        stableStringify(expectedMissingRequired.sort()),
      `flywheel:${profile.netuid}: missing_required is not reproducible from curated inputs — a derived/passthrough field may be feeding completeness`,
    );
    const indexEntry = indexByNetuid.get(profile.netuid);
    for (const [kind, linkField] of REQUIRED_IDENTITY) {
      if (indexEntry?.[linkField] && !links[linkField]) {
        assert(
          (profile.missing_required || []).includes(kind),
          `flywheel:${profile.netuid}: chain-backfilled ${linkField} must not satisfy completeness (it must stay in missing_required)`,
        );
      }
    }
  }

  const curatedNetuids = new Set(overlays.map((overlay) => overlay.netuid));
  const surfaceNetuids = new Set(
    (surfacesArtifact.surfaces as Row[]).map((surface) => surface.netuid),
  );
  for (const netuid of surfaceNetuids) {
    assert(
      curatedNetuids.has(netuid),
      `generated surfaces: surface exists for non-curated netuid ${netuid}`,
    );
  }

  assert(
    coverageArtifact.native_only_count === 0,
    "coverage: native_only_count must be 0",
  );
  // The committed coverage.json is an inert cold-start seed (ADR 0006) that
  // legitimately drifts from live source as candidate PRs merge — the data publish
  // advances R2 or the store, not the committed copy. These committed-vs-fresh count-parity
  // checks are a post-build freshness guarantee (CI builds before validating, and
  // pipeline:refresh rebuilds), so they are meaningless against the stale seed in
  // a no-build context. METAGRAPH_ALLOW_SEED_DRIFT lets the no-build test suite
  // validate structure without them; CI/pipeline never set it, so freshness stays
  // enforced where the artifacts are actually fresh.
  if (process.env.METAGRAPH_ALLOW_SEED_DRIFT !== "1") {
    assert(
      coverageArtifact.chain_subnet_count === nativeSnapshot.subnets.length,
      "coverage: chain_subnet_count mismatch",
    );
    assert(
      coverageArtifact.curated_overlay_count === nativeSnapshot.subnets.length,
      "coverage: curated_overlay_count mismatch",
    );
    assert(
      coverageArtifact.surface_count === surfacesArtifact.surfaces.length,
      "coverage: surface_count mismatch",
    );
    assert(
      coverageArtifact.candidate_count === candidates.length,
      "coverage: candidate_count mismatch",
    );
  }
  assert(
    candidatesArtifact.candidates.length === candidates.length,
    "candidates artifact: count mismatch",
  );

  // #9909: a build that discarded the committed schema index lost every
  // captured schema in it -- get_api_schema, the agent catalog and
  // operational-surfaces' schema_source all go empty, and until now that
  // happened with nothing in the build log anyone had to act on.
  //
  // The control lives HERE rather than in the build because the fallback is a
  // security property: a committed index that cannot be trusted must not be
  // reused, and tests/artifacts-build-schema.test.ts models an attacker forging
  // one. Throwing there would let a tampered file deny the whole pipeline. So
  // the build degrades and records what it lost, and CI -- which a hostile file
  // cannot reach -- refuses to pass on it.
  const buildSummary = await readArtifactJson("build-summary.json");
  const discard = buildSummary?.schema_index_discard as Row | null | undefined;
  assert(
    !discard || (discard.dropped_captured as number) === 0,
    `the build discarded the committed schema index, dropping ${discard?.dropped_captured} captured schema(s): ${discard?.reason}. ` +
      "Re-run the schema capture so the committed index matches the current surfaces.",
  );

  // #9909: every SERVED display name must be the one subnetDisplayName resolves.
  //
  // This is an OUTCOME check, not a code check, and deliberately so. The same
  // mistake -- a display name taken raw instead of resolved -- has now been made
  // in three independent places: flattenSurfaces stamped the overlay name (so
  // /api/v1/health and /api/v1/subnets disagreed on 26 subnets), the schema
  // index's forgery guard compared one (so a rename discarded all 227 captured
  // schemas), and the candidate index took `nativeSubnet.name` verbatim (so 51
  // candidates were served as "deprecated" / "pending..." / "Parked" /
  // "Unknown"). Fixing three call sites does not stop a fourth being written.
  //
  // Asserting the ARTIFACT closes the class: any future path that skips the
  // resolver fails here regardless of how it is written. It also catches the two
  // failure modes together -- a raw chain placeholder leaking through, and a
  // stale pre-rename label -- because both are simply "not what the resolver
  // returns".
  const expectedDisplayName = new Map<unknown, string>(
    (nativeSnapshot.subnets as Row[]).map((native) => [
      native.netuid,
      subnetDisplayName(native, overlayByNetuid.get(native.netuid)?.name),
    ]),
  );
  const displayNameDrift: string[] = [];
  const checkDisplayName = (owner: string, netuid: unknown, value: unknown) => {
    const expected = expectedDisplayName.get(netuid);
    if (expected === undefined || value === expected) return;
    displayNameDrift.push(
      `${owner} (netuid ${netuid}): serves ${JSON.stringify(value)}, resolver says ${JSON.stringify(expected)}`,
    );
  };
  for (const surface of surfaces) {
    checkDisplayName(
      `surface ${surface.id}`,
      surface.netuid,
      surface.subnet_name,
    );
  }
  for (const candidate of candidatesArtifact.candidates as Row[]) {
    checkDisplayName(
      `candidate ${candidate.id}`,
      candidate.netuid,
      candidate.subnet_name,
    );
  }
  // #9912: an unreachable repo may not also publish activity metrics.
  //
  // Same class as the display-name gate above -- a served claim the source
  // contradicts -- and the same reasoning for gating the OUTCOME rather than
  // the call sites. We published `github_stars: 43` and a push "3 days ago" for
  // AffineFoundation/affine-cortex while it returned 404 from api.github.com,
  // and `github_unreachable: false` with every metric null for
  // tensorclaw/tensorclaw, which also 404s. Both are "the numbers and the
  // verdict disagree", so assert they cannot.
  const githubClaimDrift: string[] = [];
  for (const subnet of subnets) {
    if (!subnet.github_unreachable) continue;
    const claimed = [
      "github_stars",
      "github_last_push_at",
      "github_commits_weekly",
      "github_languages",
      "github_releases",
    ].filter((field) => (subnet as Row)[field] != null);
    if (claimed.length > 0) {
      githubClaimDrift.push(
        `${subnet.slug} (netuid ${subnet.netuid}): github_unreachable but still serves ${claimed.join(", ")}`,
      );
    }
  }
  assert(
    githubClaimDrift.length === 0,
    `an unreachable GitHub repo must not publish activity metrics (${githubClaimDrift.length}):\n  ${githubClaimDrift.slice(0, 12).join("\n  ")}`,
  );

  // #9917: every logo URL we SERVE must resolve to a file we ship.
  //
  // Two populations, one invariant. 75 chain-identity logos are re-hosted under
  // /logos/cache/<sha>.png and indexed by registry/generated/logo-cache.json;
  // ~101 curated logos live at /logos/<name>.png and are cited directly by
  // provider and subnet records. Both are OUR OWN static assets, which is
  // exactly why the daily link lane does not fetch them
  // (src/link-status-core.ts): a filesystem check is free, runs on every build
  // rather than once a night, and blames the commit that dropped the file
  // instead of a 3am 404. This gate is what makes that trade sound -- without
  // it the self-hosted subset would simply go unchecked.
  //
  // Skipped entirely when the tree ships no logo directory. tests/helpers/
  // repo-sandbox.ts copies only the DATA directories (registry/, public/) and
  // deliberately not apps/, so a data-only tree asserts nothing about UI
  // assets; reading "apps/ui is absent" as "every logo was deleted" would fail
  // every sandboxed run for a reason that has nothing to do with the registry.
  // CI's own `npm run validate` runs against the full checkout, where the
  // directory exists and the gate is live.
  const logoPublicRoot = path.join(repoRoot, "apps/ui/public");
  const missingLogos: string[] = [];
  const logoCache = existsSync(path.join(logoPublicRoot, "logos"))
    ? ((await readJson(
        path.join(repoRoot, "registry/generated/logo-cache.json"),
      ).catch(() => null)) as Row | null)
    : null;
  // resolveWithinRoot, not path.join: both these paths come from
  // CONTRIBUTOR-SUBMITTED registry files, and path.join normalizes `..` away
  // instead of rejecting it. A logo_url of ".../logos/../../../etc/passwd"
  // would otherwise turn this existence check into an arbitrary-path probe on
  // the build machine. A path that escapes is reported as missing -- it is not
  // a file we ship, which is exactly what the gate asserts.
  for (const entry of (logoCache?.entries as Row[]) || []) {
    const cachedPath = String(entry.cached_path || "");
    if (!cachedPath) continue;
    const resolved = resolveWithinRoot(logoPublicRoot, cachedPath);
    if (!resolved || !existsSync(resolved)) {
      missingLogos.push(
        `${cachedPath} (logo-cache.json, for ${entry.source_url})`,
      );
    }
  }
  const citedLogos = new Map<string, string[]>();
  const citeLogo = (value: unknown, by: string) => {
    if (typeof value !== "string") return;
    const match = /^https:\/\/metagraph\.sh(\/logos\/[^?#]+)/.exec(value);
    if (!match) return;
    const list = citedLogos.get(match[1]) || [];
    list.push(by);
    citedLogos.set(match[1], list);
  };
  if (existsSync(path.join(logoPublicRoot, "logos"))) {
    for (const provider of (providersArtifact.providers as Row[]) || []) {
      citeLogo(provider.logo_url, `provider ${provider.slug}`);
    }
    for (const subnet of (subnetsArtifact.subnets as Row[]) || []) {
      citeLogo(subnet.logo_url, `subnet ${subnet.slug}`);
    }
  }
  for (const [logoPath, citedBy] of citedLogos) {
    const resolved = resolveWithinRoot(logoPublicRoot, logoPath);
    if (!resolved || !existsSync(resolved)) {
      missingLogos.push(
        `${logoPath} (cited by ${citedBy.slice(0, 3).join(", ")})`,
      );
    }
  }
  assert(
    missingLogos.length === 0,
    `served logo URLs must resolve to a shipped file (${missingLogos.length}):\n  ${missingLogos.slice(0, 12).join("\n  ")}`,
  );

  assert(
    displayNameDrift.length === 0,
    `served display names must come from subnetDisplayName (${displayNameDrift.length}):\n  ${displayNameDrift.slice(0, 12).join("\n  ")}`,
  );
  assert(
    curationArtifact.curation.length === nativeSnapshot.subnets.length,
    "curation artifact: count mismatch",
  );
  assert(
    gapsArtifact.gaps.length === nativeSnapshot.subnets.length,
    "gaps artifact: count mismatch",
  );
  assert(
    verificationArtifact.candidate_count ===
      verificationArtifact.results.length,
    "verification artifact: candidate_count must match full result count",
  );
  assert(
    verificationArtifact.results.length <= candidates.length,
    "verification artifact: full result count cannot exceed candidates",
  );
  for (const result of verificationArtifact.results) {
    assert(
      candidateIds.has(result.candidate_id),
      `verification artifact: unknown candidate ${result.candidate_id}`,
    );
  }
  assert(
    reviewQueueArtifact.count === reviewQueueArtifact.candidates.length,
    "review queue artifact: count must match candidates length",
  );
  assert(
    contractsArtifact.contract_version,
    "contracts artifact: contract_version is required",
  );
  const typeDefinitionsStat = await fs
    .stat(path.join(repoRoot, "public/metagraph/types.d.ts"))
    .catch((error) => {
      if (error.code === "ENOENT") {
        return null;
      }
      throw error;
    });
  assert(
    typeDefinitionsStat?.isFile(),
    "type definitions artifact: public/metagraph/types.d.ts is required",
  );
  assert(
    contractsArtifact.primary_domain === "api.metagraph.sh",
    "contracts artifact: primary_domain must be api.metagraph.sh",
  );
  assert(
    contractsArtifact.status_domain === null,
    "contracts artifact: status_domain must remain null for v1",
  );
  assert(
    Array.isArray(contractsArtifact.artifacts),
    "contracts artifact: artifacts must be an array",
  );
  assert(
    (contractsArtifact.artifacts as Row[]).every((artifact) =>
      String(artifact.path || "").startsWith("/metagraph/"),
    ),
    "contracts artifact: all artifact paths must stay under /metagraph",
  );
  assert(
    new Set(
      (contractsArtifact.artifacts as Row[]).map((artifact) => artifact.id),
    ).size === contractsArtifact.artifacts.length,
    "contracts artifact: artifact ids must be unique",
  );
  for (const expectedArtifact of [
    "changelog",
    "source-snapshots",
    "surface-aliases",
    "rpc-pools",
    "r2-manifest",
    "type-definitions",
  ]) {
    assert(
      (contractsArtifact.artifacts as Row[]).some(
        (artifact) => artifact.id === expectedArtifact,
      ),
      `contracts artifact: missing ${expectedArtifact}`,
    );
  }
  assert(
    apiIndexArtifact.primary_domain === "api.metagraph.sh",
    "api index: primary_domain must be api.metagraph.sh",
  );
  assert(
    Array.isArray(apiIndexArtifact.routes),
    "api index: routes must be an array",
  );
  assert(
    (apiIndexArtifact.routes as Row[]).every(
      (route) =>
        route.path === "/api/v1" ||
        String(route.path || "").startsWith("/api/v1/"),
    ),
    "api index: routes must stay under /api/v1",
  );
  for (const expectedRoute of [
    "/api/v1/changelog",
    "/api/v1/source-snapshots",
    "/api/v1/contracts",
    "/api/v1/openapi.json",
    "/api/v1/build",
  ]) {
    assert(
      (apiIndexArtifact.routes as Row[]).some(
        (route) => route.path === expectedRoute,
      ),
      `api index: missing ${expectedRoute}`,
    );
  }
  assert(changelogArtifact.summary, "changelog: summary is required");
  assert(changelogArtifact.subnets, "changelog: subnet diff is required");
  assert(
    searchArtifact.document_count === searchArtifact.documents.length,
    "search: document_count mismatch",
  );
  assert(
    freshnessArtifact.summary?.native_snapshot_captured_at ===
      nativeSnapshot.captured_at,
    "freshness: native snapshot timestamp mismatch",
  );
  assert(
    freshnessArtifact.summary?.native_data_as_of === nativeSnapshot.captured_at,
    "freshness: native_data_as_of mismatch",
  );
  const candidateVerificationFreshness = (
    freshnessArtifact.sources as Row[]
  ).find((source) => source.id === "candidate-verification");
  assert(
    freshnessArtifact.summary?.verification_as_of ===
      candidateVerificationFreshness?.as_of,
    "freshness: verification_as_of mismatch",
  );
  assert(
    freshnessArtifact.summary?.blocking_source_count ===
      (freshnessArtifact.sources as Row[]).filter(
        (source) => source.stale_behavior === "block",
      ).length,
    "freshness: blocking source count mismatch",
  );
  assert(
    freshnessArtifact.summary?.missing_blocking_source_count ===
      (freshnessArtifact.sources as Row[]).filter(
        (source) =>
          source.stale_behavior === "block" && source.status === "missing",
      ).length,
    "freshness: missing blocking source count mismatch",
  );
  for (const source of freshnessArtifact.sources) {
    assert(
      source.as_of === source.timestamp,
      `freshness:${source.id}: as_of and timestamp must match`,
    );
    assert(
      ["block", "warn"].includes(source.stale_behavior),
      `freshness:${source.id}: stale_behavior is invalid`,
    );
    assert(
      source.stale_behavior === "block" ||
        source.required_for_publish === false,
      `freshness:${source.id}: warning sources cannot be required for publish`,
    );
  }
  if (requiresFreshness()) {
    validateFreshnessForPublish(freshnessArtifact);
  }
  assert(
    sourceHealthArtifact.summary?.provider_count ===
      providersArtifact.providers.length,
    "source health: provider count mismatch",
  );
  assert(
    sourceSnapshotsArtifact.summary?.source_count ===
      sourceSnapshotsArtifact.sources.length,
    "source snapshots: source_count mismatch",
  );
  assert(
    (sourceSnapshotsArtifact.sources as Row[]).some(
      (source) =>
        source.id === "native-subnets" &&
        source.record_count === nativeSnapshot.subnets.length,
    ),
    "source snapshots: missing native subnet source",
  );
  assert(
    evidenceLedgerArtifact.summary?.claim_count ===
      evidenceLedgerArtifact.claims.length,
    "evidence ledger: claim count mismatch",
  );
  // Operational health is live-only (served from KV and the store, no static artifact), so
  // there is no longer a committed health/latest|summary to validate here.
  assert(
    rpcEndpointsArtifact.endpoints.length ===
      (surfacesArtifact.surfaces as Row[]).filter((surface) =>
        ["subtensor-rpc", "subtensor-wss"].includes(surface.kind),
      ).length,
    "rpc endpoints artifact: endpoint count mismatch",
  );
  assert(
    (rpcEndpointsArtifact.endpoints as Row[]).every(
      (endpoint) => endpoint.netuid === 0,
    ),
    "rpc endpoints artifact: base-layer RPC endpoints must be rooted at netuid 0",
  );
  assert(
    Array.isArray(endpointPoolsArtifact.pools),
    "endpoint pools: pools must be an array",
  );
  assert(
    endpointPoolsArtifact.disabled_proxy_contract?.enabled === false,
    "endpoint pools: read-only proxy contract must remain disabled by default",
  );
  assert(
    r2ManifestArtifact.artifact_count === r2ManifestArtifact.artifacts.length,
    "R2 manifest: compact artifact count mismatch",
  );
  assert(
    (r2ManifestArtifact.full_artifact_count ||
      r2ManifestArtifact.artifact_count) >= r2ManifestArtifact.artifact_count,
    "R2 manifest: full artifact count must include compact artifacts",
  );
  assert(
    r2ManifestArtifact.bucket_binding === "METAGRAPH_ARCHIVE",
    "R2 manifest: unexpected bucket binding",
  );
  // changelog.json moved to R2-only (#1003): it's uploaded with the other
  // r2-tier artifacts via the FULL manifest and intentionally excluded from the
  // compact (committed cold-start) manifest, which only carries dual-tier paths.
  assert(
    !(r2ManifestArtifact.artifacts as Row[]).some(
      (artifact) => artifact.path === "/metagraph/changelog.json",
    ),
    "R2 manifest (compact): changelog is r2-tier and must be excluded",
  );
  assert(
    r2ManifestArtifact.required_artifact_paths?.includes(
      "/metagraph/source-snapshots.json",
    ) ||
      (r2ManifestArtifact.artifacts as Row[]).some(
        (artifact) => artifact.path === "/metagraph/source-snapshots.json",
      ),
    "R2 manifest: source snapshots must be uploaded",
  );
  assert(
    r2ManifestArtifact.required_artifact_paths?.includes(
      "/metagraph/types.d.ts",
    ) ||
      (r2ManifestArtifact.artifacts as Row[]).some(
        (artifact) =>
          artifact.path === "/metagraph/types.d.ts" &&
          artifact.content_type === "text/plain; charset=utf-8",
      ),
    "R2 manifest: generated type definitions must be uploaded",
  );
  assert(
    (schemaDriftArtifact.openapi_surface_count ??
      schemaDriftArtifact.summary?.surface_count) ===
      (surfacesArtifact.surfaces as Row[]).filter(
        (surface) => surface.kind === "openapi",
      ).length,
    "schema drift: OpenAPI surface count mismatch",
  );
  assert(
    Array.isArray(schemaIndexArtifact.schemas),
    "schema index: schemas must be an array",
  );
  assert(
    reviewCurationArtifact.summary?.subnet_count ===
      nativeSnapshot.subnets.length,
    "review curation: subnet count mismatch",
  );
  assert(
    reviewGapPrioritiesArtifact.priorities.length ===
      nativeSnapshot.subnets.length,
    "review gap priorities: subnet count mismatch",
  );
  assert(
    Array.isArray(reviewAdapterCandidatesArtifact.candidates),
    "review adapter candidates: candidates must be an array",
  );
  assert(
    Array.isArray(reviewDecisionsArtifact.decisions),
    "review decisions: decisions must be an array",
  );

  for (const netuid of nativeNetuids) {
    // Per-subnet health is live-only; only the badge fallback artifact is
    // committed/published.
    try {
      await fs.access(artifactPathForRelative(`health/badges/${netuid}.json`));
    } catch {
      assert(false, `health/badges/${netuid}.json: missing badge artifact`);
    }
  }

  // Presence guard only — that each canonical schema contract is on disk. It is
  // NOT the enforcement of these schemas: their real data-validation lives in
  // scripts/validate-schemas.ts, which ajv-compiles each and validates real
  // provider/subnet/candidate records and (since #5551) the generated public
  // artifacts against public-artifacts.schema.json's own `$defs`. Previously the
  // existence check below was the SOLE signal that public-artifacts.schema.json
  // was "enforced", which it never was against real data (#5551).
  for (const schemaPath of [
    "schemas/provider.schema.json",
    "schemas/subnet-manifest.schema.json",
    "schemas/candidate-surface.schema.json",
    "schemas/public-artifacts.schema.json",
  ]) {
    try {
      await fs.access(path.join(repoRoot, schemaPath));
    } catch {
      assert(false, `${schemaPath}: missing JSON schema contract`);
    }
  }
}

function requiresFreshness(): boolean {
  if (process.env.METAGRAPH_REQUIRE_FRESHNESS === "1") {
    return true;
  }
  return (
    process.env.GITHUB_ACTIONS === "true" &&
    process.env.GITHUB_WORKFLOW === "Publish Cloudflare Backend" &&
    process.env.GITHUB_REF === "refs/heads/main"
  );
}

function validateFreshnessForPublish(freshnessArtifact: Row): void {
  const now = Date.now();
  const failures: string[] = [];
  for (const source of (freshnessArtifact.sources as Row[]).filter(
    (entry) => entry.stale_behavior === "block",
  )) {
    if (source.status === "missing" || !source.as_of) {
      failures.push(`${source.id} is missing`);
      continue;
    }
    if (!["captured", "current"].includes(source.status)) {
      failures.push(`${source.id} status is ${source.status}`);
      continue;
    }
    const observedAt = Date.parse(source.as_of);
    if (!Number.isFinite(observedAt)) {
      failures.push(`${source.id} has invalid as_of timestamp`);
      continue;
    }
    if (observedAt > now) {
      failures.push(`${source.id} as_of timestamp is in the future`);
      continue;
    }
    const ageHours = (now - observedAt) / 3_600_000;
    if (ageHours > source.stale_after_hours) {
      failures.push(
        `${source.id} is stale (${ageHours.toFixed(1)}h > ${source.stale_after_hours}h)`,
      );
    }
  }

  assert(
    failures.length === 0,
    `freshness: publish requires fresh blocking sources: ${failures.join("; ")}`,
  );
}

const providers = (await loadProviders()) as Row[];
const subnets = (await loadSubnets()) as Row[];
const nativeSnapshot = (await loadNativeSnapshot()) as Row;
const candidates = (await loadCandidates()) as Row[];
const reviewDecisionsDocument = await readJson(
  path.join(repoRoot, "registry/reviews/maintainer-reviewed.json"),
);
const verificationDocument = await loadVerification({ preferDetailed: false });
validatePublicSafeJson(verificationDocument, ["registry verification"]);
const providerIds = new Set<string>();
const netuids = new Set<number>();
const slugs = new Set<string>();
const surfaceIds = new Set<string>();
const surfaceLocators = new Set<string>();
const nativeNetuids = validateNativeSnapshot(nativeSnapshot);
const nativeByNetuidForReview = new Map<unknown, Row>(
  ((nativeSnapshot.subnets as Row[] | undefined) || []).map((s) => [
    s.netuid,
    s,
  ]),
);
// A curated manifest reviewed before its own registration (or tenure) began
// describes an earlier team: restamp it to that team's registration, or
// re-review it for the current one.
for (const subnet of subnets) {
  if (
    !overlayDescribesRegistration(
      subnet,
      nativeByNetuidForReview.get(subnet.netuid),
    )
  )
    continue;
  const start = reviewPredatesTenure(subnet, nativeSnapshot);
  assert(
    start === null,
    `netuid ${subnet.netuid} (${subnet.slug}): reviewed ${String((subnet.curation as Row | undefined)?.reviewed_at).slice(0, 10)}, before the tenure it is bound to began (block ${tenureStart(subnet)}, about ${start?.slice(0, 10)}); it describes an earlier team -- restamp it to that team's registration or re-review it`,
  );
}
const registryVerificationEvidence = {
  byCandidateId: new Map<string, Row>(
    ((verificationDocument.results as Row[] | undefined) || [])
      .filter((result) => result.candidate_id)
      .map((result) => [result.candidate_id, result]),
  ),
  byLocator: new Map<string, Row>(
    ((verificationDocument.results as Row[] | undefined) || [])
      .filter((result) => result.url)
      .map((result) => [registrySurfaceKey(result), result]),
  ),
};
const candidateIds = new Set<string>();
const candidateLocators = new Set<string>();

// Guard the single-file naming convention itself: registry/subnets/<slug>.json's
// filename must equal slugify(name), falling back to sn-<netuid> ONLY when the
// name doesn't produce a usable slug (scripts/subnet-new.ts's exact rule). Two
// independent code paths (an old ad-hoc taostats-enrich pass, and a bug in
// scripts/promote-reviewed.ts's local safeSlug()) both drifted into naming new
// files sn-<netuid>.json even when the subnet had a perfectly good name — this
// fails closed so a filename mismatch can never silently recur (registry/subnets/
// generated/** is machine-owned and intentionally sn-<netuid>-only; excluded by
// only listing the top-level directory, not recursing into it).
const manualOverlayFiles = await listJsonFiles(
  path.join(repoRoot, "registry/subnets"),
);
for (const filePath of manualOverlayFiles) {
  const doc = await readJson(filePath);
  const actualSlug = path.basename(filePath, ".json");
  const expectedSlug = slugify(doc.name) || `sn-${doc.netuid}`;
  assert(
    actualSlug === expectedSlug,
    `registry/subnets/${actualSlug}.json: filename must match slugify(name) ` +
      `("${expectedSlug}") — rename the file (git mv) to keep the single-file ` +
      `naming convention consistent; sn-<netuid>.json is only correct when the ` +
      `name itself doesn't produce a usable slug.`,
  );
}

for (const provider of providers) {
  validateProvider(provider);
  assert(
    !providerIds.has(provider.id),
    `${provider.id}: duplicate provider id`,
  );
  providerIds.add(provider.id);
}

for (const subnet of subnets) {
  assert(
    !netuids.has(subnet.netuid),
    `${subnet.slug}: duplicate netuid ${subnet.netuid}`,
  );
  assert(!slugs.has(subnet.slug), `${subnet.slug}: duplicate subnet slug`);
  assert(
    nativeNetuids.has(subnet.netuid) ||
      subnet.extensions?.pending_native === true,
    `${subnet.slug}: curated overlay netuid ${subnet.netuid} is not present in native snapshot`,
  );
  netuids.add(subnet.netuid);
  slugs.add(subnet.slug);
  validateSubnet(
    subnet,
    providerIds,
    surfaceIds,
    surfaceLocators,
    registryVerificationEvidence,
  );
}

for (const nativeNetuid of nativeNetuids) {
  assert(
    netuids.has(nativeNetuid),
    `native:${nativeNetuid}: missing curated overlay`,
  );
}

const rootOverlay = subnets.find((subnet) => subnet.netuid === 0);
assert(
  rootOverlay?.categories?.includes("root"),
  "root overlay must be labeled root/system",
);

for (const candidate of candidates) {
  assert(
    !candidateIds.has(candidate.id),
    `${candidate.id}: duplicate candidate id`,
  );
  candidateIds.add(candidate.id);
  const locator = registrySurfaceKey(candidate);
  assert(
    !candidateLocators.has(locator),
    `${candidate.id}: duplicate candidate locator ${locator}`,
  );
  candidateLocators.add(locator);
  validateCandidate(candidate, nativeNetuids, providerIds);
}

assert(
  reviewDecisionsDocument.schema_version === 1,
  "review decisions: schema_version must be 1",
);
assert(
  Array.isArray(reviewDecisionsDocument.decisions),
  "review decisions: decisions must be an array",
);
for (const decision of reviewDecisionsDocument.decisions || []) {
  validateReviewDecision(decision, nativeNetuids);
}

// Single source of truth for the maintainer-reviewed trust tier: an overlay may
// only sit at curation.level "maintainer-reviewed" when an explicit decision in
// registry/reviews/maintainer-reviewed.json backs it. Before this gate the level
// was hand-edited directly in overlay files (89 overlays, only 3 backed) — silent,
// unauditable drift. The decisions file is now the ONLY sanctioned way to reach
// the tier, so the provenance of every top-tier subnet is recorded and reviewable.
// A decision reviewed one registration's team, so it backs only that
// registration's manifest (decisionDescribesRegistration).
const maintainerReviewedDecisions = (
  (reviewDecisionsDocument.decisions as Row[] | undefined) || []
).filter((decision) => decision.decision === "maintainer-reviewed");
for (const decision of maintainerReviewedDecisions) {
  assert(
    Number.isInteger(decision.registered_at_block) &&
      decision.registered_at_block >= 0,
    `maintainer-reviewed decision for netuid ${decision.netuid} (${decision.slug}): registered_at_block must name the registration the review covered`,
  );
  // A team that took the netuid over within its registration is reviewed as
  // its own tenure (held_from_block), never inherited from the previous team.
  assert(
    decision.held_from_block === undefined ||
      (Number.isInteger(decision.held_from_block) &&
        decision.held_from_block >= decision.registered_at_block),
    `maintainer-reviewed decision for netuid ${decision.netuid} (${decision.slug}): held_from_block must be a block at or after registered_at_block`,
  );
}
for (const subnet of subnets) {
  if (subnet.curation?.level === "maintainer-reviewed") {
    assert(
      maintainerReviewedDecisions.some((decision) =>
        decisionDescribesRegistration(decision, subnet),
      ),
      `${subnet.slug}: curation.level "maintainer-reviewed" (netuid ${subnet.netuid}) has no backing decision in registry/reviews/maintainer-reviewed.json — add a decision there instead of hand-editing the overlay level`,
    );
  }
}

// Forward direction (#5992): the reverse gate above only enforces that a
// maintainer-reviewed LEVEL has a backing decision — never that a recorded
// decision actually PRODUCED the level. That let a decision sit in
// maintainer-reviewed.json while the subnet's own overlay stayed at a lower
// pre-tier (community-seeded etc.), invisibly, because promote-reviewed.ts only
// promoted a machine-verified starting level (the SN59/SN107 drift). Surface any
// still-unmaterialized decision as a NON-BLOCKING advisory (mirrors the #5739
// reviewed-tier convention advisory): materializing it edits an overlay's
// curation.level, which is a maintainer-only action (a contributor PR touching
// registry curation is gate-blocked), so this can't be a hard assert without
// coupling the check to a maintainer registry edit. A maintainer resolves it with
// `npm run review:promote`.
const subnetsByNetuidForReview = new Map(subnets.map((s) => [s.netuid, s]));
const unmaterializedReviews = findUnmaterializedMaintainerReviews(
  reviewDecisionsDocument.decisions || [],
  subnetsByNetuidForReview,
);
if (unmaterializedReviews.length > 0) {
  console.warn(
    `advisory: maintainer-reviewed decision(s) recorded in registry/reviews/maintainer-reviewed.json but not yet materialized on the subnet overlay — run 'npm run review:promote' (maintainer-only): ${unmaterializedReviews
      .map((v) => `${v.slug} (netuid ${v.netuid}, level "${v.level}")`)
      .join(", ")}`,
  );
}

// Identity guardrail (the "Nodexo" class): a curated overlay's name matching
// the ON-CHAIN identity of a DIFFERENT netuid than the one it is keyed to is a
// strong signal for a mis-keyed overlay — e.g. "Nodexo" sat at netuid 27 while
// the chain said 27="Team TBC" and 106="Nodexo", and "colosseum" sat at a netuid
// the chain had re-registered to "ChronoLLM". On-chain identity names are
// operator-controlled, though, so this must not hard-fail validation: a malicious
// or accidental duplicate name on another subnet could otherwise wedge registry
// publishes. Emit an actionable warning instead; maintainers can cross-check
// registry/native/finney-subnets.json and re-key confirmed stale overlays.
const normIdentityName = (value: unknown) =>
  String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
const chainNetuidsByName = new Map<string, number[]>();
for (const native of nativeSnapshot.subnets || []) {
  const key = normIdentityName(native.chain_identity?.subnet_name);
  if (!key) continue;
  if (!chainNetuidsByName.has(key)) chainNetuidsByName.set(key, []);
  chainNetuidsByName.get(key)!.push(native.netuid);
}
for (const subnet of subnets) {
  const matchNetuids = chainNetuidsByName.get(normIdentityName(subnet.name));
  if (matchNetuids && !matchNetuids.includes(subnet.netuid)) {
    console.warn(
      `${subnet.slug}: curated name "${subnet.name}" (netuid ${subnet.netuid}) matches the on-chain identity of netuid ${matchNetuids.join(", ")}, not its own — possible mis-keyed overlay. Cross-check registry/native/finney-subnets.json before re-keying; on-chain identity names are operator-controlled and may be duplicated maliciously or accidentally.`,
    );
  }
}

// The SIBLING case, and the one that had no check at all (#9748): a curated
// name that simply disagrees with its OWN netuid's on-chain identity.
//
// The guardrail above only fires when the curated name matches some OTHER
// netuid, so a straightforward rebrand slipped through it entirely. SN53 sat as
// "EfficientFrontier" while the chain had said "engy" since 2026-07-11 (block
// 8596770) and nothing in the build mentioned it; the same is true of every
// subnet whose operator renames without colliding with a neighbour.
//
// WARNS rather than fails, for the reason the sibling states: on-chain identity
// is operator-controlled, so a rename must not be able to wedge registry
// publishes. What it must not do is stay silent.
//
// Placeholder chain names are skipped via the capture's own
// `native_name_quality` — "unknown", "pending...", "Subnet 42" and an empty
// record all classify as placeholder/empty, and warning that a curated name
// disagrees with "unknown" would be noise that buries the real ones.
const chainIdentityByNetuid = new Map<number, Row>();
for (const native of nativeSnapshot.subnets || []) {
  chainIdentityByNetuid.set(native.netuid as number, native as Row);
}
const identityDrift: string[] = [];
for (const subnet of subnets) {
  const native = chainIdentityByNetuid.get(subnet.netuid as number);
  const chainName = (native?.chain_identity as Row | undefined)?.subnet_name;
  if (!chainName) continue;
  // The TS classifier, not the capture's stored `native_name_quality`: the
  // Python fetcher writes a weaker vocabulary and the BUILD recomputes with
  // this one, so reading the stored value would warn about names the build
  // itself treats as placeholders.
  if (nativeNameQuality(native) !== "chain") continue;
  if (normIdentityName(subnet.name) === normIdentityName(chainName)) continue;
  identityDrift.push(
    `${subnet.slug} (netuid ${subnet.netuid}): curated "${subnet.name}" vs on-chain "${chainName}"`,
  );
}
if (identityDrift.length > 0) {
  // HOUSEKEEPING, not a served defect. Since #9748 the display name follows the
  // CHAIN (subnetDisplayName), so every subnet below already serves its
  // on-chain name -- what is stale is the label stored in the manifest, which
  // is now only consulted when the chain has nothing usable to say.
  //
  // Deliberately not auto-synced: validate-registry couples the filename AND
  // the slug to `name`, so rewriting 31 labels would force 31 slug renames,
  // and slugs appear in artifact paths, the search index and cross-references.
  // Churning those to tidy a field nobody serves would trade a cosmetic
  // inconsistency for a breaking one.
  console.warn(
    `${identityDrift.length} manifest label(s) now stale against their own on-chain identity. The SERVED name already follows the chain (#9748); these are stored labels awaiting a slug rename, not wrong output:\n  ${identityDrift.join("\n  ")}`,
  );
}

await validateGeneratedArtifacts(nativeSnapshot, subnets, candidates);

if (errors.length > 0) {
  console.error(`Validation failed with ${errors.length} issue(s):`);
  for (const error of errors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

console.log(
  `Validated ${nativeSnapshot.subnets.length} native subnet(s), ${subnets.length} curated overlay(s), ${surfaceIds.size} surface(s), ${providers.length} provider(s), and ${candidates.length} candidate(s).`,
);
