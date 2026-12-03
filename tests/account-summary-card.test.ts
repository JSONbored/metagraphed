import { installNativeSurfaceFixtures } from "./helpers/native-surface-fixtures.ts";
installNativeSurfaceFixtures();
// The account summary card's composition (#9263).
//
// Measured 2026-08-03 against the chain's top extrinsic signer:
// /accounts/{ss58}/events returned 100 events and /accounts/{ss58}/subnets a
// registration on netuid 46 with 54,085 TAO staked, while /accounts/{ss58}
// answered recent_events 0, event_kinds 0, registrations 0 -- and reported a
// source, as though it had measured them.
//
// The properties worth pinning are the ones a plausible implementation gets
// wrong: the registration leg must read the SAME rows /subnets reads, and a
// tier that exists and fails must DECLINE rather than publish a zero card
// that reads as fact.
import assert from "node:assert/strict";
import { visibleInWindow } from "./helpers/scan-window.ts";
import { beforeEach, describe, test, vi } from "vitest";

// The registration leg reads through readStore -> `new Client(...)` (#10179),
// and `answerAccountSummary` takes only `(env, ss58)` -- there is nothing to
// inject a store into. Mocking the `pg` module is the seam; see
// tests/helpers/pg-mock.ts for why it is a module mock and why the controller
// has to be built inside vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import {
  ACCOUNT_REGISTRATIONS_SQL,
  ACCOUNT_SUMMARY_GAP_CODE,
  accountSummaryGapMessage,
  answerAccountSummary,
  loadAccountRegistrationsFromStore,
} from "../src/account-summary-card.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { NATIVE_FIXTURE_ENV } from "./helpers/native-fixture-token.ts";
import { pgMockEnv } from "./helpers/pg-mock.ts";
import { resetAccountSummaryPointerCache } from "../src/account-summary-projection.ts";
import * as indexedAccounts from "../src/indexed-account-feeds.ts";

const SS58 = "5Fv5t8frGG3MKtahp4WafKPmT5xZDbqWf8aFZpXyvjHTgzzx";

const NEURON_ROW = {
  netuid: 46,
  uid: 232,
  stake_tao: "54085.698671464",
  validator_permit: 1,
  active: 1,
};

const RECENT_EVENT = {
  // Dated at read time so it lands in the newest scan window (#11131); the card
  // this test is about is the one served for an account with live activity.
  block_number: 8_763_529,
  event_index: 213,
  extrinsic_index: 22,
  event_kind: "TimelockedWeightsCommitted",
  hotkey: SS58,
  coldkey: null,
  netuid: 46,
  uid: null,
  amount_tao: null,
  alpha_amount: null,
  observed_at: Date.now(),
};

/** A lakehouse that answers all four of the summary reader's queries. */
function lakehouse({ fail = false }: { fail?: boolean } = {}) {
  const queries: string[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const sql = JSON.parse(String(init.body)).query as string;
    queries.push(sql);
    if (fail) return { ok: false, status: 500 } as unknown as Response;
    // Matched on each read's DISTINCTIVE clause. `count(DISTINCT netuid)` was
    // the aggregate's marker until #9282 split the distinct count into its own
    // GROUP BY subquery (R2 SQL refuses the ungrouped form -- 40015, scan
    // budget). A stub that still looks for it silently stops matching the
    // aggregate, which falls through to the event rows, and the loader then
    // declines -- so this test failed on main claiming the card was a gap.
    // Ordered so the subnet read is recognised before the cap probe: both
    // select count(*), only one groups by netuid.
    const rows = sql.includes("GROUP BY event_kind")
      ? [
          {
            kind: "TimelockedWeightsCommitted",
            netuid: 46,
            count: 100,
            fb: 8700000,
            lb: 8763529,
            fo: 1785000000000,
            lo: 1785759000000,
          },
        ]
      : sql.includes("GROUP BY netuid")
        ? [{ sc: 1 }]
        : sql.includes("min(block_number) AS fb")
          ? [
              {
                c: 100,
                fb: 8_700_000,
                lb: 8_763_529,
                fo: 1_785_000_000_000,
                lo: 1_785_759_000_000,
              },
            ]
          : sql.includes("count(*) AS c FROM (")
            ? [{ c: 100 }]
            : // WINDOW-AWARE since #11131 bounded this feed on `observed_at`:
              // it probes a window before reading the rest, so a stub replaying
              // its row for every read reports ONE event three times.
              visibleInWindow(sql, [RECENT_EVENT]);
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, result: { rows } }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return queries;
}

/** The store that answers the neurons read (or throws, when `fail`).
 *
 * `seen` is a LIVE view over the mock's log rather than a copy, because every
 * caller destructures this object and holds `seen` across the loader call --
 * a getter would be evaluated once, at destructure time, and freeze empty. */
