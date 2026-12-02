import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  FEED_MAX_AGE_MS,
  feedFrom,
  issueBody,
  issueKey,
  LANE_ALARM_LABEL,
  MAX_OPENS_PER_RUN,
  planIssueSync,
  syncLaneAlarmIssues,
  type Feed,
  type FeedAlarm,
  type IssueRef,
} from "../scripts/lane-alarm-issues.ts";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const FRESH = new Date(NOW - 60_000).toISOString();

function alarm(over: Partial<FeedAlarm> = {}): FeedAlarm {
  return {
    key: "a",
    state: "stale",
    title: "alarm(lane): a",
    summary: "a is stale",
    body: "a has been stale for 2 days",
    observed_at: FRESH,
    acknowledge_on_close: false,
    ...over,
  };
}

function feed(over: Partial<Feed> = {}): Feed {
  return { generated_at: FRESH, alarms: [], cleared: [], ...over };
}

function issue(over: Partial<IssueRef> = {}): IssueRef {
  return {
    number: 1,
    title: "alarm(lane): a",
    body: null,
    closed_at: null,
    ...over,
  };
}

describe("issueKey", () => {
  test("reads the marker first, then an alarm title, else nothing", () => {
    assert.equal(
      issueKey(issue({ title: "x", body: issueBody(alarm({ key: "k/1" })) })),
      "k/1",
    );
    assert.equal(issueKey(issue({ title: "alarm(lane): legacy " })), "legacy");
    assert.equal(issueKey(issue({ title: "unrelated" })), null);
  });
});

describe("feedFrom", () => {
  test("returns the feed when it is present, well formed and fresh", () => {
    const f = feed({ alarms: [alarm()] });
    assert.deepEqual(feedFrom({ data: { lane_alarms: f } }, NOW), f);
  });

  test("anything else is a reason to do nothing", () => {
    for (const body of [
      null,
      {},
      { data: {} },
      { data: { lane_alarms: null } },
    ]) {
      assert.match(
        (feedFrom(body, NOW) as { reason: string }).reason,
        /no lane_alarms/,
      );
    }
    assert.match(
      (
        feedFrom({ data: { lane_alarms: { alarms: [] } } }, NOW) as {
          reason: string;
        }
      ).reason,
      /malformed/,
    );
    for (const generated_at of [
      new Date(NOW - FEED_MAX_AGE_MS - 1).toISOString(),
      new Date(NOW + 60_000).toISOString(),
      "not a date",
    ]) {
      assert.match(
        (
          feedFrom({ data: { lane_alarms: feed({ generated_at }) } }, NOW) as {
            reason: string;
          }
        ).reason,
        /stale/,
      );
    }
  });
});

