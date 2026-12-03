import { describe, expect, it } from "vitest";
import { primaryNavFor } from "./primary-nav";

describe("primaryNavFor", () => {
  it("gives chain entity pages to Chain, matching their breadcrumbs", () => {
    for (const path of [
      "/chain",
      "/chain/blocks",
      "/blocks/19",
      "/extrinsics/19-2",
      "/events/19/4",
    ]) {
      expect(primaryNavFor(path)).toBe("/chain");
    }
  });

  it("gives each destination its own pages and its owned families", () => {
    expect(primaryNavFor("/subnets/19")).toBe("/subnets");
    expect(primaryNavFor("/validators")).toBe("/validators");
    expect(primaryNavFor("/accounts/5Gx")).toBe("/accounts");
    expect(primaryNavFor("/providers/acme")).toBe("/apis");
    expect(primaryNavFor("/apis/endpoints")).toBe("/apis");
    expect(primaryNavFor("/agents")).toBe("/agents");
  });

  it("matches whole segments only, and leaves unowned pages with no active item", () => {
    expect(primaryNavFor("/blocksmith")).toBeNull();
    expect(primaryNavFor("/subnetsx")).toBeNull();
    for (const path of ["/", "/docs/api", "/news", "/settings"]) {
      expect(primaryNavFor(path)).toBeNull();
    }
  });
});
