import { describe, expect, it } from "vitest";
import { isPrimaryNavActive } from "./primary-nav";

const NAV = ["/subnets", "/validators", "/chain", "/accounts", "/apis", "/agents"];
const active = (path: string) => NAV.filter((to) => isPrimaryNavActive(path, to));

describe("isPrimaryNavActive", () => {
  it("gives chain entity pages to Chain, matching their breadcrumbs", () => {
    for (const path of [
      "/chain",
      "/chain/blocks",
      "/blocks/19",
      "/extrinsics/19-2",
      "/events/19/4",
    ]) {
      expect(active(path)).toEqual(["/chain"]);
    }
  });

  it("gives each destination its own pages, and providers to APIs", () => {
    expect(active("/subnets/19")).toEqual(["/subnets"]);
    expect(active("/validators")).toEqual(["/validators"]);
    expect(active("/accounts/5Gx")).toEqual(["/accounts"]);
    expect(active("/providers/acme")).toEqual(["/apis"]);
    expect(active("/apis/endpoints")).toEqual(["/apis"]);
    expect(active("/agents")).toEqual(["/agents"]);
  });

  it("matches whole segments only, and leaves unowned pages with no active item", () => {
    expect(active("/blocksmith")).toEqual([]);
    expect(active("/subnetsx")).toEqual([]);
    expect(active("/providersx")).toEqual([]);
    for (const path of ["/", "/docs/api", "/news", "/settings"]) expect(active(path)).toEqual([]);
  });
});