function runner({ rows = [NEURON_ROW] as unknown[], fail = false } = {}) {
  const seen: { sql: string; params: unknown[] }[] = [];
  pg.control.rows = rows;
  pg.control.failNext = fail ? new Error("store down") : null;
  pg.control.onQuery = (q) => seen.push({ sql: q.text, params: q.values });
  return { ...pgMockEnv(["neurons"]), seen };
}

beforeEach(() => {
  pg.control.queries.length = 0;
  pg.control.rows = null;
  pg.control.failNext = null;
  pg.control.onQuery = null;
});

describe("loadAccountRegistrationsFromStore", () => {
  test("runs the SAME bound query DATA_API's /subnets leg runs", async () => {
    // Same columns, same predicate, same order -- so the summary's
    // `registrations` and /subnets' `subnets` cannot come to disagree about
    // where one hotkey is registered.
    const db = runner();
    const rows = await loadAccountRegistrationsFromStore(db as never, SS58);
    assert.deepEqual(rows, [NEURON_ROW]);
    // Compared through toPositionalPlaceholders because the store applies it on
    // the way out: both legs hand the SAME `?` text to the SAME rewriter, so
    // the equality still says "one statement, two callers" -- and it says it
    // about the text Postgres actually receives, which is where #9821's six
    // zero-row routes came from.
    assert.equal(
      db.seen[0]!.sql,
      toPositionalPlaceholders(ACCOUNT_REGISTRATIONS_SQL),
    );
    assert.match(db.seen[0]!.sql, /hotkey = \$\d/, "rewritten, not raw `?`");
    assert.deepEqual(db.seen[0]!.params, [SS58], "bound, never interpolated");
  });

  test("no binding is an empty list; a bound failure is a decline", async () => {
    // The difference is the whole point: a deployment without D1 had no neuron
    // snapshot to be missing, while a database that IS there and erroring is a
    // fault the card must not paper over.
    assert.deepEqual(
      await loadAccountRegistrationsFromStore({} as never, SS58),
      [],
    );
    assert.deepEqual(await loadAccountRegistrationsFromStore(null, SS58), []);
    assert.equal(
      await loadAccountRegistrationsFromStore(
        runner({ fail: true }) as never,
        SS58,
      ),
      null,
    );
  });

  test("a non-array result set is an empty list, not a crash", async () => {
    // the read store's own shaping (`result?.rows ?? []`) always hands back an
    // array, so the guard is exercised one level lower -- at a driver answering
    // with something that is not a row set at all, which is the only way a
    // non-array now reaches this loader.
    const db = runner();
    pg.control.rows = { not: "rows" } as unknown as unknown[];
    assert.deepEqual(
      await loadAccountRegistrationsFromStore(db as never, SS58),
      [],
    );
  });
});

