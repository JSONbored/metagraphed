import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./client";
import { apiFetch } from "./client";
import {
  normalizeRuntimeTimeline,
  normalizeRuntimeVersion,
  openRuntimeVersion,
  runtimeTimelineQuery,
  runtimeVersionQuery,
  safeUrl,
} from "./queries/runtime";

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>();
  return { ...actual, apiFetch: vi.fn() };
});
const mocked = vi.mocked(apiFetch);
afterEach(() => mocked.mockReset());

const T = (spec_version: number, block_number: number, extra: object = {}) => ({
  spec_version,
  block_number,
  observed_at: "2026-12-21T10:00:00.000Z",
  ...extra,
});

describe("normalizeRuntimeTimeline", () => {
  it("reads an API from before the notes as a timeline still to be compared", () => {
    const { upgrades, next, complete } = normalizeRuntimeTimeline({
      transitions: [T(601, 10), { spec_version: "x" }, T(602, 20)],
    });
    expect(upgrades).toEqual([
      expect.objectContaining({
        spec: 601,
        endedBlock: 20,
        endedAt: "2026-12-21T10:00:00.000Z",
        notesStatus: "pending",
        comparisonStatus: "pending",
        counts: null,
        pallets: null,
      }),
      expect.objectContaining({ spec: 602, endedBlock: null }),
    ]);
    expect(next).toEqual({ state: "unknown", mainnet: null, testnet: null, release: null });
    expect(complete).toBe(false);
  });

  it("reads the notes, the counts and the next upgrade", () => {
    const { upgrades, next } = normalizeRuntimeTimeline({
      coverage_complete: true,
      transitions: [
        T(602, 20, {
          headline: "Beta can be redeemed.",
          release_tag: "v602",
          notes_status: "reviewed",
          comparison_status: "compared",
          change_counts: { added: 3, removed: 0, changed: 1 },
          changed_pallets: ["SubtensorModule", 7],
        }),
      ],
      current: {
        pending_upgrade: "testnet_soaking",
        mainnet: { spec_version: 602 },
        testnet: { spec_version: 603 },
        latest_release: { tag: "v603", spec_version: 603, url: "https://github.com/x" },
      },
    });
    expect(upgrades[0]).toMatchObject({
      headline: "Beta can be redeemed.",
      counts: { added: 3, removed: 0, changed: 1 },
      pallets: ["SubtensorModule"],
    });
    expect(next).toEqual({
      state: "testnet_soaking",
      mainnet: 602,
      testnet: 603,
      release: { tag: "v603", spec: 603, url: "https://github.com/x" },
    });
  });

  it("never reads a partial count as a zero", () => {
    const { upgrades } = normalizeRuntimeTimeline({
      transitions: [T(1, 1, { change_counts: { added: 1 } })],
    });
    expect(upgrades[0]?.counts).toBeNull();
    expect(normalizeRuntimeTimeline(null).upgrades).toEqual([]);
  });
});

describe("normalizeRuntimeVersion", () => {
  const version = {
    ...T(602, 20),
    block_hash: "0xab",
    ended_block: null,
    active_blocks: null,
    is_current: true,
    previous_spec_version: 601,
    next_spec_version: null,
    notes_status: "reviewed",
    notes: [
      { audiences: ["users"], text: "One." },
      { audiences: null, text: "Two." },
      { text: "" },
    ],
    releases: [
      { tag: "v602", url: "https://github.com/r", published_at: "2026-12-22T00:00:00Z" },
      { tag: "bad", url: "javascript:alert(1)" },
    ],
    commit: { title: "bump", url: "https://github.com/c", on_main: true },
    skipped_versions: [{ spec_version: 600, tag: "v600", url: "https://github.com/s" }, {}],
    references: [{ title: "Notes", url: "https://github.com/n" }, { url: "http://plain" }],
    comparison: {
      status: "compared",
      counts: { added: 1, removed: 0, changed: 0 },
      pallets: ["Drand"],
      changes: [{ kind: "call", change: "added", pallet: "Drand", name: "go", after: "()" }, 4],
    },
    metadata: { sha256: "ff", bytes: 10 },
  };

  it("keeps only https links, whatever the response says", () => {
    const row = normalizeRuntimeVersion({ version });
    expect(row?.releases.map((r) => r.title)).toEqual(["v602"]);
    expect(row?.references).toEqual([{ title: "Notes", url: "https://github.com/n" }]);
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl(undefined)).toBeNull();
  });

  it("reads one version in full", () => {
    expect(normalizeRuntimeVersion({ version })).toMatchObject({
      spec: 602,
      current: true,
      previous: 601,
      following: null,
      headline: "One.",
      releaseTag: "v602",
      notes: [
        { audiences: ["users"], text: "One." },
        { audiences: [], text: "Two." },
      ],
      commit: { title: "bump", onMain: true },
      skipped: [{ spec: 600, title: "v600" }],
      counts: { added: 1, removed: 0, changed: 0 },
      changes: [
        { kind: "call", change: "added", pallet: "Drand", name: "go", before: null, after: "()" },
      ],
      metadataSha256: "ff",
    });
  });

  it("tells unread differences from none, and a missing version from an empty one", () => {
    const bare = normalizeRuntimeVersion({ version: T(5, 1) });
    expect(bare).toMatchObject({ changes: null, commit: null, releases: [], metadataSha256: null });
    expect(
      normalizeRuntimeVersion({ version: { ...version, comparison: { changes: [] } } })?.changes,
    ).toEqual([]);
    expect(normalizeRuntimeVersion({ version: null })).toBeNull();
    expect(normalizeRuntimeVersion({ version: { spec_version: 5 } })).toBeNull();
    expect(normalizeRuntimeVersion(null)).toBeNull();
  });
});

describe("the queries", () => {
  const run = (query: { queryFn?: unknown }) =>
    (query.queryFn as (context: object) => Promise<unknown>)({
      signal: new AbortController().signal,
    });

  it("ask their own paths", async () => {
    mocked.mockResolvedValue({
      data: { transitions: [], version: null },
      meta: {} as ApiResult<unknown>["meta"],
      url: "",
    });
    await expect(run(runtimeTimelineQuery())).resolves.toMatchObject({ upgrades: [] });
    await expect(run(runtimeVersionQuery(602))).resolves.toBeNull();
    expect(mocked.mock.calls.map(([path]) => path)).toEqual([
      "/api/v1/runtime",
      "/api/v1/runtime/602",
    ]);
  });

  it("open a version, and call it missing only against a timeline that was read", async () => {
    const answer = (version: unknown, transitions: unknown) =>
      mocked.mockImplementation(async (path) => {
        const data = path === "/api/v1/runtime" ? transitions : version;
        if (data instanceof Error) throw data;
        return { data, meta: {} as ApiResult<unknown>["meta"], url: "" };
      });
    const open = (spec: number) =>
      openRuntimeVersion(new QueryClient({ defaultOptions: { queries: { retry: false } } }), spec);
    const version = T(602, 20, { notes: [{ audiences: [], text: "One." }] });
    answer({ version }, new Error("unread"));
    await expect(open(602)).resolves.toEqual({ headline: "One." });
    answer(new Error("unread"), { transitions: [T(5, 1)] });
    await expect(open(6)).resolves.toBeNull();
    answer({ version: null }, { transitions: [T(5, 1)] });
    await expect(open(6)).resolves.toBe("never ran");
    await expect(open(5)).resolves.toBeNull();
    answer({ version: null }, new Error("unread"));
    await expect(open(6)).resolves.toBeNull();
    answer({ version: null }, { transitions: [] });
    await expect(open(6)).resolves.toBeNull();
  });
});
