import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const init = vi.hoisted(() => vi.fn());
const identify = vi.hoisted(() => vi.fn());
const reset = vi.hoisted(() => vi.fn());
const optOutCapturing = vi.hoisted(() => vi.fn());
const optInCapturing = vi.hoisted(() => vi.fn());
const hasOptedOutCapturing = vi.hoisted(() => vi.fn(() => false));
const stopSessionRecording = vi.hoisted(() => vi.fn());
const startSessionRecording = vi.hoisted(() => vi.fn());
const register = vi.hoisted(() => vi.fn());

vi.mock("posthog-js", () => ({
  default: {
    init,
    identify,
    reset,
    opt_out_capturing: optOutCapturing,
    opt_in_capturing: optInCapturing,
    has_opted_out_capturing: hasOptedOutCapturing,
    stopSessionRecording,
    startSessionRecording,
    register,
  },
}));

describe("account identity join (#14206)", () => {
  const ACCOUNT_ID = "42";

  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    identify.mockReset();
    reset.mockReset();
    optOutCapturing.mockReset();
    optInCapturing.mockReset();
    hasOptedOutCapturing.mockReset();
    hasOptedOutCapturing.mockReturnValue(false);
    stopSessionRecording.mockReset();
    startSessionRecording.mockReset();
    init.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("identifies as the API's account: namespace with the account id and validated tier", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { identifyAccount } = await import("./analytics-identity");
    identifyAccount(ACCOUNT_ID, { tier: "pro" });
    await vi.waitFor(() =>
      expect(identify).toHaveBeenCalledWith(`account:${ACCOUNT_ID}`, { tier: "pro" }),
    );
  });

  it("accepts a numeric account id and stringifies it", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { identifyAccount } = await import("./analytics-identity");
    identifyAccount(42, { tier: "free" });
    await vi.waitFor(() => expect(identify).toHaveBeenCalledWith("account:42", { tier: "free" }));
  });

  it("drops invalid account ids and invalid tiers", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { identifyAccount } = await import("./analytics-identity");
    for (const bad of [
      "",
      "0",
      "-1",
      "1.5",
      "42;drop",
      "account:evil",
      `${ACCOUNT_ID} `.trim() + "x",
      "1".repeat(21),
    ]) {
      identifyAccount(bad, { tier: "pro" });
    }
    identifyAccount(0);
    identifyAccount(-7);
    identifyAccount(Number.NaN);
    await Promise.resolve();
    expect(identify).not.toHaveBeenCalled();

    identifyAccount(ACCOUNT_ID, { tier: "pro; drop table" });
    await vi.waitFor(() =>
      expect(identify).toHaveBeenCalledWith(`account:${ACCOUNT_ID}`, undefined),
    );
  });

  it("never forwards extra fields such as a session token or signature", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { identifyAccount } = await import("./analytics-identity");
    identifyAccount(ACCOUNT_ID, {
      tier: "free",
      token: "session-secret",
      signature: "0xdeadbeef",
    } as never);
    await vi.waitFor(() =>
      expect(identify).toHaveBeenCalledWith(`account:${ACCOUNT_ID}`, { tier: "free" }),
    );
    const sent = JSON.stringify(identify.mock.calls[0]);
    expect(sent).not.toContain("session-secret");
    expect(sent).not.toContain("0xdeadbeef");
  });

  it("identifies on session gain and resets only when a session is lost", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { syncAccountAnalytics } = await import("./analytics-identity");
    // Anonymous visit: no prior identity, syncing null must not rotate ids.
    syncAccountAnalytics(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(init).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();

    syncAccountAnalytics(ACCOUNT_ID, "free");
    await vi.waitFor(() =>
      expect(identify).toHaveBeenCalledWith(`account:${ACCOUNT_ID}`, { tier: "free" }),
    );

    syncAccountAnalytics(null);
    await vi.waitFor(() => expect(reset).toHaveBeenCalledTimes(1));

    // A second null sync stays quiet.
    syncAccountAnalytics(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("does not reset an existing identity when handed a malformed account id", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { syncAccountAnalytics } = await import("./analytics-identity");
    syncAccountAnalytics(ACCOUNT_ID, "free");
    await vi.waitFor(() => expect(identify).toHaveBeenCalledTimes(1));
    syncAccountAnalytics("not-an-account-id", "free");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(identify).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
  });

  it("resetAnalyticsIdentity always resets the stored identity", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { resetAnalyticsIdentity } = await import("./analytics-identity");
    resetAnalyticsIdentity();
    await vi.waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
  });

  it("is a no-op for any identity/opt-out call when unconfigured", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "");
    const analytics = await import("./analytics-identity");
    analytics.identifyAccount(ACCOUNT_ID, { tier: "pro" });
    analytics.syncAccountAnalytics(ACCOUNT_ID, "pro");
    analytics.syncAccountAnalytics(null);
    analytics.resetAnalyticsIdentity();
    analytics.optOutAnalytics();
    analytics.optInAnalytics();
    expect(analytics.isAnalyticsConfigured()).toBe(false);
    expect(await analytics.isAnalyticsOptedOut()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(init).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    expect(optOutCapturing).not.toHaveBeenCalled();
    expect(optInCapturing).not.toHaveBeenCalled();
  });

  it("reports configuration state", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { isAnalyticsConfigured } = await import("./analytics-identity");
    expect(isAnalyticsConfigured()).toBe(true);
  });
});

describe("analytics opt-out / opt-in (#14206)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    init.mockReset();
    identify.mockReset();
    reset.mockReset();
    optOutCapturing.mockReset();
    optInCapturing.mockReset();
    hasOptedOutCapturing.mockReset();
    hasOptedOutCapturing.mockReturnValue(false);
    stopSessionRecording.mockReset();
    startSessionRecording.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("opting out clears identity first, then persists opt-out and stops replay", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { optOutAnalytics } = await import("./analytics-identity");
    optOutAnalytics();
    await vi.waitFor(() => expect(optOutCapturing).toHaveBeenCalledTimes(1));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(stopSessionRecording).toHaveBeenCalledTimes(1);
    // posthog-js's reset() clears stored consent, so opt_out must come after.
    expect(reset.mock.invocationCallOrder[0]).toBeLessThan(
      optOutCapturing.mock.invocationCallOrder[0],
    );
  });

  it("opting in re-enables capture without touching DNT config", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { optInAnalytics } = await import("./analytics-identity");
    optInAnalytics();
    await vi.waitFor(() => expect(optInCapturing).toHaveBeenCalledTimes(1));
    expect(init.mock.calls[0][1].respect_dnt).toBe(true);
  });

  it("reads the persisted opt-out state, including a DNT-forced opt-out", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { isAnalyticsOptedOut } = await import("./analytics-identity");
    expect(await isAnalyticsOptedOut()).toBe(false);
    hasOptedOutCapturing.mockReturnValue(true);
    expect(await isAnalyticsOptedOut()).toBe(true);
  });
});
