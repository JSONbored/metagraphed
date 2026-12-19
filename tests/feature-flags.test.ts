import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "vitest";
import {
  NATIVE_BACKGROUND_TELEMETRY_FLAG,
  POSTHOG_FLAGS_PATH,
  evaluateFeatureFlag,
  evaluateFeatureFlagSnapshot,
  evaluateNativeBackgroundTelemetry,
  evaluateNativeBackgroundTelemetrySnapshot,
  nativeBackgroundTelemetryEnabled,
  type EvaluateFeatureFlagDeps,
  type FeatureFlagSnapshotRequest,
} from "../src/feature-flags.ts";
import {
  MAX_FEATURE_FLAG_SNAPSHOT_FLAGS,
  POSTHOG_CAPTURE_PATH,
  POSTHOG_PROJECT_TOKEN_ENV,
} from "../src/usage-telemetry.ts";

interface FetchCall {
  url: string;
  init: RequestInit;
  body: { properties: Record<string, unknown> } & Record<string, unknown>;
}

interface FakeFetchOptions {
  onCall?: (call: FetchCall) => void;
  ok?: boolean;
  status?: number;
  flags?: Record<string, { enabled?: boolean }>;
  throws?: boolean;
  /** The capture endpoint fails on its own, independently of /flags. */
  captureThrows?: boolean;
}

// A minimal fetch stand-in -- records what it was handed and lets a test
// choose the PostHog /flags-shaped response (or a transport failure). The
// capture endpoint is routed separately so a test can assert the two calls
// (evaluation, then $feature_flag_called) independently.
function fakeFetch(options: FakeFetchOptions = {}): typeof fetch {
  const {
    onCall,
    ok = true,
    status = 200,
    flags,
    throws = false,
    captureThrows = false,
  } = options;
  return (async (url: string, init: RequestInit) => {
    if (throws) throw new Error("network unreachable");
    const call: FetchCall = { url, init, body: JSON.parse(String(init.body)) };
    onCall?.(call);
    if (String(url).endsWith(POSTHOG_CAPTURE_PATH)) {
      if (captureThrows) throw new Error("capture endpoint unreachable");
      return { ok: true, status: 200 } as Response;
    }
    return {
      ok,
      status,
      json: async () => ({ flags: flags ?? {} }),
    } as Response;
  }) as typeof fetch;
}

const captures = (calls: FetchCall[]) =>
  calls.filter((call) => String(call.url).endsWith(POSTHOG_CAPTURE_PATH));
const flagFetches = (calls: FetchCall[]) =>
  calls.filter((call) => String(call.url).endsWith(POSTHOG_FLAGS_PATH));

interface FakeKv {
  store: Map<string, string>;
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

function fakeKv(initial: Record<string, string> = {}): FakeKv {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value) {
      store.set(key, value);
    },
  };
}

function envWith(
  kv?: FakeKv,
  extra: Record<string, unknown> = {
    [POSTHOG_PROJECT_TOKEN_ENV]: "phc_test_token",
  },
): Env {
  return {
    ...extra,
    ...(kv ? { METAGRAPH_CONTROL: kv } : {}),
  } as unknown as Env;
}

// The cache key carries a digest of the evaluation identity -- the same
// derivation the module performs, so tests can seed and inspect entries.
const cacheKeyFor = (flagKey: string, identity: string) =>
  `feature-flag:${flagKey}:${createHash("sha256")
    .update(identity)
    .digest("hex")
    .slice(0, 16)}`;

