import { describe, expect, it } from "vitest";
import {
  groupSearchHits,
  looselyMatches,
  OTHER_KIND,
  SEARCH_GROUP_CAP,
  searchGroupLabel,
} from "./search-groups";

const hit = (id: string, kind?: string, type?: string) => ({ id, kind, type });

describe("groupSearchHits", () => {
  it("orders chain entities before registry surfaces, whatever order hits arrive in", () => {
    const groups = groupSearchHits([
      hit("e1", "endpoint"),
      hit("s1", "surface"),
      hit("x1"),
      hit("w1", "widget"),
      hit("n1", "subnet"),
      hit("p1", "provider"),
    ]);
    expect(groups.map((g) => g.kind)).toEqual([
      "subnet",
      "provider",
      "surface",
      "endpoint",
      "widget",
      OTHER_KIND,
    ]);
  });

  it("reads the kind the way the omnibox does, falling back to type", () => {
    const [group] = groupSearchHits([hit("n1", undefined, "Subnet")]);
    expect(group).toMatchObject({ kind: "subnet", label: "Subnets" });
  });

  it("caps each group and counts the rest, keeping the caller's order", () => {
    const many = Array.from({ length: SEARCH_GROUP_CAP + 3 }, (_, i) => hit(`s${i}`, "surface"));
    const [group] = groupSearchHits(many);
    expect(group!.shown.map((h) => h.id)).toEqual(many.slice(0, SEARCH_GROUP_CAP).map((h) => h.id));
    expect(group!.hidden).toBe(3);
  });

  it("shows a whole group once it is expanded, and only that group", () => {
    const many = [
      ...Array.from({ length: 7 }, (_, i) => hit(`s${i}`, "surface")),
      ...Array.from({ length: 7 }, (_, i) => hit(`e${i}`, "endpoint")),
    ];
    const groups = groupSearchHits(many, new Set(["surface"]));
    expect(groups.find((g) => g.kind === "surface")).toMatchObject({ hidden: 0 });
    expect(groups.find((g) => g.kind === "surface")!.shown).toHaveLength(7);
    expect(groups.find((g) => g.kind === "endpoint")).toMatchObject({ hidden: 2 });
  });

  it("is empty for no hits", () => {
    expect(groupSearchHits([])).toEqual([]);
  });
});

describe("searchGroupLabel", () => {
  it("names known, unknown and missing kinds plainly", () => {
    expect(searchGroupLabel("endpoint")).toBe("Endpoints");
    expect(searchGroupLabel(OTHER_KIND)).toBe("Other results");
    expect(searchGroupLabel("widget")).toBe("Widget results");
  });
});

describe("looselyMatches", () => {
  it("keeps a row whose text holds the query's characters in order, ignoring case and spaces", () => {
    expect(looselyMatches("semantic subnet Chutes netuid 64", "chutes")).toBe(true);
    expect(looselyMatches("semantic subnet Chutes netuid 64", "CHT 64")).toBe(true);
    expect(looselyMatches("anything", "")).toBe(true);
  });

  it("drops a row the query's characters do not appear in, in order", () => {
    expect(looselyMatches("semantic subnet Chutes netuid 64", "zzzx")).toBe(false);
    expect(looselyMatches("abc", "cba")).toBe(false);
  });
});