describe("planIssueSync", () => {
  test("opens one issue for a new alarm, with both markers", () => {
    const actions = planIssueSync(feed({ alarms: [alarm()] }), [], []);
    assert.deepEqual(actions, [
      {
        kind: "open",
        key: "a",
        title: "alarm(lane): a",
        body: issueBody(alarm()),
      },
    ]);
    assert.match(issueBody(alarm()), /<!-- lane-alarm key=a -->/);
    assert.match(issueBody(alarm()), /<!-- lane-alarm state=stale -->/);
  });

  test("an open issue in the same state is left alone; a changed state comments once", () => {
    const open = [issue({ number: 7, body: issueBody(alarm()) })];
    assert.deepEqual(planIssueSync(feed({ alarms: [alarm()] }), open, []), []);
    const moved = alarm({ state: "silent", summary: "a went silent" });
    assert.deepEqual(planIssueSync(feed({ alarms: [moved] }), open, []), [
      {
        kind: "comment",
        key: "a",
        issue: 7,
        comment: "a went silent",
        body: issueBody(moved),
      },
    ]);
  });

  test("an issue filed without a marker is matched by its title and brought up to date", () => {
    const actions = planIssueSync(
      feed({ alarms: [alarm()] }),
      [issue({ number: 9, body: "filed in-process" })],
      [],
    );
    assert.deepEqual(
      actions.map((a) => [a.kind, "issue" in a ? a.issue : null]),
      [["comment", 9]],
    );
  });

  test("the first open issue of a key wins; unrelated issues are ignored", () => {
    const actions = planIssueSync(
      feed({ cleared: [{ key: "a", comment: "recovered" }] }),
      [
        issue({ number: 3, title: "something else" }),
        issue({ number: 4 }),
        issue({ number: 5 }),
      ],
      [],
    );
    assert.deepEqual(actions, [
      { kind: "close", key: "a", issue: 4, comment: "recovered" },
    ]);
  });

  test("an acknowledged dead-letter alarm is not reopened until a newer observation", () => {
    const dlq = alarm({ acknowledge_on_close: true, observed_at: FRESH });
    const closedAfter = issue({
      body: issueBody(dlq),
      closed_at: new Date(NOW).toISOString(),
    });
    assert.deepEqual(
      planIssueSync(feed({ alarms: [dlq] }), [], [closedAfter]),
      [],
    );
    const closedBefore = issue({
      body: issueBody(dlq),
      closed_at: new Date(NOW - 3_600_000).toISOString(),
    });
    assert.equal(
      planIssueSync(feed({ alarms: [dlq] }), [], [closedBefore])[0]?.kind,
      "open",
    );
    // A closed issue does not acknowledge a lane that is not dead-letter.
    assert.equal(
      planIssueSync(feed({ alarms: [alarm()] }), [], [closedAfter])[0]?.kind,
      "open",
    );
  });

  test("caps opens per run", () => {
    const alarms = Array.from({ length: MAX_OPENS_PER_RUN + 3 }, (_, i) =>
      alarm({ key: `l${i}`, title: `alarm(lane): l${i}` }),
    );
    const actions = planIssueSync(feed({ alarms }), [], []);
    assert.equal(actions.length, MAX_OPENS_PER_RUN);
  });

  test("closes only a cleared key with an open issue that is not also alarming", () => {
    const actions = planIssueSync(
      feed({
        alarms: [alarm({ key: "b", title: "alarm(lane): b" })],
        cleared: [
          { key: "a", comment: "a recovered" },
          { key: "b", comment: "b recovered" },
          { key: "c", comment: "c recovered" },
        ],
      }),
      [
        issue({ number: 1, title: "alarm(lane): a" }),
        issue({
          number: 2,
          title: "alarm(lane): b",
          body: issueBody(alarm({ key: "b" })),
        }),
      ],
      [],
    );
    assert.deepEqual(actions, [
      { kind: "close", key: "a", issue: 1, comment: "a recovered" },
    ]);
  });
});