describe("evaluateFeatureFlag", () => {
  test("unconfigured (no token) with no cache returns the caller's default, never fetches", async () => {
    const kv = fakeKv();
    const calls: FetchCall[] = [];
    const fetch = fakeFetch({ onCall: (c) => calls.push(c) });

    const result = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      true,
      envWith(kv, {}),
      { fetch, now: () => 1000 } satisfies EvaluateFeatureFlagDeps,
    );

    assert.equal(result, true);
    assert.deepEqual(calls, []);
  });

  test("falls back to globalThis.fetch and the real Date.now when no deps are injected", async () => {
    // No `deps` argument at all -- exercises the `deps.fetch ?? globalThis.fetch`
    // and `deps.now ?? Date.now` fallbacks real callers hit (only tests pass
    // overrides). Stubs globalThis.fetch for just this call so it never makes
    // a real network request.
    const originalFetch = globalThis.fetch;
    const calls: FetchCall[] = [];
    globalThis.fetch = fakeFetch({
      onCall: (c) => calls.push(c),
      flags: { "kill-switch": { enabled: true } },
    });

    try {
      const result = await evaluateFeatureFlag(
        "kill-switch",
        "metagraphed-worker",
        false,
        envWith(fakeKv()),
      );
      assert.equal(result, true);
      assert.equal(flagFetches(calls).length, 1);
      assert.equal(captures(calls).length, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("unconfigured with a stale cached value returns the cached value, not the default", async () => {
    const key = cacheKeyFor("kill-switch", "metagraphed-worker");
    const kv = fakeKv({
      [key]: JSON.stringify({ value: false, fetchedAt: 0 }),
    });

    const result = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      true,
      envWith(kv, {}),
      { fetch: fakeFetch(), now: () => 1_000_000 },
    );

    assert.equal(result, false);
  });

  test("fresh cache hit returns the cached value without fetching", async () => {
    const key = cacheKeyFor("kill-switch", "kill-switch-reader");
    const kv = fakeKv({
      [key]: JSON.stringify({ value: true, fetchedAt: 1000 }),
    });
    const calls: FetchCall[] = [];

    const result = await evaluateFeatureFlag(
      "kill-switch",
      "kill-switch-reader",
      false,
      envWith(kv),
      {
        fetch: fakeFetch({ onCall: (c) => calls.push(c) }),
        now: () => 1000 + 29_000,
      },
    );

    assert.equal(result, true);
    assert.deepEqual(calls, []);
  });

  test("a cache entry for one identity is invisible to another identity", async () => {
    // The identity-safety property the cache rework exists for: an entry
    // evaluated for one distinct_id must never be read back for another --
    // not while fresh, and not through the stale fallback.
    const keyA = cacheKeyFor("kill-switch", "identity-a");
    const kv = fakeKv({
      [keyA]: JSON.stringify({ value: true, fetchedAt: 1000 }),
    });
    const calls: FetchCall[] = [];

    // Fresh for B, who has no entry: a live fetch happens and returns false.
    const fresh = await evaluateFeatureFlag(
      "kill-switch",
      "identity-b",
      false,
      envWith(kv),
      {
        fetch: fakeFetch({
          onCall: (c) => calls.push(c),
          flags: { "kill-switch": { enabled: false } },
        }),
        now: () => 1000,
      },
    );
    assert.equal(fresh, false);

    // Stale for B with a failing endpoint: B falls back to B's OWN default,
    // never to A's cached true.
    const stale = await evaluateFeatureFlag(
      "kill-switch",
      "identity-b",
      false,
      envWith(kv),
      { fetch: fakeFetch({ throws: true }), now: () => 1_000_000 },
    );
    assert.equal(stale, false);

    // And A still reads A's own entry.
    const forA = await evaluateFeatureFlag(
      "kill-switch",
      "identity-a",
      false,
      envWith(kv),
      { fetch: fakeFetch({ throws: true }), now: () => 1_000_000 },
    );
    assert.equal(forA, true);

    const keys = [...kv.store.keys()].sort();
    assert.deepEqual(keys, [
      cacheKeyFor("kill-switch", "identity-a"),
      cacheKeyFor("kill-switch", "identity-b"),
    ]);
  });

  test("a cached entry that is not the written shape is ambiguous state, not data", async () => {
    // A malformed entry must fail closed to the declared default rather than
    // return whatever was found -- and a live evaluation replaces it.
    const key = cacheKeyFor("kill-switch", "metagraphed-worker");
    for (const malformed of [
      JSON.stringify({ value: "yes", fetchedAt: 1000 }),
      JSON.stringify({ value: true, fetchedAt: "yesterday" }),
      JSON.stringify({ value: true }),
      JSON.stringify("true"),
      // Not JSON at all: the read parses the raw stored text itself, so a
      // corrupted entry fails closed the same way a wrong-shaped one does.
      "{oops",
    ]) {
      const kv = fakeKv({ [key]: malformed });
      const result = await evaluateFeatureFlag(
        "kill-switch",
        "metagraphed-worker",
        true,
        envWith(kv),
        {
          fetch: fakeFetch({ flags: { "kill-switch": { enabled: false } } }),
          now: () => 1000,
        },
      );
      // The malformed entry was not trusted: the live verdict (false)
      // resolved and replaced it.
      assert.equal(result, false, `malformed entry ${malformed}`);
      assert.deepEqual(JSON.parse(kv.store.get(key) as string), {
        value: false,
        fetchedAt: 1000,
      });
    }
  });

  test("an ambiguous malformed entry is replaced by a successful evaluation", async () => {
    const key = cacheKeyFor("kill-switch", "metagraphed-worker");
    const kv = fakeKv({
      [key]: JSON.stringify({ value: "yes", fetchedAt: 1000 }),
    });
    const fetch = fakeFetch({
      flags: { "kill-switch": { enabled: true } },
    });

    const result = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      false,
      envWith(kv),
      { fetch, now: () => 1000 },
    );

    assert.equal(result, true);
    assert.deepEqual(JSON.parse(kv.store.get(key) as string), {
      value: true,
      fetchedAt: 1000,
    });
  });

  test("expired cache triggers a live fetch and refreshes the cache", async () => {
    const key = cacheKeyFor("kill-switch", "metagraphed-worker");
    const kv = fakeKv({
      [key]: JSON.stringify({ value: false, fetchedAt: 1000 }),
    });
    const calls: FetchCall[] = [];
    const fetch = fakeFetch({
      onCall: (c) => calls.push(c),
      flags: { "kill-switch": { enabled: true } },
    });

    const result = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      false,
      envWith(kv),
      { fetch, now: () => 1000 + 30_001 },
    );

    assert.equal(result, true);
    assert.equal(flagFetches(calls).length, 1);
    assert.equal(
      flagFetches(calls)[0]!.url,
      `https://us.i.posthog.com${POSTHOG_FLAGS_PATH}`,
    );
    assert.deepEqual(flagFetches(calls)[0]!.body, {
      api_key: "phc_test_token",
      distinct_id: "metagraphed-worker",
    });
    assert.deepEqual(JSON.parse(kv.store.get(key) as string), {
      value: true,
      fetchedAt: 1000 + 30_001,
    });
  });

  test("a flag absent from a well-formed response is ambiguous and fails closed to the declared default", async () => {
    // PostHog answered, but not for THIS flag: a rollout that has not been
    // created (or was deleted). The declared default is the one answer the
    // caller attested to, so that is what resolves -- which is what lets a
    // default-enabled rollout ship before its flag exists in the dashboard.
    const kv = fakeKv();
    const calls: FetchCall[] = [];
    const fetch = fakeFetch({
      onCall: (c) => calls.push(c),
      flags: { "some-other-flag": { enabled: true } },
    });

    const result = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      true,
      envWith(kv),
      { fetch, now: () => 1000 },
    );

    assert.equal(result, true);
    // Nothing was cached: the next evaluation asks again.
    assert.deepEqual([...kv.store.keys()], []);
  });

  test("an absent flag with a last-known-good cached value keeps that value", async () => {
    const key = cacheKeyFor("kill-switch", "metagraphed-worker");
    const kv = fakeKv({
      [key]: JSON.stringify({ value: false, fetchedAt: 0 }),
    });
    const fetch = fakeFetch({ flags: {} });

    const result = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      true,
      envWith(kv),
      { fetch, now: () => 1_000_000 },
    );

    assert.equal(result, false);
  });

  test("a present entry with a non-boolean verdict is ambiguous and fails closed", async () => {
    const kv = fakeKv();
    const fetch = fakeFetch({
      flags: { "kill-switch": {} },
    });

    const result = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      true,
      envWith(kv),
      { fetch, now: () => 1000 },
    );

    assert.equal(result, true);
    assert.deepEqual([...kv.store.keys()], []);
  });

  test("a network failure falls back to the default when no cache exists, and logs", async () => {
    const kv = fakeKv();
    const fetch = fakeFetch({ throws: true });
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => errors.push(args);

    try {
      const result = await evaluateFeatureFlag(
        "kill-switch",
        "metagraphed-worker",
        true,
        envWith(kv),
        { fetch, now: () => 1000 },
      );
      assert.equal(result, true);
      assert.equal(errors.length, 1);
      assert.match(String(errors[0][0]), /evaluate\("kill-switch"\) failed/);
    } finally {
      console.error = originalError;
    }
  });

  test("a network failure with a stale cache falls back to the cached value, not the default", async () => {
    const key = cacheKeyFor("kill-switch", "metagraphed-worker");
    const kv = fakeKv({
      [key]: JSON.stringify({ value: false, fetchedAt: 1000 }),
    });
    const fetch = fakeFetch({ throws: true });
    const originalError = console.error;
    console.error = () => {};

    try {
      const result = await evaluateFeatureFlag(
        "kill-switch",
        "metagraphed-worker",
        true,
        envWith(kv),
        { fetch, now: () => 1000 + 30_001 },
      );
      assert.equal(result, false);
    } finally {
      console.error = originalError;
    }
  });

  test("a non-2xx response is treated the same as a network failure", async () => {
    const kv = fakeKv();
    const fetch = fakeFetch({ ok: false, status: 500 });
    const originalError = console.error;
    console.error = () => {};

    try {
      const result = await evaluateFeatureFlag(
        "kill-switch",
        "metagraphed-worker",
        true,
        envWith(kv),
        { fetch, now: () => 1000 },
      );
      assert.equal(result, true);
    } finally {
      console.error = originalError;
    }
  });

  test("a missing METAGRAPH_CONTROL binding degrades to a live fetch every call, never throws", async () => {
    const fetch = fakeFetch({ flags: { "kill-switch": { enabled: true } } });

    const result = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      false,
      envWith(undefined),
      { fetch, now: () => 1000 },
    );

    assert.equal(result, true);
  });

  test("a KV read failure is treated as a cache miss, not a thrown error", async () => {
    const kv: FakeKv = {
      store: new Map(),
      async get(): Promise<string | null> {
        throw new Error("kv unavailable");
      },
      async put() {},
    };
    const fetch = fakeFetch({ flags: { "kill-switch": { enabled: true } } });

    const result = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      false,
      envWith(kv),
      { fetch, now: () => 1000 },
    );

    assert.equal(result, true);
  });

  test("a KV write failure never prevents the already-resolved value from being returned", async () => {
    const kv = fakeKv();
    kv.put = async () => {
      throw new Error("kv unavailable");
    };
    const fetch = fakeFetch({ flags: { "kill-switch": { enabled: true } } });

    const result = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      false,
      envWith(kv),
      { fetch, now: () => 1000 },
    );

    assert.equal(result, true);
  });
});

