import { describe, expect, it } from "vitest";
import {
  digestEntryFromPage,
  digestMonthLabel,
  digestMonths,
  digestSubjectLabel,
  digestSubjects,
  filterDigests,
  sortDigests,
  type DigestEntry,
} from "./digest-feed";

const entry = (url: string, coverage: string) => digestEntryFromPage(url, coverage)!;

const entries: DigestEntry[] = [
  entry("/news/sn9/2026-w32", "2026-08-03/2026-08-09"),
  entry("/news/network/2026-w33", "2026-08-10/2026-08-16"),
  entry("/news/sn78/2026-w46", "2026-11-09/2026-11-15"),
  entry("/news/sn10/2026-w46", "2026-11-09/2026-11-15"),
  entry("/news/sn2/2026-w32", "2026-08-03/2026-08-09"),
];

describe("digestEntryFromPage", () => {
  it("reads the subject, week and start day of a digest page", () => {
    expect(digestEntryFromPage("/news/sn78/2026-w46", "2026-11-09/2026-11-15")).toEqual({
      url: "/news/sn78/2026-w46",
      subject: 78,
      week: "2026-W46",
      start: "2026-11-09",
    });
    expect(digestEntryFromPage("/news/network/2026-w33", undefined)).toMatchObject({
      subject: "network",
      start: null,
    });
  });

  it("is null for the index and the per-subject archives", () => {
    for (const url of ["/news", "/news/sn78", "/news/network", "/news/sn78/latest"]) {
      expect(digestEntryFromPage(url, null)).toBeNull();
    }
  });
});

describe("sortDigests", () => {
  it("puts the newest week first, the network then netuid order within a week", () => {
    expect(sortDigests(entries).map((e) => e.url)).toEqual([
      "/news/sn10/2026-w46",
      "/news/sn78/2026-w46",
      "/news/network/2026-w33",
      "/news/sn2/2026-w32",
      "/news/sn9/2026-w32",
    ]);
  });
});

describe("digest filters", () => {
  it("lists subjects numerically and months newest first", () => {
    expect(digestSubjects(entries)).toEqual(["network", 2, 9, 10, 78]);
    expect(digestMonths(entries)).toEqual(["2026-11", "2026-08"]);
  });

  it("narrows by subject, by month and by both", () => {
    expect(filterDigests(entries, 78, "all").map((e) => e.url)).toEqual(["/news/sn78/2026-w46"]);
    expect(filterDigests(entries, "network", "all")).toHaveLength(1);
    expect(filterDigests(entries, "all", "2026-08")).toHaveLength(3);
    expect(filterDigests(entries, 9, "2026-11")).toEqual([]);
    expect(filterDigests(entries, "all", "all")).toHaveLength(entries.length);
  });

  it("labels subjects and months plainly", () => {
    expect(digestSubjectLabel("network")).toBe("The network");
    expect(digestSubjectLabel(19)).toBe("Subnet 19");
    expect(digestMonthLabel("2026-11")).toBe("November 2026");
    expect(digestMonthLabel("2026-01")).toBe("January 2026");
    expect(digestMonthLabel("2026-13")).toBe("2026-13");
  });
});
