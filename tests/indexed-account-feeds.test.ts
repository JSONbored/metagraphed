// One account feed from the chain core alone (src/indexed-account-feeds.ts):
// its page, (kind, subnet) fold and aggregate, the selection's budget, and
// the difference between a core that cannot answer and one that failed.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountEventsRow } from "../generated/lakehouse/types.ts";
import * as core from "../src/chain-core-account-feed.ts";
import type { AccountFeedGroup } from "../src/history-account-feed-groups.ts";
import {
  loadIndexedAccountFeedAggregate,
  loadIndexedAccountFeedGroups,
  loadIndexedAccountFeedPage,
} from "../src/indexed-account-feeds.ts";
import { coreAccountFeed } from "./helpers/core-account-feed.ts";
import { nativeAccountRow } from "./helpers/native-account-row.ts";

const OWNER = { NATIVE_PROJECTIONS: "enabled" };
const ALICE = "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F";
const both = (["hotkey", "coldkey"] as const).map((side) => ({
  side,
  account: ALICE,
}));
const rows = [
  nativeAccountRow({ block_number: 30, observed_at: 3_000, hotkey: ALICE }),
  nativeAccountRow({ block_number: 20, observed_at: 2_000, coldkey: ALICE }),
  nativeAccountRow({
    block_number: 10,
    observed_at: 1_000,
    hotkey: ALICE,
    event_kind: "StakeAdded",
    netuid: 1,
  }),
  nativeAccountRow({ block_number: 5, observed_at: 500, hotkey: "other" }),
];

afterEach(() => vi.restoreAllMocks());

describe("an account feed reads the chain core alone", () => {
  it("pages both sides newest first, offset inside the page's read", async () => {
    const { read } = coreAccountFeed(rows);
    const page = await loadIndexedAccountFeedPage(OWNER, both, 2);
    expect(page!.map((row) => row.block_number)).toEqual([30, 20]);
    expect(read.mock.lastCall![5]).toBe(2);
    const offset = await loadIndexedAccountFeedPage(OWNER, both, 2, 1);
    expect(offset!.map((row) => row.block_number)).toEqual([20, 10]);
    expect(read.mock.lastCall![5]).toBe(3);
    expect(read.mock.lastCall![3]).toBe(false);
  });

  it("folds from the day rollup when it holds the fold, else from the rows", async () => {
    const rolled: AccountFeedGroup[] = [
      {
        event_kind: "Transfer",
        netuid: null,
        event_count: 9,
        total_tao: null,
        total_alpha: null,
        first_block: 1,
        last_block: 2,
        first_observed: 1,
        last_observed: 2,
      },
    ];
    const { read } = coreAccountFeed(rows);
    vi.spyOn(core, "loadChainCoreAccountGroups").mockResolvedValueOnce(rolled);
    expect(await loadIndexedAccountFeedGroups(OWNER, both)).toBe(rolled);
    expect(read).not.toHaveBeenCalled();
    const groups = await loadIndexedAccountFeedGroups(OWNER, both);
    const counts = groups!.map((g) => `${g.event_kind}:${g.event_count}`);
    expect(counts.sort()).toEqual(["StakeAdded:1", "Transfer:2"]);
    expect(read.mock.lastCall![3]).toBe(true);
  });

  it("streams one merged selection into an aggregate", async () => {
    coreAccountFeed(rows);
    const seen = await loadIndexedAccountFeedAggregate(
      OWNER,
      [{ side: "all", account: "*" }],
      async (stream) => {
        const out: AccountEventsRow[] = [];
        for await (const row of stream) out.push(row);
        return out.map((row) => row.block_number);
      },
    );
    expect(seen).toEqual([30, 20, 10, 5]);
  });

  it("refuses a selection out of budget before reading", async () => {
    const { read } = coreAccountFeed(rows);
    const zero = async () => 0;
    const five = [...both, ...both, both[0]];
    expect(await loadIndexedAccountFeedPage({}, [], 2)).toBeNull();
    expect(
      await loadIndexedAccountFeedPage({}, [...both, both[0]], 2),
    ).toBeNull();
    expect(await loadIndexedAccountFeedAggregate({}, five, zero)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    // Behind a history owner, the refusal is said, never served as empty.
    await expect(loadIndexedAccountFeedPage(OWNER, [], 2)).rejects.toThrow(
      "historical data is unavailable",
    );
  });

  it("a core that cannot answer, or fails, is never an empty history", async () => {
    // No chain core bound: nothing to say, and a history owner says so.
    expect(await loadIndexedAccountFeedPage({}, both, 2)).toBeUndefined();
    await expect(loadIndexedAccountFeedPage(OWNER, both, 2)).rejects.toThrow(
      "historical data is unavailable",
    );
    await expect(loadIndexedAccountFeedGroups(OWNER, both)).rejects.toThrow(
      "historical data is unavailable",
    );
    // A failed read is null, and the same refusal behind an owner.
    coreAccountFeed(rows).fail();
    expect(await loadIndexedAccountFeedPage({}, both, 2)).toBeNull();
    await expect(
      loadIndexedAccountFeedAggregate(OWNER, both, async () => 0),
    ).rejects.toThrow("historical data is unavailable");
  });
});