describe("feature flag analytics", () => {
  test("a live evaluation reports $feature_flag_called with the evaluated snapshot", async () => {
    const calls: FetchCall[] = [];
    const fetch = fakeFetch({
      onCall: (c) => calls.push(c),
      flags: { "kill-switch": { enabled: true } },
    });

    const result = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      false,
      envWith(fakeKv()),
      { fetch, now: () => 1000 },
    );

    assert.equal(result, true);
    const capture = captures(calls)[0]!;
    assert.equal(
      capture.url,
      `https://us.i.posthog.com${POSTHOG_CAPTURE_PATH}`,
    );
    assert.equal(capture.body.event, "$feature_flag_called");
    assert.equal(capture.body.distinct_id, "metagraphed-worker");
    assert.equal(capture.body.properties.$feature_flag, "kill-switch");
    assert.equal(capture.body.properties.$feature_flag_response, true);
    assert.equal(capture.body.properties["$feature/kill-switch"], true);
    assert.deepEqual(capture.body.properties.$active_feature_flags, [
      "kill-switch",
    ]);
    // Anonymous operational identity: never a person profile.
    assert.equal(capture.body.properties.$process_person_profile, false);
    // Deployment dimensions, so a rollout can be pinned to a deploy.
    assert.equal(capture.body.properties.environment, "development");
  });

  test("a cache hit never reports the evaluation", async () => {
    const key = cacheKeyFor("kill-switch", "metagraphed-worker");
    const kv = fakeKv({
      [key]: JSON.stringify({ value: true, fetchedAt: 1000 }),
    });
    const calls: FetchCall[] = [];

    await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      false,
      envWith(kv),
      {
        fetch: fakeFetch({ onCall: (c) => calls.push(c) }),
        now: () => 1000,
      },
    );

    assert.deepEqual(calls, []);
  });

  test("a failed or degraded evaluation never reports, and a capture failure never changes the result", async () => {
    // Network failure: no evaluation reached PostHog, so nothing is reported.
    const failureCalls: FetchCall[] = [];
    const failed = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      false,
      envWith(fakeKv()),
      {
        fetch: fakeFetch({ throws: true, onCall: (c) => failureCalls.push(c) }),
        now: () => 1000,
      },
    );
    assert.equal(failed, false);
    assert.deepEqual(captures(failureCalls), []);

    // The capture endpoint failing on its own must not flip the evaluation.
    const captureFailureCalls: FetchCall[] = [];
    const originalError = console.error;
    console.error = () => {};
    try {
      const evaluated = await evaluateFeatureFlag(
        "kill-switch",
        "metagraphed-worker",
        false,
        envWith(fakeKv()),
        {
          fetch: fakeFetch({
            onCall: (c) => captureFailureCalls.push(c),
            captureThrows: true,
            flags: { "kill-switch": { enabled: true } },
          }),
          now: () => 1000,
        },
      );
      assert.equal(evaluated, true);
      assert.equal(captures(captureFailureCalls).length, 1);
    } finally {
      console.error = originalError;
    }
  });
});

