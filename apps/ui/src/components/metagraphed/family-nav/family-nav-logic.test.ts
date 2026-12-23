import { describe, expect, it } from "vitest";
import { chainNav, subnetNav } from "./family-nav-logic";

const current = (items: { id: string; current?: boolean }[]) =>
  items.filter((item) => item.current).map((item) => item.id);

describe("subnetNav", () => {
  it("lists every page of the subnet under its own netuid", () => {
    expect(subnetNav(64, "/subnets/64").map((item) => item.href)).toEqual([
      "/subnets/64",
      "/subnets/64/chart",
      "/subnets/64/metagraph",
      "/subnets/64/holders",
      "/subnets/64/distribution",
      "/subnets/64/statistics",
      "/subnets/64/registrations",
      "/subnets/64/weights",
    ]);
  });

  it("marks exactly the current page, not the overview above it", () => {
    expect(current(subnetNav(64, "/subnets/64/holders"))).toEqual(["subnet-holders"]);
    expect(current(subnetNav(64, "/subnets/64"))).toEqual(["subnet-overview"]);
  });

  it("treats a trailing slash as the same page", () => {
    expect(current(subnetNav(0, "/subnets/0/weights/"))).toEqual(["subnet-weights"]);
  });

  it("does not light a page of another subnet", () => {
    expect(current(subnetNav(6, "/subnets/64/holders"))).toEqual([]);
  });

  it("gives every item a distinct id", () => {
    const ids = subnetNav(1, "/subnets/1").map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("chainNav", () => {
  it("marks exactly the current stream", () => {
    expect(current(chainNav("/chain/events"))).toEqual(["chain-events"]);
    expect(current(chainNav("/chain/blocks/"))).toEqual(["chain-blocks"]);
    expect(current(chainNav("/chain/economics"))).toEqual(["chain-economics"]);
    expect(current(chainNav("/chain/runtime"))).toEqual(["chain-runtime"]);
  });

  it("lights the overview only on bare /chain", () => {
    expect(current(chainNav("/chain"))).toEqual(["chain-overview"]);
    expect(current(chainNav("/blocks/123"))).toEqual([]);
  });
});
