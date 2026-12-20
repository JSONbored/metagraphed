import assert from "node:assert/strict";
import { test } from "vitest";
import { dataResponse, envelopeResponse } from "../workers/responses.ts";
import {
  errorResponse,
  ifNoneMatchSatisfied,
  linkHeader,
} from "../workers/http.ts";
import { mockEnv, type Row } from "./row-type.ts";

const reqWith = (ifNoneMatch: string | null) =>
  new Request("https://metagraph.sh/api/v1/anything", {
    headers: ifNoneMatch == null ? {} : { "if-none-match": ifNoneMatch },
  });

test("linkHeader joins entries into an RFC 8288 header value", () => {
  assert.equal(
    linkHeader([
      { uri: "https://x/a", rel: "next" },
      { uri: "https://x/b", rel: "prev" },
    ]),
    '<https://x/a>; rel="next", <https://x/b>; rel="prev"',
  );
  assert.equal(linkHeader([]), "");
});

test("envelopeResponse marks JSON envelopes as varying by Accept", async () => {
  const payload = { data: { ok: 1 }, meta: { contract_version: "test" } };
  const res = await envelopeResponse(reqWith(null), payload, "standard");
  assert.equal(res.headers.get("vary"), "Accept, Accept-Encoding");
});

test("envelopeResponse applies extra headers and skips null values", async () => {
  const payload = { data: { ok: 1 }, meta: { contract_version: "test" } };
  const res = await envelopeResponse(reqWith(null), payload, "standard", {
    link: '<https://x/next>; rel="next"',
    "x-skip-me": null,
  });
  // The caller's pagination link survives; the service-desc pointer is APPENDED to
  // it rather than replacing it — RFC 8288 carries multiple values, and
  // trading pagination away for discoverability would be a worse bargain.
  assert.match(
    res.headers.get("link") ?? "",
    /<https:\/\/x\/next>; rel="next"/,
  );
  assert.match(res.headers.get("link") ?? "", /rel="service-desc"/);
  assert.equal(res.headers.has("x-skip-me"), false);
});

test("envelopeResponse keeps extra headers on a 304 short-circuit", async () => {
  const payload = { data: { ok: 1 }, meta: { contract_version: "test" } };
  const first = await envelopeResponse(reqWith(null), payload, "standard", {
    link: '<https://x/next>; rel="next"',
  });
  const res = await envelopeResponse(
    reqWith(first.headers.get("etag")),
    payload,
    "standard",
    { link: '<https://x/next>; rel="next"' },
  );
  assert.equal(res.status, 304);
  assert.match(
    res.headers.get("link") ?? "",
    /<https:\/\/x\/next>; rel="next"/,
  );
  // A 304 carries it too: a conditional request is exactly when a client that already
  // has the body is still looking for the spec.
  assert.match(res.headers.get("link") ?? "", /rel="service-desc"/);
});

// Regression guard: the two success builders (dataResponse + envelopeResponse)
// must emit the identical SuccessEnvelope shape. dataResponse previously added an
// `error: null` key that violated the additionalProperties:false SuccessEnvelope
// schema and diverged from envelopeResponse.
test("dataResponse emits the SuccessEnvelope shape with no error key", async () => {
  const response = dataResponse(mockEnv(), { hello: "world" }, 200, {
    source: "test",
  });
  const body = (await response.json()) as Row;

  assert.deepEqual(Object.keys(body).sort(), [
    "data",
    "meta",
    "ok",
    "schema_version",
  ]);
  assert.equal("error" in body, false);
  assert.equal(body.ok, true);
  assert.equal(body.schema_version, 1);
  assert.deepEqual(body.data, { hello: "world" });
  assert.equal(body.meta.source, "test");
});

// Error envelopes must not be cached by shared/edge caches — a transient 5xx or
// a not-yet-published 404 would otherwise be served stale from the CDN.
test("errorResponse is cache-control: no-store across 4xx and 5xx", async () => {
  for (const status of [400, 404, 500, 503]) {
    const res = errorResponse("some_error", "boom", status);
    assert.equal(res.status, status);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-metagraph-cache-profile"), "no-store");
    assert.equal(res.headers.get("x-metagraph-error-code"), "some_error");
  }
});

// ifNoneMatchSatisfied implements the RFC 7232 §3.2 precondition that backs every
// 304 short-circuit (live envelopes, raw artifacts, and the edge/overlay caches).
const ETAG = 'W/"abc123"';

test("ifNoneMatchSatisfied: exact weak-tag echo matches", () => {
  assert.equal(ifNoneMatchSatisfied(reqWith(ETAG), ETAG), true);
});

test("ifNoneMatchSatisfied: weak/strong validators compare equal", () => {
  // If-None-Match uses the weak comparison, so the W/ prefix is ignored.
  assert.equal(ifNoneMatchSatisfied(reqWith('"abc123"'), ETAG), true);
  assert.equal(ifNoneMatchSatisfied(reqWith(ETAG), '"abc123"'), true);
});

test("ifNoneMatchSatisfied: the * form matches any current representation", () => {
  assert.equal(ifNoneMatchSatisfied(reqWith("*"), ETAG), true);
  // ...but only when a representation exists (there is a current etag).
  assert.equal(
    ifNoneMatchSatisfied(reqWith("*"), null as unknown as string),
    false,
  );
});