describe("evaluateFeatureFlagSnapshot", () => {
  test("evaluates the bounded set and returns the snapshot in input order", async () => {
    const calls: FetchCall[] = [];
    const fetch = fakeFetch({
      onCall: (c) => calls.push(c),
      flags: {
        "flag-on": { enabled: true },
        "flag-off": { enabled: false },
      },
    });

    const snapshot = await evaluateFeatureFlagSnapshot(
      [
        { key: "flag-on", defaultValue: false },
        { key: "flag-off", defaultValue: true },
        { key: "flag-unknown", defaultValue: true },
      ],
      "metagraphed-worker",
      envWith(fakeKv()),
      { fetch, now: () => 1000 },
    );

    assert.deepEqual(snapshot, {
      "flag-on": true,
      "flag-off": false,
      "flag-unknown": true,
    });
  });

  test("an unconfigured environment resolves every declared default without fetching", async () => {
    const calls: FetchCall[] = [];
    const snapshot = await evaluateFeatureFlagSnapshot(
      [{ key: "flag-on", defaultValue: true }],
      "metagraphed-worker",
      envWith(fakeKv(), {}),
      { fetch: fakeFetch({ onCall: (c) => calls.push(c) }), now: () => 1000 },
    );
    assert.deepEqual(snapshot, { "flag-on": true });
    assert.deepEqual(calls, []);
  });

  test("deduplicates, trims, skips unusable keys and caps the set", async () => {
    const requests: FeatureFlagSnapshotRequest[] = [
      { key: "  spaced  ", defaultValue: false },
      { key: "spaced", defaultValue: true }, // duplicate after trim
      { key: "", defaultValue: false }, // empty
      { key: "   ", defaultValue: false }, // whitespace
      { key: "x".repeat(300), defaultValue: false }, // overlong
      { key: "kept", defaultValue: true },
      ...(Array.from(
        { length: MAX_FEATURE_FLAG_SNAPSHOT_FLAGS },
        (_, index) => ({ key: `bulk-${index}`, defaultValue: false }),
      ) as FeatureFlagSnapshotRequest[]),
      { key: "over-the-cap", defaultValue: false }, // beyond the cap
    ];
    const calls: FetchCall[] = [];

    const snapshot = await evaluateFeatureFlagSnapshot(
      requests,
      "metagraphed-worker",
      envWith(fakeKv()),
      { fetch: fakeFetch({ onCall: (c) => calls.push(c) }), now: () => 1000 },
    );

    assert.equal(Object.keys(snapshot).length, MAX_FEATURE_FLAG_SNAPSHOT_FLAGS);
    assert.equal(snapshot.spaced, false); // first occurrence wins
    assert.equal(snapshot.kept, true);
    assert.equal(snapshot["over-the-cap"], undefined);
    assert.equal(snapshot["x".repeat(300)], undefined);
    // Exactly the kept flags were fetched, once each.
    assert.equal(flagFetches(calls).length, MAX_FEATURE_FLAG_SNAPSHOT_FLAGS);
  });

  test("a non-array request yields an empty snapshot instead of throwing", async () => {
    const snapshot = await evaluateFeatureFlagSnapshot(
      undefined as unknown as FeatureFlagSnapshotRequest[],
      "metagraphed-worker",
      envWith(fakeKv()),
      { fetch: fakeFetch(), now: () => 1000 },
    );
    assert.deepEqual(snapshot, {});
  });
});

