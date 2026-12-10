import { afterEach, describe, expect, it, vi } from "vitest";
import * as feeds from "../src/indexed-account-feeds.ts";
import * as coreFeed from "../src/chain-core-account-feed.ts";
import type { AccountFeedGroup } from "../src/history-account-feed-groups.ts";
import {
  loadAccountSummaryProjection,
  accountHistoryFloorMs,
  ACCOUNT_SUMMARY_POINTER_KEY,
  accountSummaryShardKey,
} from "../src/account-summary-projection.ts";

const first = feeds.RUNTIME_KINDS_FIRST_BLOCK;
/** When the legacy fold last saw the account, and when the chain core saw the
 * newer runtime's kinds for it. */
const LEGACY_AT = Date.UTC(2025, 0, 1);
const RECOVERED_AT = Date.UTC(2026, 10, 1);

/** The archive holding one legacy lifetime summary generation. */
function store() {
  const objects = new Map<string, string>();
  const put = (key: string, value: unknown) => {
    objects.set(key, JSON.stringify(value));
  };
  const get = vi.fn(async (key: string) => {
    const raw = objects.get(key);
    if (raw === undefined) return null;
    return {
      etag: "fixture",
      size: raw.length,
      body: new Response(raw).body,
      json: async () => JSON.parse(raw),
      text: async () => raw,
    };
  });
  return { put, env: { METAGRAPH_ARCHIVE: { get } } };
}

function summaryFixture(accounts: Record<string, unknown>) {
  const f = store();
  const through = new Date(RECOVERED_AT).toISOString().slice(0, 10);
  f.put(ACCOUNT_SUMMARY_POINTER_KEY, {
    schema_version: 1,
    generation: "legacy",
    shard_count: 16,
    generated_at: new Date().toISOString(),
    account_count: Object.keys(accounts).length,
    through,
  });
  for (const account of ["alice", "bob", "absent"])
    f.put(accountSummaryShardKey(account, 16, "legacy"), { accounts });
  return f;
}

const legacyGroup = {
  kind: "Transfer",
  netuid: null,
  count: 2,
  fb: first - 100,
  lb: first - 100,
  fo: LEGACY_AT,
  lo: LEGACY_AT,
};

/** A (kind, subnet) group as the chain core folds it. */
const coreGroup = (
  event_kind: string,
  event_count: number,
  observed = RECOVERED_AT,
): AccountFeedGroup => ({
  event_kind,
  netuid: null,
  event_count,
  total_tao: null,
  total_alpha: null,
  first_block: first,
  last_block: first,
  first_observed: observed,
  last_observed: observed,
});

describe("the runtime's newer kinds beside a legacy lifetime summary", () => {
  // The day rollup declines a block-bounded fold, so the rows answer it.
  const spies: { mockRestore(): void }[] = [];
  const rolled = () =>
    spies.push(
      vi
        .spyOn(coreFeed, "loadChainCoreAccountGroups")
        .mockResolvedValue(undefined),
    );
  const coreRows = (groups: AccountFeedGroup[] | Error) => {
    const spy = vi
      .spyOn(coreFeed, "loadChainCoreAccountFeed")
      .mockImplementation(async () => {
        if (groups instanceof Error) throw groups;
        return groups as never;
      });
    spies.push(spy);
    return spy;
  };
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  it("adds the chain core's recovered kinds to an existing fold without recounting root claims", async () => {
    rolled();
    const read = coreRows([
      coreGroup("BasketDeposited", 1),
      coreGroup("RootClaimed", 3),
      coreGroup("Transfer", 2),
    ]);
    const f = summaryFixture({ alice: [legacyGroup] });
    expect(await loadAccountSummaryProjection(f.env, "alice")).toMatchObject({
      groups: [legacyGroup, { kind: "BasketDeposited", count: 1 }],
      recent: null,
    });
    expect(await accountHistoryFloorMs(f.env, "alice")).toBe(legacyGroup.fo);
    // Both sides of the account, from the first block that emits the kinds.
    const [, selectors] = read.mock.calls[0]!;
    expect(selectors).toEqual(
      (["hotkey", "coldkey"] as const).map((side) => ({
        side,
        account: "alice",
        blockStart: first,
        observedEnd: expect.any(Number),
      })),
    );
  });

  it("keeps the fold whole when the core holds none of the newer kinds", async () => {
    rolled();
    coreRows([coreGroup("RootClaimed", 3)]);
    const f = summaryFixture({
      bob: [{ ...legacyGroup, kind: "RootClaimed" }],
    });
    expect(await loadAccountSummaryProjection(f.env, "bob")).toMatchObject({
      groups: [{ kind: "RootClaimed" }],
      recent: null,
    });
    expect(await loadAccountSummaryProjection(f.env, "absent")).toMatchObject({
      absent: true,
    });
    expect(
      await feeds.loadRuntimeAccountSummaryGroups(f.env, "bob", Date.now()),
    ).toEqual([]);
  });

  it("replaces an old absence receipt with recovered activity and its true floor", async () => {
    rolled();
    coreRows([coreGroup("BasketDeposited", 1)]);
    const f = summaryFixture({});
    expect(await loadAccountSummaryProjection(f.env, "alice")).toMatchObject({
      groups: [{ kind: "BasketDeposited", count: 1 }],
      recent: null,
    });
    expect(await accountHistoryFloorMs(f.env, "alice")).toBe(
      RECOVERED_AT,
    );
  });

  it("keeps a core that cannot answer distinct from a failed read", async () => {
    // No chain core bound: the fold stands as it is.
    expect(
      await feeds.loadRuntimeAccountSummaryGroups({}, "alice", Date.now()),
    ).toBeUndefined();
    // A configured history owner the core cannot answer for is a failure.
    expect(
      await feeds.loadRuntimeAccountSummaryGroups(
        { NATIVE_PROJECTIONS: "enabled" },
        "alice",
        Date.now(),
      ),
    ).toBeNull();
    const f = summaryFixture({ alice: [legacyGroup] });
    expect(await loadAccountSummaryProjection(f.env, "alice")).toMatchObject({
      groups: [legacyGroup],
    });
    // A failed core read fails the summary rather than serving a short fold.
    rolled();
    coreRows(new Error("canceling statement due to statement timeout"));
    expect(
      await feeds.loadRuntimeAccountSummaryGroups(f.env, "alice", Date.now()),
    ).toBeNull();
    expect(await loadAccountSummaryProjection(f.env, "alice")).toBeNull();
  });
});