/** A fetch double: the self-health answer, then GitHub routed by method+path. */
function fakeFetch(
  selfHealth: (() => Response | Promise<Response>)[],
  github: Record<string, (body: unknown) => Response> = {},
) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  let healthCalls = 0;
  const impl = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    if (url.endsWith("/api/v1/self-health")) {
      const next = selfHealth[Math.min(healthCalls, selfHealth.length - 1)]!;
      healthCalls += 1;
      return next();
    }
    const path = url.replace("https://api.github.com", "").split("?")[0];
    const handler = github[`${method} ${path}`];
    if (!handler) return new Response("{}", { status: 200 });
    return handler(body);
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("syncLaneAlarmIssues", () => {
  const sleeps: number[] = [];
  const base = {
    repo: "o/r",
    token: "t",
    apiBase: "https://api.example",
    now: () => NOW,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    log: () => {},
  };

  test("an unreachable endpoint is a no-op after its retries, never a mass close", async () => {
    sleeps.length = 0;
    const { impl, calls } = fakeFetch([
      () => {
        throw new Error("ECONNREFUSED");
      },
      () => new Response("down", { status: 503 }),
    ]);
    const out = await syncLaneAlarmIssues({ ...base, fetchImpl: impl });
    assert.deepEqual(out.actions, []);
    assert.match(out.skipped!, /unreachable \(HTTP 503\)/);
    assert.equal(calls.length, 3);
    assert.ok(calls.every((c) => c.url.startsWith("https://api.example")));
    assert.equal(sleeps.length, 2);
  });

  test("a non-Error throw is still reported as the reason", async () => {
    const { impl } = fakeFetch([
      () => {
        throw "socket hang up";
      },
    ]);
    const out = await syncLaneAlarmIssues({ ...base, fetchImpl: impl });
    assert.match(out.skipped!, /socket hang up/);
  });

  test("a stale feed touches no issue", async () => {
    const { impl, calls } = fakeFetch([
      () =>
        json({
          data: {
            lane_alarms: feed({
              generated_at: new Date(NOW - FEED_MAX_AGE_MS - 1).toISOString(),
              cleared: [{ key: "a", comment: "x" }],
            }),
          },
        }),
    ]);
    const out = await syncLaneAlarmIssues({ ...base, fetchImpl: impl });
    assert.match(out.skipped!, /stale/);
    assert.equal(calls.length, 1);
  });

  test("opens, comments and closes against the repository's issues", async () => {
    const dlq = alarm({
      key: "probe-jobs-dlq",
      title: "alarm(lane): probe-jobs-dlq",
      acknowledge_on_close: true,
    });
    const moved = alarm({ key: "m", title: "alarm(lane): m", state: "silent" });
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      number: 1000 + i,
      title: `PR ${i}`,
      body: null,
      closed_at: null,
      pull_request: {},
    }));
    let openPage = 0;
    const { impl, calls } = fakeFetch(
      [
        () =>
          json({
            data: {
              lane_alarms: feed({
                alarms: [dlq, moved],
                cleared: [{ key: "c", comment: "c recovered" }],
              }),
            },
          }),
      ],
      {
        "GET /repos/o/r/issues": () => {
          openPage += 1;
          // Page 1 is full of pull requests, so the list reads page 2; the
          // closed list (asked because an alarm acknowledges) is page 3's call.
          if (openPage === 1) return json(page1);
          if (openPage === 2)
            return json([
              issue({
                number: 20,
                title: "alarm(lane): m",
                body: issueBody(alarm({ key: "m" })),
              }),
              issue({ number: 30, title: "alarm(lane): c" }),
            ]);
          return json([]);
        },
        [`GET /repos/o/r/labels/${LANE_ALARM_LABEL}`]: () =>
          new Response("{}", { status: 404 }),
        "POST /repos/o/r/labels": () => json({}, 201),
        "POST /repos/o/r/issues": () => json({ number: 40 }, 201),
        "PATCH /repos/o/r/issues/20": () => json({}),
        "PATCH /repos/o/r/issues/30": () => json({}),
        "POST /repos/o/r/issues/20/comments": () => json({}, 201),
        "POST /repos/o/r/issues/30/comments": () =>
          new Response(null, { status: 204 }),
      },
    );
    const out = await syncLaneAlarmIssues({ ...base, fetchImpl: impl });
    assert.equal(out.skipped, undefined);
    assert.deepEqual(
      out.actions.map((a) => `${a.kind} ${a.key}`),
      ["open probe-jobs-dlq", "comment m", "close c"],
    );
    const writes = calls
      .filter((c) => c.method !== "GET")
      .map((c) => `${c.method} ${c.url.replace("https://api.github.com", "")}`);
    assert.deepEqual(writes, [
      "POST /repos/o/r/labels",
      "POST /repos/o/r/issues",
      "POST /repos/o/r/issues/20/comments",
      "PATCH /repos/o/r/issues/20",
      "POST /repos/o/r/issues/30/comments",
      "PATCH /repos/o/r/issues/30",
    ]);
    const created = calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/repos/o/r/issues"),
    )!;
    assert.deepEqual((created.body as { labels: string[] }).labels, [
      LANE_ALARM_LABEL,
    ]);
    const closing = calls.find(
      (c) => c.method === "PATCH" && c.url.endsWith("/issues/30"),
    )!;
    assert.deepEqual(closing.body, {
      state: "closed",
      state_reason: "completed",
    });
    assert.ok(
      calls.some((c) => c.url.includes("state=closed")),
      "an acknowledging alarm reads the closed issues",
    );
  });

  test("an existing label is not recreated, and a nothing-to-do feed reads no closed issues", async () => {
    const { impl, calls } = fakeFetch(
      [() => json({ data: { lane_alarms: feed({ alarms: [alarm()] }) } })],
      {
        "GET /repos/o/r/issues": () => json([]),
        "POST /repos/o/r/issues": () => json({ number: 41 }, 201),
      },
    );
    const out = await syncLaneAlarmIssues({ ...base, fetchImpl: impl });
    assert.deepEqual(
      out.actions.map((a) => a.kind),
      ["open"],
    );
    assert.ok(!calls.some((c) => c.url.endsWith("/labels")));
    assert.ok(!calls.some((c) => c.url.includes("state=closed")));
  });

  test("a GitHub failure fails the run loudly", async () => {
    const { impl } = fakeFetch(
      [() => json({ data: { lane_alarms: feed() } })],
      { "GET /repos/o/r/issues": () => new Response("no", { status: 403 }) },
    );
    await assert.rejects(
      syncLaneAlarmIssues({ ...base, fetchImpl: impl }),
      /GitHub GET \/repos\/o\/r\/issues.*HTTP 403/,
    );
  });
});
