import { describe, expect, it } from "vitest";
import { feedUrl } from "../scripts/refresh-digests.ts";

describe("refresh-digests feedUrl", () => {
  it("asks the feed for the published week, not its newest page", () => {
    const url = new URL(
      feedUrl("https://api.example", "/api/v1/feeds/subnets/19", {
        since: "2026-11-30",
        until: "2026-12-06",
      }),
    );
    expect(url.pathname).toBe("/api/v1/feeds/subnets/19");
    expect(url.searchParams.get("since")).toBe("2026-11-30");
    expect(url.searchParams.get("until")).toBe("2026-12-06");
    expect(url.searchParams.get("format")).toBe("json");
    // The feed refuses a limit above 50; asking for more fails every subject.
    expect(Number(url.searchParams.get("limit"))).toBeLessThanOrEqual(50);
  });

  it("omits the window when there is none", () => {
    const url = new URL(
      feedUrl("https://api.example", "/api/v1/feeds/registry", null),
    );
    expect(url.searchParams.has("since")).toBe(false);
    expect(url.searchParams.has("until")).toBe(false);
  });
});