// The featureFlagSnapshotProperties tests live in usage-telemetry.test.ts,
// with the helper itself (#14205 moved the $feature/* projection to the
// module that owns event-property assembly).

describe("native background telemetry switch", () => {
  test("the switch is default-enabled and admits everything the evaluation cannot answer", () => {
    assert.equal(nativeBackgroundTelemetryEnabled(undefined), true);
    assert.equal(nativeBackgroundTelemetryEnabled(null), true);
    assert.equal(nativeBackgroundTelemetryEnabled({}), true);
    assert.equal(
      nativeBackgroundTelemetryEnabled({
        [NATIVE_BACKGROUND_TELEMETRY_FLAG]: true,
      }),
      true,
    );
    assert.equal(
      nativeBackgroundTelemetryEnabled({
        [NATIVE_BACKGROUND_TELEMETRY_FLAG]: false,
      }),
      false,
    );
  });

  test("evaluates the switch snapshot: declared default when unconfigured, live verdict when configured", async () => {
    const unconfigured = await evaluateNativeBackgroundTelemetrySnapshot(
      envWith(fakeKv(), {}),
      { fetch: fakeFetch(), now: () => 1000 },
    );
    assert.deepEqual(unconfigured, {
      [NATIVE_BACKGROUND_TELEMETRY_FLAG]: true,
    });

    const calls: FetchCall[] = [];
    const configured = await evaluateNativeBackgroundTelemetrySnapshot(
      envWith(fakeKv()),
      {
        fetch: fakeFetch({
          onCall: (c) => calls.push(c),
          flags: { [NATIVE_BACKGROUND_TELEMETRY_FLAG]: { enabled: false } },
        }),
        now: () => 1000,
      },
    );
    assert.deepEqual(configured, { [NATIVE_BACKGROUND_TELEMETRY_FLAG]: false });
    assert.equal(flagFetches(calls).length, 1);
  });
});

