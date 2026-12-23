import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./client";
import { apiFetch } from "./client";
import {
  normalizeSubnetConviction,
  normalizeSubnetConvictionEntry,
  subnetConvictionQuery,
} from "./queries";
import { runQuery } from "./run-query";

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>();
  return { ...actual, apiFetch: vi.fn() };
});

const mockedApiFetch = vi.mocked(apiFetch);

function resolveWith(data: unknown): void {
  mockedApiFetch.mockResolvedValue({
    data,
    meta: {} as ApiResult<unknown>["meta"],
    url: "/api/v1/subnets/7/conviction",
  });
}

const RAW_ENTRY = {
  hotkey: "5Hot1",
  is_owner: true,
  locked_mass: 12_801_009_134,
  conviction: 12_800_000_000,
};

describe("normalizeSubnetConvictionEntry", () => {
  it("passes a well-formed entry through", () => {
    expect(normalizeSubnetConvictionEntry(RAW_ENTRY)).toEqual(RAW_ENTRY);
  });

  it("returns null for a non-object row", () => {
    for (const raw of [null, undefined, 42, "x", []]) {
      expect(normalizeSubnetConvictionEntry(raw)).toBeNull();
    }
  });

  it("returns null when hotkey is missing", () => {
    expect(normalizeSubnetConvictionEntry({ ...RAW_ENTRY, hotkey: undefined })).toBeNull();
    expect(normalizeSubnetConvictionEntry({ ...RAW_ENTRY, hotkey: "" })).toBeNull();
  });

  it("coerces junk numeric fields to 0 and non-true is_owner to false", () => {
    const entry = normalizeSubnetConvictionEntry({
      hotkey: "5Hot1",
      is_owner: "yes",
      locked_mass: "not-a-number",
      conviction: undefined,
    });
    expect(entry).toEqual({ hotkey: "5Hot1", is_owner: false, locked_mass: 0, conviction: 0 });
  });
});

describe("normalizeSubnetConviction", () => {
  it("only attributes a complete assessment to its own finalized board", () => {
    const key = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
    const ownership = {
      status: "owner_leads",
      block_hash: `0x${"ab".repeat(32)}`,
      registered_at: 20,
      eligible_at: 2629820,
      spec_version: 502,
      owner_coldkey: key,
      leader_coldkey: key,
      alpha_out_raw: "9007199254740993",
      protocol_alpha_raw: "1",
      burned_alpha_raw: "0",
      eligible_alpha_raw: "9007199254740992",
      threshold_percent: 18,
      leader_percent: 1,
      gap_alpha: 1,
    };
    const data = {
      netuid: 7,
      queried_at_block: 8010000,
      king: key,
      owner_hotkey: key,
      count: 1,
      leaderboard: [{ ...RAW_ENTRY, hotkey: key }],
      ownership,
    };
    expect(normalizeSubnetConviction(7, data).ownership).toEqual(ownership);
    for (const change of [
      { degraded: { reason: "unavailable" } },
      { queried_at_block: null },
      { netuid: 8 },
      { king: null },
      { count: 0 },
      { leaderboard: [{ hotkey: key }] },
      { ownership: { ...ownership, block_hash: "0xaa" } },
      { ownership: { ...ownership, eligible_alpha_raw: 23 } },
      { ownership: { ...ownership, gap_alpha: null } },
      { ownership: { ...ownership, status: "no_locks" } },
    ]) {
      expect(normalizeSubnetConviction(7, { ...data, ...change }).ownership).toBeNull();
    }
    const empty = {
      ...data,
      king: null,
      count: 0,
      leaderboard: [],
      ownership: {
        ...ownership,
        status: "no_locks",
        leader_coldkey: null,
        leader_percent: null,
        gap_alpha: null,
      },
    };
    expect(normalizeSubnetConviction(7, empty).ownership?.status).toBe("no_locks");
  });

  it("carries why no standing was given", () => {
    const withheld = { reason: "unreviewed-runtime", spec_version: 603 };
    expect(
      normalizeSubnetConviction(7, { ownership_withheld: withheld }).ownership_withheld,
    ).toEqual(withheld);
    expect(
      normalizeSubnetConviction(7, { ownership_withheld: { reason: "evidence-unread" } })
        .ownership_withheld,
    ).toEqual({ reason: "evidence-unread", spec_version: null });
    expect(normalizeSubnetConviction(7, {}).ownership_withheld).toBeUndefined();
  });

  it("passes a well-formed response through", () => {
    const raw = {
      schema_version: 1,
      netuid: 7,
      queried_at_block: 8_647_000,
      unlock_rate: 934_866,
      maturity_rate: 311_622,
      king: "5Hot1",
      count: 1,
      leaderboard: [RAW_ENTRY],
    };
    expect(normalizeSubnetConviction(7, raw)).toEqual({
      ...raw,
      owner_hotkey: null,
      ownership: null,
    });
  });

  it("degrades cold / junk input to a schema-stable empty leaderboard", () => {
    for (const raw of [{}, null, undefined, "not-an-object"]) {
      const data = normalizeSubnetConviction(7, raw);
      expect(data.netuid).toBe(7);
      expect(data.schema_version).toBe(1);
      expect(data.queried_at_block).toBeNull();
      expect(data.unlock_rate).toBeNull();
      expect(data.maturity_rate).toBeNull();
      expect(data.king).toBeNull();
      expect(data.count).toBe(0);
      expect(data.leaderboard).toEqual([]);
    }
  });

  it("drops a malformed leaderboard entry without dropping the rest of the batch", () => {
    const data = normalizeSubnetConviction(7, {
      leaderboard: [RAW_ENTRY, { hotkey: "" }, { ...RAW_ENTRY, hotkey: "5Hot2" }],
    });
    expect(data.leaderboard).toHaveLength(2);
  });

  it("falls back to the requested netuid when the server omits it", () => {
    const data = normalizeSubnetConviction(12, {});
    expect(data.netuid).toBe(12);
  });
});

describe("subnetConvictionQuery", () => {
  beforeEach(() => {
    mockedApiFetch.mockReset();
  });

  it("hits its route", async () => {
    resolveWith({ netuid: 7, leaderboard: [] });
    const res = await runQuery(subnetConvictionQuery(7));
    expect(mockedApiFetch).toHaveBeenCalledWith(
      "/api/v1/subnets/7/conviction",
      expect.objectContaining({}),
    );
    expect(res.data.netuid).toBe(7);
  });

  it("normalizes the response through normalizeSubnetConviction", async () => {
    resolveWith({ leaderboard: [RAW_ENTRY], king: "5Hot1" });
    const res = await runQuery(subnetConvictionQuery(7));
    expect(res.data.leaderboard).toEqual([RAW_ENTRY]);
    expect(res.data.king).toBe("5Hot1");
  });
});
