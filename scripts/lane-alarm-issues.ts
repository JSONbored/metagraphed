import { fileURLToPath } from "node:url";

// The lane alarm's delivery, from the public repository's own Actions.
//
// The producer decides what alarms and what recovered (src/lane-alarm.ts) and
// publishes it as `lane_alarms` on GET /api/v1/self-health. This reads that
// feed and files it here with the workflow's own GITHUB_TOKEN, so no
// deployment holds a credential that can write issues.
//
// It decides nothing about lanes. Every rule below is about issues: one per
// key, a comment only when the finding's state changes, a close only for a
// lane the feed names as cleared. And it does NOTHING when the feed cannot be
// read, is null, or is stale: an outage must never read as "every lane
// recovered" and close everything.

const DEFAULT_API_BASE = "https://api.metagraph.sh";
const GITHUB_API = "https://api.github.com";
export const LANE_ALARM_TITLE_PREFIX = "alarm(lane): ";
export const LANE_ALARM_LABEL = "lane-alarm";
/** The producer's own bound (src/lane-alarm.ts LANE_ALARM_FEED_MAX_AGE_MS),
 * asked again here because the response this reads may be edge-cached. */
export const FEED_MAX_AGE_MS = 2 * 60 * 60 * 1000;
/** At most this many issues opened per run: a platform-wide outage is reported
 * by its first few lanes, and a bug here cannot flood the tracker. */
export const MAX_OPENS_PER_RUN = 8;
const FETCH_ATTEMPTS = 3;
const RETRY_DELAY_MS = 20_000;
const LIST_PAGES = 5;

export interface FeedAlarm {
  key: string;
  state: string;
  title: string;
  summary: string;
  body: string;
  observed_at: string;
  acknowledge_on_close: boolean;
}

export interface FeedCleared {
  key: string;
  comment: string;
}

export interface Feed {
  generated_at: string;
  alarms: FeedAlarm[];
  cleared: FeedCleared[];
}

export interface IssueRef {
  number: number;
  title: string;
  body: string | null;
  closed_at: string | null;
}

export type IssueAction =
  | { kind: "open"; key: string; title: string; body: string }
  | {
      kind: "comment";
      key: string;
      issue: number;
      comment: string;
      body: string;
    }
  | { kind: "close"; key: string; issue: number; comment: string };

const KEY_MARKER = /<!-- lane-alarm key=(\S+) -->/;
const STATE_MARKER = /<!-- lane-alarm state=(\S+) -->/;

/** The body an issue carries: the producer's text, then the two markers this
 * script reads back -- the key it dedupes on, the state it compares. */
export function issueBody(alarm: FeedAlarm): string {
  return (
    `${alarm.body}\n\n` +
    `<!-- lane-alarm key=${encodeURIComponent(alarm.key)} -->\n` +
    `<!-- lane-alarm state=${encodeURIComponent(alarm.state)} -->`
  );
}

/** Which key an issue belongs to: its marker, else an alarm title (issues the
 * in-process path filed carry no marker), else none. */
export function issueKey(issue: IssueRef): string | null {
  const marked = KEY_MARKER.exec(issue.body ?? "");
  if (marked) return decodeURIComponent(marked[1]!);
  return issue.title.startsWith(LANE_ALARM_TITLE_PREFIX)
    ? issue.title.slice(LANE_ALARM_TITLE_PREFIX.length).trim()
    : null;
}

function issueState(issue: IssueRef): string | null {
  const marked = STATE_MARKER.exec(issue.body ?? "");
  return marked ? decodeURIComponent(marked[1]!) : null;
}

/**
 * The feed in a self-health body, or why there is none. Shape-checked only as
 * far as this script reads it; anything else is a reason to do nothing.
 */
export function feedFrom(
  body: unknown,
  nowMs: number,
): Feed | { reason: string } {
  const feed = (body as { data?: { lane_alarms?: unknown } } | null)?.data
    ?.lane_alarms as Partial<Feed> | null | undefined;
  if (!feed) return { reason: "self-health carries no lane_alarms feed" };
  if (!Array.isArray(feed.alarms) || !Array.isArray(feed.cleared)) {
    return { reason: "the lane_alarms feed is malformed" };
  }
  const age = nowMs - Date.parse(String(feed.generated_at));
  if (!(age >= 0 && age <= FEED_MAX_AGE_MS)) {
    return {
      reason: `the lane_alarms feed is stale (generated ${String(feed.generated_at)})`,
    };
  }
  return feed as Feed;
}

/**
 * What to do, from the feed and the tracker. Pure, so every rule is a test.
 *
 * - An alarm with an open issue gets a comment only when its state changed.
 * - An alarm with none opens one, unless it is acknowledged: a dead-letter
 *   lane's issue closed at or after its newest observation.
 * - A cleared key's open issue closes. A key in neither list is left alone.
 */