describe("evaluateNativeBackgroundTelemetry", () => {
  test("a live verdict populates both the gate snapshot and the resolved map", async () => {
    for (const enabled of [true, false]) {
      const calls: FetchCall[] = [];
      const evaluation = await evaluateNativeBackgroundTelemetry(
        envWith(fakeKv()),
        {
          fetch: fakeFetch({
            onCall: (c) => calls.push(c),
            flags: { [NATIVE_BACKGROUND_TELEMETRY_FLAG]: { enabled } },
          }),
          now: () => 1000,
        },
      );
      assert.deepEqual(evaluation, {
        snapshot: { [NATIVE_BACKGROUND_TELEMETRY_FLAG]: enabled },
        resolved: { [NATIVE_BACKGROUND_TELEMETRY_FLAG]: enabled },
      });
      assert.equal(flagFetches(calls).length, 1);
    }
  });

  test("a fresh cache hit resolves without fetching", async () => {
    const key = cacheKeyFor(
      NATIVE_BACKGROUND_TELEMETRY_FLAG,
      "metagraphed-worker",
    );
    const kv = fakeKv({
      [key]: JSON.stringify({ value: true, fetchedAt: 1000 }),
    });
    const calls: FetchCall[] = [];
    const evaluation = await evaluateNativeBackgroundTelemetry(envWith(kv), {
      fetch: fakeFetch({ onCall: (c) => calls.push(c) }),
      now: () => 1000 + 29_000,
    });
    assert.deepEqual(evaluation, {
      snapshot: { [NATIVE_BACKGROUND_TELEMETRY_FLAG]: true },
      resolved: { [NATIVE_BACKGROUND_TELEMETRY_FLAG]: true },
    });
    assert.deepEqual(calls, []);
  });

  test("degraded paths keep the gate snapshot but leave the resolved map empty", async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      // Unconfigured: declared default for the gate, nothing resolved.
      const unconfigured = await evaluateNativeBackgroundTelemetry(
        envWith(fakeKv(), {}),
        { fetch: fakeFetch(), now: () => 1000 },
      );
      assert.deepEqual(unconfigured, {
        snapshot: { [NATIVE_BACKGROUND_TELEMETRY_FLAG]: true },
        resolved: {},
      });

      // Unreachable endpoint: the declared default admits, nothing resolved.
      const unreachable = await evaluateNativeBackgroundTelemetry(
        envWith(fakeKv()),
        { fetch: fakeFetch({ throws: true }), now: () => 1000 },
      );
      assert.deepEqual(unreachable, {
        snapshot: { [NATIVE_BACKGROUND_TELEMETRY_FLAG]: true },
        resolved: {},
      });

      // Unknown flag and non-boolean verdict: the same fail-closed shape.
      const ambiguousFlags: Record<string, { enabled?: boolean }>[] = [
        {},
        { [NATIVE_BACKGROUND_TELEMETRY_FLAG]: {} },
      ];
      for (const flags of ambiguousFlags) {
        const ambiguous = await evaluateNativeBackgroundTelemetry(
          envWith(fakeKv()),
          { fetch: fakeFetch({ flags }), now: () => 1000 },
        );
        assert.deepEqual(ambiguous, {
          snapshot: { [NATIVE_BACKGROUND_TELEMETRY_FLAG]: true },
          resolved: {},
        });
      }

      // Stale cache fallback after a failure: the cached value admits the
      // gate, but the verdict is last-known-good, not confirmed now.
      const staleKey = cacheKeyFor(
        NATIVE_BACKGROUND_TELEMETRY_FLAG,
        "metagraphed-worker",
      );
      const staleKv = fakeKv({
        [staleKey]: JSON.stringify({ value: false, fetchedAt: 1000 }),
      });
      const stale = await evaluateNativeBackgroundTelemetry(envWith(staleKv), {
        fetch: fakeFetch({ throws: true }),
        now: () => 1000 + 30_001,
      });
      assert.deepEqual(stale, {
        snapshot: { [NATIVE_BACKGROUND_TELEMETRY_FLAG]: false },
        resolved: {},
      });
    } finally {
      console.error = originalError;
    }
  });
});

