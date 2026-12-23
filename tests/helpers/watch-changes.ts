import type { SubnetTimelineRead } from "../../src/subnet-state-store.ts";
import type { WatchChangeStore } from "../../src/watch-change-store.ts";
import { subnetStateStub } from "./subnet-state-stub.ts";

export const NOW = Date.UTC(2026, 11, 22, 12);
const HOUR = 3_600_000;
/** Block 1,000 is NOW and a block is 12 seconds. */
export const at = (block: number) => NOW - (1000 - block) * 12_000;

/** One netuid held by A until block 700, then by B, who renames it twice and
 * moves its repository. */
export function timeline(
  rest: Partial<SubnetTimelineRead> = {},
): SubnetTimelineRead {
  const blocks = [100, 700, 710, 800, 850, 900];
  return {
    observed_block: 1000,
    observed_ms: NOW,
    walk: {
      complete_from: 0,
      exact_from: 0,
      subnets_floor: 860,
      identities_floor: 860,
    },
    subnets: [
      {
        registered_at_block: 100,
        valid_from: 100,
        valid_to: 700,
        owner_coldkey: "A",
        owner_hotkey: "HA",
        token_symbol: "a",
      },
      {
        registered_at_block: 700,
        valid_from: 700,
        valid_to: 850,
        owner_coldkey: "B",
        owner_hotkey: "HB",
        token_symbol: "b",
      },
      {
        registered_at_block: 700,
        valid_from: 850,
        valid_to: null,
        owner_coldkey: "C",
        owner_hotkey: "HB",
        token_symbol: "c",
      },
    ],
    identities: [
      {
        valid_from: 100,
        valid_to: 700,
        fields: {
          subnet_name: "Old",
          github_repo: "https://github.com/old/repo",
        },
      },
      {
        valid_from: 710,
        valid_to: 800,
        fields: {
          subnet_name: "New",
          github_repo: "https://github.com/new/repo",
        },
      },
      {
        valid_from: 800,
        valid_to: 900,
        fields: {
          subnet_name: "Newer",
          github_repo: "https://github.com/newer/repo",
          discord: "team",
        },
      },
      {
        valid_from: 900,
        valid_to: null,
        fields: {
          subnet_name: "Newer",
          github_repo: "https://github.com/newest/repo",
          discord: "team",
        },
      },
    ],
    times: Object.fromEntries(blocks.map((block) => [block, at(block)])),
    ...rest,
  };
}

/** Nothing moved, and every source read to NOW. */
export const quietStore: WatchChangeStore = {
  moves: async () => ({ rows: [], from: 0, through: NOW }),
  takes: async () => ({ rows: [], through: NOW }),
  flows: async () => ({ rows: [], from: 0, through: NOW }),
  pools: async ({ netuids }) =>
    netuids.flatMap((netuid) =>
      (["from", "to"] as const).map((side) => ({
        netuid,
        side,
        block: side === "from" ? 720 : 990,
        ms: side === "from" ? NOW - 24 * HOUR : NOW - HOUR,
        liquidity_tao: 100,
        emission_tao: 1,
      })),
    ),
};

export function watchEnv(
  store: Partial<WatchChangeStore> = {},
  reads: [number, SubnetTimelineRead][] | null = [[7, timeline()]],
) {
  return {
    WATCH_CHANGE_STORE: { ...quietStore, ...store },
    SUBNET_STATE_STORE: subnetStateStub({
      timelines: async () =>
        reads && {
          observed_block: 1000,
          observed_ms: NOW,
          reads: new Map(reads),
        },
    }),
  };
}