export function planIssueSync(
  feed: Feed,
  open: IssueRef[],
  closed: IssueRef[],
): IssueAction[] {
  const openByKey = new Map<string, IssueRef>();
  for (const issue of open) {
    const key = issueKey(issue);
    if (key !== null && !openByKey.has(key)) openByKey.set(key, issue);
  }
  const actions: IssueAction[] = [];
  let opens = 0;
  const alarming = new Set<string>();
  for (const alarm of feed.alarms) {
    alarming.add(alarm.key);
    const existing = openByKey.get(alarm.key);
    if (existing) {
      if (issueState(existing) === alarm.state) continue;
      actions.push({
        kind: "comment",
        key: alarm.key,
        issue: existing.number,
        comment: alarm.summary,
        body: issueBody(alarm),
      });
      continue;
    }
    if (
      alarm.acknowledge_on_close &&
      closed.some(
        (issue) =>
          issueKey(issue) === alarm.key &&
          Date.parse(String(issue.closed_at)) >= Date.parse(alarm.observed_at),
      )
    ) {
      continue;
    }
    if (opens >= MAX_OPENS_PER_RUN) continue;
    opens += 1;
    actions.push({
      kind: "open",
      key: alarm.key,
      title: alarm.title,
      body: issueBody(alarm),
    });
  }
  for (const cleared of feed.cleared) {
    if (alarming.has(cleared.key)) continue;
    const existing = openByKey.get(cleared.key);
    if (!existing) continue;
    actions.push({
      kind: "close",
      key: cleared.key,
      issue: existing.number,
      comment: cleared.comment,
    });
  }
  return actions;
}

type Fetch = typeof fetch;

async function readFeed(
  apiBase: string,
  fetchImpl: Fetch,
  nowMs: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<Feed | { reason: string }> {
  let last = "unreachable";
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(`${apiBase}/api/v1/self-health`, {
        headers: { accept: "application/json" },
      });
      if (response.ok) return feedFrom(await response.json(), nowMs());
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (attempt < FETCH_ATTEMPTS) await sleep(RETRY_DELAY_MS);
  }
  return { reason: `self-health is unreachable (${last})` };
}

function githubClient(repo: string, token: string, fetchImpl: Fetch) {
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
    "content-type": "application/json",
  };
  async function call(
    method: string,
    path: string,
    body?: unknown,
    allowMissing = false,
  ) {
    const response = await fetchImpl(`${GITHUB_API}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (allowMissing && response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(`GitHub ${method} ${path}: HTTP ${response.status}`);
    }
    return response.status === 204
      ? null
      : ((await response.json()) as unknown);
  }
  async function list(state: "open" | "closed"): Promise<IssueRef[]> {
    const out: IssueRef[] = [];
    for (let page = 1; page <= LIST_PAGES; page += 1) {
      const rows = (await call(
        "GET",
        `/repos/${repo}/issues?state=${state}&sort=updated&direction=desc&per_page=100&page=${page}`,
      )) as (IssueRef & { pull_request?: unknown })[];
      for (const row of rows) {
        if (!row.pull_request) out.push(row);
      }
      if (rows.length < 100) break;
    }
    return out;
  }
  /** The label every alarm issue carries, made once if the repository has
   * none yet. */
  async function ensureLabel(): Promise<void> {
    const found = await call(
      "GET",
      `/repos/${repo}/labels/${LANE_ALARM_LABEL}`,
      undefined,
      true,
    );
    if (found !== undefined) return;
    await call("POST", `/repos/${repo}/labels`, {
      name: LANE_ALARM_LABEL,
      color: "b60205",
      description: "Opened and closed by the lane alarm's issue workflow",
    });
  }
  return { call, list, ensureLabel };
}

/** One run. Returns the actions taken, or the reason it took none. */
export async function syncLaneAlarmIssues({
  repo,
  token,
  apiBase = DEFAULT_API_BASE,
  fetchImpl = fetch,
  now = Date.now,
  sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
}: {
  repo: string;
  token: string;
  apiBase?: string;
  fetchImpl?: Fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}): Promise<{ actions: IssueAction[]; skipped?: string }> {
  const feed = await readFeed(apiBase, fetchImpl, now, sleep);
  if ("reason" in feed) {
    log(`lane-alarm-issues: nothing done -- ${feed.reason}`);
    return { actions: [], skipped: feed.reason };
  }
  const github = githubClient(repo, token, fetchImpl);
  const open = await github.list("open");
  const needsClosed = feed.alarms.some((alarm) => alarm.acknowledge_on_close);
  const closed = needsClosed ? await github.list("closed") : [];
  const actions = planIssueSync(feed, open, closed);
  if (actions.some((action) => action.kind === "open")) {
    await github.ensureLabel();
  }
  for (const action of actions) {
    if (action.kind === "open") {
      await github.call("POST", `/repos/${repo}/issues`, {
        title: action.title,
        body: action.body,
        labels: [LANE_ALARM_LABEL],
      });
    } else if (action.kind === "comment") {
      await github.call(
        "POST",
        `/repos/${repo}/issues/${action.issue}/comments`,
        {
          body: action.comment,
        },
      );
      await github.call("PATCH", `/repos/${repo}/issues/${action.issue}`, {
        body: action.body,
      });
    } else {
      await github.call(
        "POST",
        `/repos/${repo}/issues/${action.issue}/comments`,
        {
          body: action.comment,
        },
      );
      await github.call("PATCH", `/repos/${repo}/issues/${action.issue}`, {
        state: "closed",
        state_reason: "completed",
      });
    }
    log(`lane-alarm-issues: ${action.kind} ${action.key}`);
  }
  log(
    `lane-alarm-issues: ${actions.length} action(s) from feed ${feed.generated_at}`,
  );
  return { actions };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const token = process.env.GITHUB_TOKEN ?? "";
  if (!repo || !token) {
    console.error(
      "lane-alarm-issues: GITHUB_REPOSITORY and GITHUB_TOKEN are required",
    );
    process.exit(1);
  }
  await syncLaneAlarmIssues({
    repo,
    token,
    apiBase: process.env.METAGRAPH_API_BASE || DEFAULT_API_BASE,
  });
}