describe("feature flag cache bindings", () => {
  test("a KV binding that can read but not write degrades to a live fetch every call", async () => {
    const kv: FakeKv = {
      store: new Map(),
      async get(key) {
        return kv.store.get(key) ?? null;
      },
      async put() {
        throw new Error("kv unavailable");
      },
    };
    // Hide put entirely: the binding offers only get.
    const readOnly = {
      get: kv.get,
    } as unknown as FakeKv;
    const calls: FetchCall[] = [];
    const fetch = fakeFetch({
      onCall: (c) => calls.push(c),
      flags: { "kill-switch": { enabled: true } },
    });
    const env = envWith(readOnly as FakeKv);

    const first = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      false,
      env,
      { fetch, now: () => 1000 },
    );
    assert.equal(first, true);
    const second = await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      false,
      env,
      { fetch, now: () => 1000 },
    );
    assert.equal(second, true);
    // Nothing could be written, so both calls went to the endpoint.
    assert.equal(flagFetches(calls).length, 2);
  });

  test("the evaluation report carries the deployment release when the runtime stamps one", async () => {
    const calls: FetchCall[] = [];
    const fetch = fakeFetch({
      onCall: (c) => calls.push(c),
      flags: { "kill-switch": { enabled: true } },
    });

    await evaluateFeatureFlag(
      "kill-switch",
      "metagraphed-worker",
      false,
      envWith(fakeKv(), {
        [POSTHOG_PROJECT_TOKEN_ENV]: "phc_test_token",
        METAGRAPH_RELEASE: "rev-1",
      }),
      { fetch, now: () => 1000 },
    );

    const capture = captures(calls)[0]!;
    assert.equal(capture.body.properties.environment, "production");
    assert.equal(capture.body.properties.release, "rev-1");
  });
});

describe("evaluateFeatureFlagSnapshot input hardening", () => {
  test("nullish and non-string entries are skipped, not evaluated", async () => {
    const calls: FetchCall[] = [];
    const snapshot = await evaluateFeatureFlagSnapshot(
      [
        null,
        undefined,
        { key: 7 },
        { key: "kept", defaultValue: true },
      ] as unknown as FeatureFlagSnapshotRequest[],
      "metagraphed-worker",
      envWith(fakeKv()),
      { fetch: fakeFetch({ onCall: (c) => calls.push(c) }), now: () => 1000 },
    );
    assert.deepEqual(snapshot, { kept: true });
    assert.equal(flagFetches(calls).length, 1);
  });
});
