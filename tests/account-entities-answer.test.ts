// The composer for /api/v1/accounts/{ss58}/entities (#9313).
//
// Two sources answer this route and they say different things. The transfer
// stream (SubnetOwnerChanged) knows who has TRADED a subnet — one event in all
// of chain history. The economics blob knows who OWNS one right now. Reading
// only the first reported `ownership_ties: 0` for coldkeys that plainly own a
// subnet, which a caller reads as "owns nothing" rather than "we did not look".
//
// So the composer resolves current ownership itself, and the property under
// test is that it keeps doing so INDEPENDENTLY of whether the transfer half
// answered: the ownership record must not disappear because the event stream
// declined.
import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";

// The artifact read is mocked so BOTH of its failure modes are reachable:
// readArtifact answers `{ ok: false }` for a miss or timeout, and THROWS when
// the binding it reaches for is absent. They arrive by different paths and both
// have to land on the same decline.
const storage = vi.hoisted(() => ({
  behaviour: { kind: "ok", data: undefined as unknown },
}));
vi.mock("../workers/storage.ts", () => ({
  readArtifact: async () => {
    if (storage.behaviour.kind === "throws") throw new TypeError("no binding");
    if (storage.behaviour.kind === "miss") return { ok: false };
    return { ok: true, data: storage.behaviour.data };
  },
}));

import {
  answerAccountEntities,
  readStoredSubnetOwners,
} from "../src/account-entities-answer.ts";
import type { SubnetOwnerSnapshot } from "../src/entity-labels.ts";
import { subnetStateStub } from "./helpers/subnet-state-stub.ts";

// Chutes' REAL owner coldkey, and it resolves: the address #9313 quoted
// (5FRYKhbmT3ij…, same eight-char prefix) fails SS58 checksum validation,
// so the endpoint answers invalid_ss58 for it rather than any tie count.
// A fixture that cannot exist invites a test that validates addresses to
// pass for the wrong reason.
const OWNER = "5FRYKhbmfXPDoHdUUDMx27E3HuMvAzwjzFMMq3rNurUhAyS9";
const CAPTURED = "2026-08-10T09:26:12.433Z";

const owners = (): SubnetOwnerSnapshot => ({
  rows: [
    { netuid: 64, owner_coldkey: OWNER },
    { netuid: 7, owner_coldkey: "someone-else" },
  ],
  captured_at: CAPTURED,
});

/** A tier that declines, which is what the retired Postgres leg does today. */
const declines = async () => null;

