import { parseJsonBody, requiredHeader } from "./row-type.ts";
import { successEnvelopeSchema } from "../schemas-src/envelope.ts";
import { SubnetEventsArtifactSchema } from "../schemas-src/routes/subnet-events.ts";
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import * as accountFeeds from "../src/indexed-account-feeds.ts";
import { answerSubnetEvents } from "../src/subnet-events-answer.ts";
import { RetainedHistoryUnavailableError } from "../src/retained-history-store.ts";
import { handleRequest } from "../workers/api.ts";
import { EVENTS_CSV_COLUMNS } from "../workers/request-handlers/entities.ts";

function req(path: string) {
  return new Request(`https://api.metagraph.sh${path}`);
}

test("GET /subnets/{netuid}/events rejects an unsupported query param", async () => {
  const res = await handleRequest(
    req("/api/v1/subnets/7/events?bogus=1"),
    {} as unknown as Env,
    {},
  );
  assert.equal(res.status, 400);
});

// Derived, not restated (#9537): a hand-written copy of this header is exactly
// how price_at_tx/price_basis stayed missing from the CSV export while the JSON
// contract published them -- the literal agreed with the bug.
const EVENTS_CSV_HEADER = EVENTS_CSV_COLUMNS.join(",");

test("GET /subnets/{netuid}/events?format=csv emits a header-only CSV when cold", async () => {
  const res = await handleRequest(
    req("/api/v1/subnets/7/events?format=csv"),
    {} as unknown as Env,
    {},
  );
  assert.equal(res.status, 200);
  assert.match(requiredHeader(res, "content-type"), /text\/csv/);
  assert.equal((await res.text()).trim(), EVENTS_CSV_HEADER);
  assert.equal(requiredHeader(res, "x-metagraph-degraded"), "tier_unavailable");
  assert.equal(requiredHeader(res, "cache-control"), "no-store");
});

test("GET /subnets/{netuid}/events is schema-stable when the store is cold (never 404)", async () => {
  const res = await handleRequest(
    req("/api/v1/subnets/7/events"),
    {} as unknown as Env,
    {},
  );
  assert.equal(res.status, 200);
  const body = await parseJsonBody(
    res,
    successEnvelopeSchema(SubnetEventsArtifactSchema),
  );
  assert.equal(body.data.netuid, 7);
  assert.equal(body.data.event_count, 0);
  assert.equal(Array.isArray(body.data.events), true);
  assert.deepEqual(body.data.degraded, { reason: "unavailable" });
  assert.equal(requiredHeader(res, "x-metagraph-degraded"), "tier_unavailable");
  assert.equal(requiredHeader(res, "cache-control"), "no-store");
});

test("a measured empty subnet page stays cacheable in JSON and CSV", async () => {
  const read = vi
    .spyOn(accountFeeds, "loadIndexedAccountFeedPage")
    .mockResolvedValue([]);
  try {
    for (const suffix of ["", "&format=csv"]) {
      const res = await handleRequest(
        req(`/api/v1/subnets/7/events?kind=StakeLocked${suffix}`),
        {} as unknown as Env,
        {},
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-metagraph-degraded"), null);
      assert.notEqual(res.headers.get("cache-control"), "no-store");
      if (suffix) {
        assert.equal((await res.text()).trim(), EVENTS_CSV_HEADER);
      } else {
        const body = await parseJsonBody(
          res,
          successEnvelopeSchema(SubnetEventsArtifactSchema),
        );
        assert.equal(body.data.degraded, undefined);
        assert.deepEqual(body.data.events, []);
      }
    }
  } finally {
    read.mockRestore();
  }
});

test("a missing array declines and a native coverage error remains explicit", async () => {
  const query = { limit: 1, offset: 0 };
  const answer = await answerSubnetEvents(null, 7, { event_count: 0 }, query, {
    coldTier: async () => null,
  });
  assert.deepEqual(answer.degraded, { reason: "unavailable" });
  await assert.rejects(
    answerSubnetEvents(null, 7, null, query, {
      coldTier: async () => {
        throw new RetainedHistoryUnavailableError();
      },
    }),
    RetainedHistoryUnavailableError,
  );
});

test("GET /subnets/{netuid}/event-summary rejects bad window", async () => {
  const res = await handleRequest(
    req("/api/v1/subnets/7/event-summary?window=1y"),
    {} as unknown as Env,
    {},
  );
  assert.equal(res.status, 400);
});