describe("answerAccountSummary", () => {
  test("the card carries BOTH legs — events and current registrations", async () => {
    lakehouse();
    const answer = await answerAccountSummary(
      {
        NATIVE_PROJECTIONS: "enabled",
        ...runner(),
        [NATIVE_FIXTURE_ENV]: "cfut_test",
      } as never,
      SS58,
    );
    assert.equal(answer.kind, "answer");
    assert.ok(answer.kind === "answer");
    assert.equal(answer.data.event_count, 100);
    assert.equal(answer.data.event_kinds.length, 1);
    assert.equal(answer.data.recent_events.length, 1);
    // The leg #9263 found still missing after #9257 wired the event half.
    assert.deepEqual(answer.data.registrations, [
      {
        netuid: 46,
        uid: 232,
        stake_tao: 54085.698671464,
        validator_permit: true,
        active: true,
      },
    ]);
  });

  test("a configured lakehouse that cannot answer DECLINES, never a zero card", async () => {
    lakehouse({ fail: true });
    const answer = await answerAccountSummary(
      {
        NATIVE_PROJECTIONS: "enabled",
        ...runner(),
        [NATIVE_FIXTURE_ENV]: "cfut_test",
      } as never,
      SS58,
    );
    assert.equal(answer.kind, "gap");
  });

  test("a bound store that throws DECLINES too, even with the events leg healthy", async () => {
    // A card that is half measured and half zero carries nothing in the
    // payload to say which half is which.
    lakehouse();
    const answer = await answerAccountSummary(
      {
        NATIVE_PROJECTIONS: "enabled",
        ...runner({ fail: true }),
        [NATIVE_FIXTURE_ENV]: "cfut_test",
      } as never,
      SS58,
    );
    assert.equal(answer.kind, "gap");
  });

  test("a deployment with NO lakehouse misses — its zero card was always correct", async () => {
    // A self-hoster or CI run has no chain history to read at all, so there is
    // nothing to decline about.
    lakehouse();
    const answer = await answerAccountSummary(runner() as never, SS58);
    assert.equal(answer.kind, "miss");
  });

  for (const native of [undefined, "enabled"]) {
    test(`an archive timeout is an explicit gap with native history ${native ?? "unconfigured"}`, async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      resetAccountSummaryPointerCache();
      let release!: (value: null) => void;
      const held = new Promise<null>((resolve) => {
        release = resolve;
      });
      const get = vi.fn(async () => held);
      const groups = vi
        .spyOn(indexedAccounts, "loadIndexedAccountFeedGroups")
        .mockResolvedValue([]);
      const page = vi
        .spyOn(indexedAccounts, "loadIndexedAccountFeedPage")
        .mockResolvedValue([]);
      const pending = answerAccountSummary(
        {
          ...runner({ rows: [] }),
          ...(native ? { NATIVE_PROJECTIONS: native } : {}),
          METAGRAPH_ARCHIVE: { get },
          METAGRAPH_R2_TIMEOUT_MS: "20",
        } as never,
        SS58,
      );
      const outcome: {
        settled: boolean;
        answer?: Awaited<ReturnType<typeof answerAccountSummary>>;
        error?: unknown;
      } = { settled: false };
      void pending.then(
        (answer) => Object.assign(outcome, { settled: true, answer }),
        (error) => Object.assign(outcome, { settled: true, error }),
      );
      try {
        await vi.advanceTimersByTimeAsync(19);
        assert.equal(outcome.settled, false);
        await vi.advanceTimersByTimeAsync(1);
        assert.equal(
          outcome.settled,
          true,
          "SUMMARY_TIMEOUT_DID_NOT_PRODUCE_EXPLICIT_GAP",
        );
        assert.equal(outcome.error, undefined);
        assert.ok(outcome.answer?.kind === "gap");
        assert.match(outcome.answer.reasons.join(" "), /time budget/);
        assert.equal(groups.mock.calls.length, 0);
        assert.equal(page.mock.calls.length, 0);
        release(null);
        await vi.advanceTimersByTimeAsync(0);
        assert.equal(get.mock.calls.length, 1);
        assert.equal(groups.mock.calls.length, 0);
        assert.equal(page.mock.calls.length, 0);
      } finally {
        release(null);
        await pending.catch(() => {});
        groups.mockRestore();
        page.mockRestore();
        vi.useRealTimers();
      }
    });
  }

  test("an unexpected indexed error propagates instead of becoming a budget gap", async () => {
    const failure = new Error("unexpected account-index failure");
    const groups = vi
      .spyOn(indexedAccounts, "loadIndexedAccountFeedGroups")
      .mockRejectedValue(failure);
    const page = vi
      .spyOn(indexedAccounts, "loadIndexedAccountFeedPage")
      .mockResolvedValue([]);
    try {
      await assert.rejects(
        answerAccountSummary(runner({ rows: [] }) as never, SS58),
        (error) => error === failure,
      );
      assert.equal(groups.mock.calls.length, 1);
    } finally {
      groups.mockRestore();
      page.mockRestore();
    }
  });

  test("an unusable address declines rather than scanning every account", async () => {
    lakehouse();
    const answer = await answerAccountSummary(
      {
        NATIVE_PROJECTIONS: "enabled",
        ...runner(),
        [NATIVE_FIXTURE_ENV]: "cfut_test",
      } as never,
      "not-an-address",
    );
    assert.equal(answer.kind, "gap");
  });
});

describe("accountSummaryGapMessage", () => {
  test("names the account, the cause, and the sibling route that still works", async () => {
    const message = accountSummaryGapMessage(SS58);
    assert.match(message, new RegExp(SS58));
    assert.match(
      message,
      /not an account without activity/,
      "the one sentence that separates this from a quiet account",
    );
    assert.match(message, new RegExp(`/api/v1/accounts/${SS58}/events`));
    assert.equal(ACCOUNT_SUMMARY_GAP_CODE, "account_summary_unavailable");
  });

  test("carries the engine's own explanation when there is one (#9386)", () => {
    // MCP has no status codes and no structured error meta, so the cause has to ride
    // in the message or that surface diagnoses worse than REST and GraphQL do.
    const message = accountSummaryGapMessage(SS58, [
      "summary-groups: r2 sql: 40015: scan budget exceeded",
      "recent-feed: r2 sql: HTTP 429",
    ]);
    assert.match(message, /Cause: /);
    assert.match(message, /40015: scan budget exceeded/);
    assert.match(message, /HTTP 429/, "every failed leg, not just the first");
  });

  test("says nothing about a cause it does not have", () => {
    // An empty reason list is a real state -- a leg can return no usable row without
    // raising -- and a dangling "Cause:" would imply a diagnosis that was never made.
    const message = accountSummaryGapMessage(SS58, []);
    assert.doesNotMatch(message, /Cause: /);
    assert.equal(message, accountSummaryGapMessage(SS58));
  });
});
