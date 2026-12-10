import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { handleRequest } from "../workers/api.ts";
import {
  ErrorEnvelopeSchema,
  successEnvelopeSchema,
} from "../schemas-src/envelope.ts";
import { SubnetEvidenceArtifactSchema } from "../schemas-src/routes/candidates-evidence.ts";
import { SubnetGapsArtifactSchema } from "../schemas-src/routes/review-gaps-profile.ts";
import { parseJsonBody } from "./row-type.ts";

const env = createLocalArtifactEnv();
const get = (path: string) =>
  handleRequest(
    new Request(`https://metagraph.sh${path}`),
    env as unknown as Env,
    {},
  );

describe("per-subnet evidence route", () => {
  test("returns claims scoped to the requested netuid", async () => {
    const res = await get("/api/v1/subnets/7/evidence");
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetEvidenceArtifactSchema),
    );
    assert.equal(body.ok, true);
    assert.equal(body.data.netuid, 7);
    assert.equal(Array.isArray(body.data.claims), true);
    assert.equal(body.data.claims.length > 0, true);
    // Every generated claim is scoped to SN7, even when a surface/candidate
    // subject slug does not encode the authoritative netuid.
    assert.equal(
      body.data.claims.every((claim: { claim: unknown }) =>
        /\bSN7\b/.test(String(claim.claim)),
      ),
      true,
    );
  });

  test("paginates via the claims collection (limit)", async () => {
    const res = await get("/api/v1/subnets/7/evidence?limit=2");
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetEvidenceArtifactSchema),
    );
    assert.equal(body.data.claims.length <= 2, true);
    assert.ok(body.meta.pagination);
    assert.equal(body.meta.pagination.collection, "claims");
  });

  test("resolves through a slug alias (gittensor -> 74)", async () => {
    const res = await get("/api/v1/subnets/gittensor/evidence");
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetEvidenceArtifactSchema),
    );
    assert.equal(body.data.netuid, 74);
  });

  test("a subnet with no claims still returns a valid empty payload", async () => {
    // netuid 0 (root) exists in the registry; the route must 200 with an array.
    const res = await get("/api/v1/subnets/0/evidence");
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetEvidenceArtifactSchema),
    );
    assert.equal(Array.isArray(body.data.claims), true);
  });
});

describe("per-subnet gaps route", () => {
  test("returns priorities and the enrichment queue for the netuid", async () => {
    const res = await get("/api/v1/subnets/7/gaps");
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetGapsArtifactSchema),
    );
    assert.equal(body.ok, true);
    assert.equal(body.data.netuid, 7);
    assert.equal(Array.isArray(body.data.priorities), true);
    assert.equal(Array.isArray(body.data.enrichment_queue), true);
    // priorities are queryable + scoped; enrichment_queue rides along.
    assert.equal(
      body.data.priorities.every(
        (priority: { netuid: number }) => priority.netuid === 7,
      ),
      true,
    );
    assert.equal(
      body.data.enrichment_queue.every(
        (entry: { netuid: number }) => entry.netuid === 7,
      ),
      true,
    );
  });

  test("resolves through a slug alias (gittensor -> 74)", async () => {
    const res = await get("/api/v1/subnets/gittensor/gaps");
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetGapsArtifactSchema),
    );
    assert.equal(body.data.netuid, 74);
  });

  test("an unknown slug returns 404 subnet_not_found", async () => {
    const res = await get("/api/v1/subnets/not-a-real-subnet/gaps");
    assert.equal(res.status, 404);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "subnet_not_found");
  });
});