describe("current ownership survives a declining transfer tier", () => {
  test("the cold tier declining does NOT drop the owned ties", async () => {
    // The bug's shape: every store answered empty, so the payload said this
    // coldkey has no ties at all.
    const data = await answerAccountEntities(null, OWNER, null, {
      coldTier: declines,
      owners: async () => owners(),
    });
    assert.equal(data.ownership_tie_count, 1);
    const ties = data.ownership_ties as Array<Record<string, unknown>>;
    assert.equal(ties[0].netuid, 64);
    assert.equal(ties[0].role, "owns");
    assert.equal(data.owners_observed_at, CAPTURED);
  });

  test("a tier that ANSWERED keeps its transfers, and gains the owned ties", async () => {
    // The tier stays authoritative for what it read; this only adds the half it
    // never had access to.
    const transfer = {
      netuid: 7,
      role: "gained_ownership",
      block_number: 8587754,
      observed_at: "2026-07-09T12:26:40.000Z",
    };
    const data = await answerAccountEntities(
      null,
      OWNER,
      {
        schema_version: 1,
        ss58: OWNER,
        labels: [],
        ownership_tie_count: 1,
        ownership_ties: [transfer],
      },
      { coldTier: declines, owners: async () => owners() },
    );
    const ties = data.ownership_ties as Array<Record<string, unknown>>;
    assert.deepEqual(
      ties.map((t) => t.role),
      ["owns", "gained_ownership"],
    );
    // The count is RECOMPUTED, not carried over from the tier — a stale count
    // beside a longer list is the kind of quiet inconsistency this route had.
    assert.equal(data.ownership_tie_count, 2);
  });

  test("no owner snapshot leaves owners_observed_at NULL, not invented", async () => {
    // "Could not read who owns what" has to stay distinguishable from "owns
    // nothing", and this field is the only thing that separates them.
    const data = await answerAccountEntities(null, OWNER, null, {
      coldTier: declines,
      owners: async () => null,
    });
    assert.deepEqual(data.ownership_ties, []);
    assert.equal(data.owners_observed_at, null);
  });

  test("a tier answered but no snapshot: the tier's ties survive untouched", async () => {
    const transfer = { netuid: 7, role: "lost_ownership", block_number: 1 };
    const data = await answerAccountEntities(
      null,
      OWNER,
      {
        schema_version: 1,
        ss58: OWNER,
        labels: [],
        ownership_tie_count: 1,
        ownership_ties: [transfer],
      },
      { coldTier: declines, owners: async () => null },
    );
    assert.deepEqual(data.ownership_ties, [transfer]);
    assert.equal(data.owners_observed_at, null);
  });

  test("a coldkey owning nothing still reports WHEN we looked", async () => {
    const data = await answerAccountEntities(null, "nobody", null, {
      coldTier: declines,
      owners: async () => owners(),
    });
    assert.deepEqual(data.ownership_ties, []);
    assert.equal(data.owners_observed_at, CAPTURED);
  });

  test("a tier payload with no ties array is tolerated, not thrown on", async () => {
    // The tier result is an untrusted shape here — it crosses a module and a
    // store boundary — so a missing array must degrade rather than throw.
    const data = await answerAccountEntities(
      null,
      OWNER,
      { schema_version: 1, ss58: OWNER, labels: [] },
      { coldTier: declines, owners: async () => owners() },
    );
    assert.equal(data.ownership_tie_count, 1);
  });
});

describe("reading the economics artifact (#9313)", () => {
  const read = async () =>
    await answerAccountEntities(null, OWNER, null, { coldTier: declines });

  test("a MISS declines rather than inventing an empty ownership set", async () => {
    storage.behaviour = { kind: "miss", data: undefined };
    const data = await read();
    assert.deepEqual(data.ownership_ties, []);
    assert.equal(data.owners_observed_at, null);
  });

  test("a THROW declines too -- this route has a schema-stable floor", async () => {
    // readArtifact does not swallow a missing binding; it throws. Letting that
    // propagate would turn a degradable read into a 500 on a route documented
    // to answer an empty payload once every store has declined.
    storage.behaviour = { kind: "throws", data: undefined };
    const data = await read();
    assert.deepEqual(data.ownership_ties, []);
    assert.equal(data.owners_observed_at, null);
  });

  test("a readable blob produces the owned ties", async () => {
    storage.behaviour = {
      kind: "ok",
      data: {
        captured_at: CAPTURED,
        subnets: [{ netuid: 64, owner_coldkey: OWNER }],
      },
    };
    const data = await read();
    assert.equal(data.ownership_tie_count, 1);
    assert.equal(data.owners_observed_at, CAPTURED);
  });
});

// A tier that answers something malformed has not answered (#11339).
//
// This composer used to declare `Promise<Row>` and reach it with
// `buildAccountEntities(...) as unknown as Row`, so whatever a tier returned
// was served. It parses each tier's answer now, read-tolerantly: a MISSING
// field is still an answer (the frozen export carries what it carries), and
// only a wrong-TYPED one is a refusal.
describe("a tier answering something malformed (#11339)", () => {
  test("a wrong-typed tier answer falls through to the empty payload", async () => {
    storage.behaviour = { kind: "miss", data: undefined };
    // `ownership_tie_count` is declared `int`, so a string is the one thing
    // the read-tolerant schema still refuses.
    const data = await answerAccountEntities(
      null,
      OWNER,
      { schema_version: 1, ss58: OWNER, ownership_tie_count: "many" },
      { coldTier: declines },
    );
    assert.equal(data.ownership_tie_count, 0);
    assert.deepEqual(data.ownership_ties, []);
    assert.equal(data.ss58, OWNER, "still this coldkey's payload");
  });

  test("a tier MISSING fields is still an answer -- tolerance goes one way", async () => {
    // The distinction the read schema exists for: absence is legitimate,
    // nonsense is not. Rejecting this one would publish "no labels" for an
    // address the frozen export has labels for.
    storage.behaviour = { kind: "miss", data: undefined };
    const data = await answerAccountEntities(
      null,
      OWNER,
      { ss58: OWNER, labels: [{ label: "exchange" }] },
      { coldTier: declines },
    );
    const labels = data.labels as Record<string, unknown>[];
    assert.equal(labels[0]?.label, "exchange", "the sparse tier was served");
  });
});

