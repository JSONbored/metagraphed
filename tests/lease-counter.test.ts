import { afterEach, describe, expect, it, vi } from "vitest";
import {
  leaseCounterFromRpc,
  readNextSubnetLeaseId,
} from "../src/lease-counter.ts";
import { bytesToHex, storageMapPrefix } from "../src/twox-storage-key.ts";

const KEY = bytesToHex(
  storageMapPrefix("SubtensorModule", "NextSubnetLeaseId"),
);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("leaseCounterFromRpc", () => {
  it("reads an absent key as 0 leases ever opened", () => {
    expect(leaseCounterFromRpc({ jsonrpc: "2.0", id: 1, result: null })).toBe(
      0,
    );
  });

  it("decodes the counter as a little-endian u32", () => {
    expect(leaseCounterFromRpc({ result: "0x03000000" })).toBe(3);
    expect(leaseCounterFromRpc({ result: "0xffffffff" })).toBe(4294967295);
  });

  it("is null for anything that is not the counter", () => {
    for (const body of [
      null,
      "0x00000000",
      {},
      { error: { code: -32000, message: "boom" } },
      { result: null, error: { code: 1 } },
      { result: "0x0300" },
      { result: 3 },
    ]) {
      expect(leaseCounterFromRpc(body)).toBeNull();
    }
  });
});

describe("readNextSubnetLeaseId", () => {
  it("asks state_getStorage for NextSubnetLeaseId and decodes the answer", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      expect(request.method).toBe("state_getStorage");
      expect(request.params).toEqual([KEY]);
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await readNextSubnetLeaseId("mainnet")).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("is null when the read fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("down", { status: 502 })),
    );
    expect(await readNextSubnetLeaseId()).toBeNull();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    expect(await readNextSubnetLeaseId()).toBeNull();
  });
});
