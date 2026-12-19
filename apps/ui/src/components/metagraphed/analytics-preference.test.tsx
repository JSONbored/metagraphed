import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const analytics = vi.hoisted(() => ({
  isAnalyticsConfigured: vi.fn(() => true),
  isAnalyticsOptedOut: vi.fn(async () => false),
  optInAnalytics: vi.fn(),
  optOutAnalytics: vi.fn(),
}));
vi.mock("@/lib/analytics-identity", () => analytics);

import { AnalyticsPreference } from "./analytics-preference";

describe("AnalyticsPreference (#14206)", () => {
  it("renders the product analytics control when configured", () => {
    const html = renderToStaticMarkup(<AnalyticsPreference />);
    expect(html).toContain("Product analytics");
    expect(html).toContain("Do Not Track and Global Privacy Control are always respected.");
    expect(html).toContain("On");
    expect(html).toContain("Off");
  });

  it("renders nothing when analytics is not configured", () => {
    analytics.isAnalyticsConfigured.mockReturnValueOnce(false);
    expect(renderToStaticMarkup(<AnalyticsPreference />)).toBe("");
  });
});