test("ifNoneMatchSatisfied: matches any tag in a comma-separated list", () => {
  assert.equal(ifNoneMatchSatisfied(reqWith(`"x", ${ETAG}, "y"`), ETAG), true);
  assert.equal(ifNoneMatchSatisfied(reqWith('"x", "y"'), ETAG), false);
});

test("ifNoneMatchSatisfied: no header or no etag is a miss", () => {
  assert.equal(ifNoneMatchSatisfied(reqWith(null), ETAG), false);
  assert.equal(
    ifNoneMatchSatisfied(reqWith(ETAG), null as unknown as string),
    false,
  );
});

// envelopeResponse owns the response shape (the helper tests own the match
// logic): a match is a bodiless 304 keeping the etag; a miss is a 200 with body.
test("envelopeResponse: a match returns a bodiless 304, a miss returns the body", async () => {
  const payload = { data: { hello: "world" }, meta: { contract_version: "x" } };
  const fresh = await envelopeResponse(reqWith(null), payload, "standard");
  const etag = fresh.headers.get("etag");
  assert.equal(fresh.status, 200);
  assert.ok(etag);

  const matched = await envelopeResponse(reqWith(etag), payload, "standard");
  assert.equal(matched.status, 304);
  assert.equal(await matched.text(), "");
  assert.equal(matched.headers.get("etag"), etag);

  const stale = await envelopeResponse(reqWith('"stale"'), payload, "standard");
  assert.equal(stale.status, 200);
  assert.equal(((await stale.json()) as Row).data.hello, "world");
});

// The OpenAPI spec is published and complete, but the `service-desc` Link was
// emitted only on `/`, and the api index advertised `/api/v1/openapi.json` — which
// serves the spec INSIDE the success envelope, so it carries no top-level `openapi`
// key and every generator pointed at it fails. An external integrator hand-probed
// routes and reported that no spec existed. Both pointers now name the raw artifact,
// and every API response carries one.
test("every API response points at the OpenAPI document", async () => {
  const payload = { data: { ok: 1 }, meta: { contract_version: "test" } };
  const res = await envelopeResponse(reqWith(null), payload, "standard");
  const link = res.headers.get("link") ?? "";
  assert.match(link, /rel="service-desc"/);
  assert.match(
    link,
    /\/metagraph\/openapi\.json/,
    "the RAW artifact — the enveloped route is not a valid OpenAPI document",
  );
  assert.doesNotMatch(link, /\/api\/v1\/openapi\.json/);
});

test("the api index and the contracts artifact agree on where the spec is", async () => {
  // These two pointers disagreed, and the more prominent one was the broken one.
  const { buildApiIndexArtifact, buildContractsArtifact } =
    await import("../src/contracts.ts");
  const generatedAt = "2026-08-05T00:00:00.000Z";
  const contracts = buildContractsArtifact(generatedAt);
  const index = buildApiIndexArtifact(generatedAt, contracts) as Row;
  assert.equal((contracts as Row).openapi_url, "/metagraph/openapi.json");
  assert.equal(index.openapi_url, (contracts as Row).openapi_url);
});

test("feed links prefer an exact row cursor and preserve only declared filters", async () => {
  const request = new Request(
    "https://metagraph.sh/api/v1/chain-events?limit=2&pallet=Balances&before=99&cursor=1.2.3&extra=x",
  );
  const payload = {
    data: { next_cursor: "1.2.1", next_before: 2 },
    meta: {},
  };
  const page = await envelopeResponse(request, payload, "short");
  const link = page.headers.get("link")!;
  assert.ok(
    link.startsWith('<?limit=2&pallet=Balances&cursor=1.2.1>; rel="next", '),
  );
  assert.match(link, /rel="service-desc"/);
  const conditional = new Request(request, {
    headers: { "if-none-match": page.headers.get("etag")! },
  });
  const unchanged = await envelopeResponse(conditional, payload, "short");
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.get("link"), link);
});

test("feed links replace offset, continue empty windows and retain date precision", async () => {
  for (const [path, data, expected] of [
    ["blocks?offset=10&limit=5", { next_cursor: "123" }, "?limit=5&cursor=123"],
    [
      "chain-events?cursor=2.3.4",
      { next_cursor: null, next_before: 2, events: [] },
      "?before=2",
    ],
    [
      "subnets/19/ohlc?days=7&interval=1d",
      { next_before: "2026-12-01T00:00:00.000Z" },
      "?days=7&interval=1d&before=2026-12-01T00%3A00%3A00.000Z",
    ],
  ] as const) {
    const response = await envelopeResponse(
      new Request(`https://metagraph.sh/api/v1/${path}`, { method: "HEAD" }),
      { data, meta: {} },
      "short",
    );
    assert.ok(
      response.headers.get("link")!.includes(`<${expected}>; rel="next"`),
    );
  }
});

test("only a supported continuation on a known route adds a next link", async () => {
  for (const [path, data] of [
    ["blocks", null],
    ["blocks", "none"],
    ["blocks", { next_cursor: null }],
    ["blocks", { next_before: 12 }],
    ["unknown", { next_cursor: "123" }],
  ] as const) {
    const response = await envelopeResponse(
      new Request(`https://metagraph.sh/api/v1/${path}`),
      { data, meta: {} },
      "short",
    );
    assert.doesNotMatch(response.headers.get("link")!, /rel="next"/);
  }
});
