import { describe, expect, it } from "vitest";
import type { AccountAutostake } from "@/lib/metagraphed/types";
import { autostakeTies } from "./autostake";

const read = (over: Partial<AccountAutostake>): AccountAutostake => ({
  observed_block: 100,
  destination_count: 0,
  destinations: [],
  incoming_count: 0,
  incoming: [],
  history: null,
  ...over,
});

describe("autostakeTies", () => {
  it("is empty before the read and for an account with no tie", () => {
    expect(autostakeTies(undefined)).toEqual([]);
    expect(autostakeTies(read({}))).toEqual([]);
  });

  it("lists both directions per subnet, subnet first", () => {
    const ties = autostakeTies(
      read({
        destinations: [
          { netuid: 9, hotkey: "5Hot9" },
          { netuid: 3, hotkey: "5Hot3" },
        ],
        incoming: [{ netuid: 3, sources: ["5Src1", "5Src2"], source_count: 7 }],
      }),
    );
    expect(ties.map((t) => [t.netuid, t.direction, t.counterpart, t.count])).toEqual([
      [3, "Autostaked into by", "5Src1", 7],
      [3, "Autostakes to", "5Hot3", 1],
      [9, "Autostakes to", "5Hot9", 1],
    ]);
  });

  it("keeps an incoming tie whose list came back empty, with no counterpart", () => {
    const [tie] = autostakeTies(read({ incoming: [{ netuid: 1, sources: [], source_count: 2 }] }));
    expect(tie).toMatchObject({ counterpart: null, count: 2 });
  });
});
