// The mechanism (mechid) scope stamp and its shared bound (#13162).
//
// Pure-unit coverage for src/mechanism-scope.ts and the GraphQL argument
// assert built on it; the REST/GraphQL/MCP surfaces that apply the stamp are
// exercised in tests/request-handlers-entities.test.ts, tests/graphql.test.ts
// and tests/mcp-server.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  MECHANISM_CEILING,
  WEIGHTS_MECHANISM_SCOPE_MESSAGE,
  invalidMechanismScope,
  mechanismScopeError,
  mechanismScopeMessage,
  stampMechanismScope,
  subnetMechanismCount,
} from "../src/mechanism-scope.ts";

// stampMechanismScope is generic over the payload it returns, which is the
// point for its callers (an unscoped payload keeps its exact type); the tests
// widen the literals so the ADDED key is readable.
const stamp = (
  data: Record<string, unknown>,
  mechid: number | null | undefined,
) => stampMechanismScope(data, mechid);

describe("invalidMechanismScope", () => {
  test("absent means unscoped, which is always servable", () => {
    assert.equal(invalidMechanismScope(null), false);
    assert.equal(invalidMechanismScope(undefined), false);
  });

  test("0 is servable on every subnet", () => {
    assert.equal(invalidMechanismScope(0), false);
    assert.equal(invalidMechanismScope(0, 2), false);
  });

  test("a mechid is servable below the subnet's mechanism count only", () => {
    // Unknown count: mechanism 0 alone.
    assert.equal(invalidMechanismScope(1), true);
    assert.equal(invalidMechanismScope(1, 2), false);
    assert.equal(invalidMechanismScope(2, 2), true);
    assert.equal(invalidMechanismScope(7, 2), true);
  });

  test("never past the runtime's ceiling, whatever count is claimed", () => {
    assert.equal(invalidMechanismScope(MECHANISM_CEILING, 16), false);
    assert.equal(invalidMechanismScope(MECHANISM_CEILING + 1, 100), true);
  });

  test("a non-integer is rejected, not truncated into a scope", () => {
    assert.equal(invalidMechanismScope(0.5), true);
    assert.equal(invalidMechanismScope(Number.NaN), true);
  });
});

describe("stampMechanismScope", () => {
  test("no scope returns the payload untouched -- the same object", () => {
    const data = { schema_version: 1, netuid: 7, neurons: [{ uid: 0 }] };
    assert.equal(stampMechanismScope(data, null), data);
    assert.equal(stampMechanismScope(data, undefined), data);
    assert.equal("mechid" in data, false);
  });

  test("a non-object payload is returned as-is rather than stamped", () => {
    const absent = null as unknown as Record<string, unknown>;
    assert.equal(stampMechanismScope(absent, 0), absent);
  });

  test("stamps the artifact and every neuron row", () => {
    const stamped = stamp(
      { schema_version: 1, netuid: 7, neurons: [{ uid: 0 }, { uid: 1 }] },
      0,
    );
    assert.equal(stamped.mechid, 0);
    assert.deepEqual(stamped.neurons, [
      { uid: 0, mechid: 0 },
      { uid: 1, mechid: 0 },
    ]);
  });

  test("stamps a neuron detail card, and leaves a null neuron null", () => {
    const withRow = stamp(
      { schema_version: 1, netuid: 7, neuron: { uid: 3 } },
      0,
    );
    assert.equal(withRow.mechid, 0);
    assert.deepEqual(withRow.neuron, { uid: 3, mechid: 0 });

    const absent = stamp({ schema_version: 1, netuid: 7, neuron: null }, 0);
    assert.equal(absent.mechid, 0);
    // "Absent from the snapshot" has no mechanism to report.
    assert.equal(absent.neuron, null);
  });

  test("a payload without neuron rows gains only the top-level echo", () => {
    const card = stamp(
      { schema_version: 1, netuid: 7, window: "7d", weight_sets: 0 },
      0,
    );
    assert.equal(card.mechid, 0);
    assert.equal("neurons" in card, false);
  });
});

describe("mechanismScopeMessage / WEIGHTS_MECHANISM_SCOPE_MESSAGE", () => {
  test("names the subnet's bound and the issue", () => {
    assert.match(
      mechanismScopeMessage(2),
      /^mechid must be an integer between 0 and 1: the subnet runs 2 /,
    );
    assert.match(mechanismScopeMessage(0), /between 0 and 0/);
    assert.match(mechanismScopeMessage(2), /#13162/);
  });

  test("the weights card is mechanism 0's alone", () => {
    assert.match(WEIGHTS_MECHANISM_SCOPE_MESSAGE, /mechid must be 0/);
    assert.match(WEIGHTS_MECHANISM_SCOPE_MESSAGE, /#13162/);
  });
});

// The per-subnet bound reads the mechanisms registry
// (src/subnet-mechanisms.ts) through its store seam.
describe("subnetMechanismCount / mechanismScopeError", () => {
  const registry = (rows: Record<string, unknown>[] | Error) => {
    const calls: number[] = [];
    const env = {
      SUBNET_MECHANISMS_STORE: {
        rows: async (netuid: number) => {
          calls.push(netuid);
          if (rows instanceof Error) throw rows;
          return rows;
        },
      },
    };
    return { calls, env };
  };

  test("the count is the highest registered mechid plus one", async () => {
    const { env } = registry([{ mechid: 0 }, { mechid: 1 }]);
    assert.equal(await subnetMechanismCount(env, 12), 2);
  });

  test("a registry row no runtime can hold counts for nothing", async () => {
    const { env } = registry([
      { mechid: 0 },
      { mechid: 16 },
      { mechid: "x" },
      { mechid: 1.5 },
    ]);
    assert.equal(await subnetMechanismCount(env, 12), 1);
  });

  test("an empty, unbound or failing registry admits mechanism 0 alone", async () => {
    assert.equal(await subnetMechanismCount({}, 12), 1);
    assert.equal(await subnetMechanismCount(registry([]).env, 12), 1);
    assert.equal(
      await subnetMechanismCount(registry(new Error("down")).env, 12),
      1,
    );
  });

  test("a registered mechanism is servable; one past the count is the 400 sentence", async () => {
    const { env } = registry([{ mechid: 0 }, { mechid: 1 }]);
    assert.equal(await mechanismScopeError(env, 12, 1), null);
    assert.equal(
      await mechanismScopeError(env, 12, 2),
      mechanismScopeMessage(2),
    );
  });

  test("unscoped and mechanism 0 never read the registry", async () => {
    const { calls, env } = registry([{ mechid: 0 }]);
    assert.equal(await mechanismScopeError(env, 12, null), null);
    assert.equal(await mechanismScopeError(env, 12, undefined), null);
    assert.equal(await mechanismScopeError(env, 12, 0), null);
    assert.deepEqual(calls, []);
  });

  test("mechanism 1 on a single-mechanism subnet is refused, never served empty", async () => {
    const { env } = registry([{ mechid: 0 }]);
    assert.equal(
      await mechanismScopeError(env, 1, 1),
      mechanismScopeMessage(1),
    );
  });
});
