import { afterEach, describe, expect, it, vi } from "vitest";
import { previewFields, previewGroups, previewPath, readPreview } from "./catalog-preview";
import { setNetwork } from "./config";

const account = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";

describe("catalog preview", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setNetwork("mainnet");
  });

  it("can build every selectable request using the fields it asks for", () => {
    const values: Record<string, string> = {
      ss58: account,
      hotkey: account,
      uid: "0",
      netuid: "160",
      ref: "123",
      h160: "0x" + "ab".repeat(20),
      date: "2026-02-28",
      crowdloan_id: "3",
      surface_id: "sn1:example",
      tag: "compute",
      slug: "example",
    };
    for (const group of Object.values(previewGroups)) {
      for (const template of Object.values(group)) {
        const path = previewPath(template, values);
        expect(path, template).toMatch(/^\/api\/v1\/[^{}]+$/);
        for (const name of previewFields(template)) {
          expect(previewPath(template, { ...values, [name]: "" })).toBeNull();
        }
      }
    }
  });

  it("rejects malformed or incomplete identifiers without issuing a request", () => {
    expect(previewPath(previewGroups.Accounts.Transfers, { ss58: account + "x" })).toBeNull();
    expect(previewPath(previewGroups.Subnets.Neuron, { uid: "1", netuid: "65536" })).toBeNull();
    expect(previewPath(previewGroups.Registry.Adapter, { slug: "../build" })).toBeNull();
    expect(previewPath(previewGroups.Registry.Adapter, { slug: "a?b" })).toBeNull();
    expect(previewPath(previewGroups.Registry["Health by day"], { date: "2026-02-29" })).toBeNull();
    expect(previewPath(previewGroups.Chain["Block events"], { ref: "0x1234" })).toBeNull();
  });

  it("refuses off-network history and limits both block samples on mainnet", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true, data: [] }));
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    for (const resource of ["events", "extrinsics"]) {
      const path = `/api/v1/blocks/123/${resource}?limit=20`;
      setNetwork("testnet");
      expect(() => readPreview(path, signal)).toThrow(/mainnet/);
      expect(fetch).not.toHaveBeenCalled();
      setNetwork("mainnet");
      await readPreview(path, signal);
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining(path),
        expect.objectContaining({ signal }),
      );
      fetch.mockClear();
    }
  });
});