describe("current ownership is read from storage where the store holds it", () => {
  const store = (rows: Record<string, unknown>[] | Error) => ({
    NATIVE_READ_STORE: {
      tables: ["subnet_ownership"],
      store: {
        async query() {
          if (rows instanceof Error) throw rows;
          return rows;
        },
        async first() {
          return null;
        },
      },
    },
  });

  test("the poller's owner rows answer, stamped with the oldest capture", async () => {
    const snapshot = await readStoredSubnetOwners(
      store([
        { netuid: "64", owner_coldkey: OWNER, captured_at: "1796126000000" },
        {
          netuid: 7,
          owner_coldkey: "someone-else",
          captured_at: 1796125700000,
        },
      ]),
    );
    assert.deepEqual(snapshot, {
      rows: [
        { netuid: 64, owner_coldkey: OWNER },
        { netuid: 7, owner_coldkey: "someone-else" },
      ],
      // No owns tie is fresher than this: the older of the two rows.
      captured_at: new Date(1_796_125_700_000).toISOString(),
    });
  });

  test("the composer uses the stored owners over the economics artifact", async () => {
    storage.behaviour = { kind: "throws", data: undefined };
    const data = await answerAccountEntities(
      store([
        { netuid: 64, owner_coldkey: OWNER, captured_at: 1796126000000 },
      ]) as never,
      OWNER,
      null,
      { coldTier: declines },
    );
    assert.deepEqual(
      data.ownership_ties?.map((tie) => [tie.netuid, tie.role]),
      [[64, "owns"]],
    );
    assert.equal(
      data.owners_observed_at,
      new Date(1_796_126_000_000).toISOString(),
    );
    storage.behaviour = { kind: "ok", data: undefined };
  });

  test("no store, or an empty one, leaves the economics artifact to answer", async () => {
    assert.equal(await readStoredSubnetOwners({}), undefined);
    assert.equal(await readStoredSubnetOwners(store([])), undefined);
  });

  test("the state schema's owners answer first once observed (ADR 0029 phase 2)", async () => {
    const snapshot = {
      rows: [{ netuid: 64, owner_coldkey: OWNER }],
      captured_at: new Date(1_796_126_000_000).toISOString(),
    };
    const app = store(new Error("the app table is not read"));
    assert.deepEqual(
      await readStoredSubnetOwners({
        ...app,
        SUBNET_STATE_STORE: subnetStateStub({ owners: async () => snapshot }),
      }),
      snapshot,
    );
    // Before its first pass the app table answers; a failing one declines.
    assert.deepEqual(
      await readStoredSubnetOwners({
        ...store([
          { netuid: 7, owner_coldkey: OWNER, captured_at: 1796125700000 },
        ]),
        SUBNET_STATE_STORE: subnetStateStub(),
      }),
      {
        rows: [{ netuid: 7, owner_coldkey: OWNER }],
        captured_at: new Date(1_796_125_700_000).toISOString(),
      },
    );
    assert.equal(
      await readStoredSubnetOwners({
        SUBNET_STATE_STORE: subnetStateStub({
          owners: async () => {
            throw new Error("state unavailable");
          },
        }),
      }),
      null,
    );
  });

  test("a bound store that cannot answer, or answers an unstamped row, declines", async () => {
    assert.equal(await readStoredSubnetOwners(store(new Error("down"))), null);
    assert.equal(
      await readStoredSubnetOwners(
        store([{ netuid: 1, owner_coldkey: OWNER, captured_at: null }]),
      ),
      null,
    );
    assert.equal(
      await readStoredSubnetOwners({
        NATIVE_READ_STORE: {
          tables: ["subnets"],
          store: { query: async () => [], first: async () => null },
        },
      }),
      null,
    );
  });
});
