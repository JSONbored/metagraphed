import { hasAnalyticsToken, loadAnalyticsClient } from "./analytics";

/**
 * Browser identity join + opt-out/reset (metagraphed#14206).
 *
 * Kept in its own module (not in `analytics.ts`, which the root route imports)
 * so it stays in the lazy route chunks that use it -- the settings privacy
 * control and the wallet session hook -- and never grows the global client
 * entry.
 *
 * The API/MCP Worker keys authenticated callers as `account:<accountId>`
 * (`USAGE_ACCOUNT_NAMESPACE` in src/usage-telemetry.ts), where the id is the
 * numeric account id `POST /api/v1/auth/wallet/verify` returns in
 * `account.id`. The browser identifies with that SAME distinct id on an
 * authenticated wallet session so browser and API events merge into one
 * person profile deliberately -- and ONLY on an authenticated session: a
 * read-only wallet connect never calls this.
 *
 * What is never sent: the session token, its signature, the wallet source or
 * expiry -- only the numeric account id and, when present, the validated
 * `tier` label. The id is validated as a positive integer string so a
 * malformed or attacker-influenced value cannot mint arbitrary distinct ids;
 * anything that fails validation is dropped (never resetting an unrelated
 * identity).
 */
export const ANALYTICS_ACCOUNT_PREFIX = "account:";

export function isValidAnalyticsAccountId(accountId: unknown): accountId is string {
  return typeof accountId === "string" && /^[1-9]\d{0,19}$/.test(accountId);
}

function analyticsTier(tier: unknown): string | undefined {
  return typeof tier === "string" && /^[A-Za-z0-9_.-]{1,32}$/.test(tier) ? tier : undefined;
}

/** Whether this build has a PostHog project token configured. Settings uses
 * this to hide the analytics control in builds where nothing is collected. */
export function isAnalyticsConfigured(): boolean {
  return hasAnalyticsToken();
}

let identifiedAccount: string | null = null;

/** Identify the browser as `account:<accountId>` (the API's own namespace). */
export function identifyAccount(
  accountId: string | number,
  properties: { tier?: string | null } = {},
): void {
  if (!hasAnalyticsToken()) return;
  const id = typeof accountId === "number" ? String(accountId) : accountId;
  if (!isValidAnalyticsAccountId(id)) return;
  identifiedAccount = id;
  const tier = analyticsTier(properties.tier);
  void loadAnalyticsClient().then((posthog) => {
    posthog?.identify(`${ANALYTICS_ACCOUNT_PREFIX}${id}`, tier ? { tier } : undefined);
  });
}

/** Sync analytics identity to the current wallet session.
 *
 * A session identifies as `account:<accountId>`; losing a session resets only
 * when this module actually identified someone before, so an anonymous visit
 * never rotates its anonymous id on mount/logout. Explicit user reset/opt-out
 * uses `resetAnalyticsIdentity` / `optOutAnalytics` instead. */
export function syncAccountAnalytics(accountId: string | null, tier?: string | null): void {
  if (!hasAnalyticsToken()) return;
  if (accountId) {
    identifyAccount(accountId, { tier });
    return;
  }
  if (identifiedAccount !== null) {
    identifiedAccount = null;
    void loadAnalyticsClient().then((posthog) => posthog?.reset());
  }
}

/** Forget the PostHog identity/person and rotate to a fresh anonymous id. */
export function resetAnalyticsIdentity(): void {
  identifiedAccount = null;
  if (!hasAnalyticsToken()) return;
  void loadAnalyticsClient().then((posthog) => posthog?.reset());
}

/** Turn browser analytics off and clear the stored identity.
 *
 * Order matters: posthog-js's `reset()` clears stored consent (it warns that
 * reset after opt-in turns capturing back off), so `reset()` runs FIRST and
 * `opt_out_capturing()` after it is what persists the opt-out. Session replay
 * is stopped as well, and posthog-js keeps honoring DNT/GPC regardless. */
export function optOutAnalytics(): void {
  identifiedAccount = null;
  if (!hasAnalyticsToken()) return;
  void loadAnalyticsClient().then((posthog) => {
    if (!posthog) return;
    posthog.reset();
    posthog.opt_out_capturing();
    posthog.stopSessionRecording();
  });
}

/** Re-enable browser analytics after an explicit opt-in. DNT/GPC still wins:
 * posthog-js evaluates respect_dnt at the consent getter, so this cannot
 * override a browser-level do-not-track signal. */
export function optInAnalytics(): void {
  if (!hasAnalyticsToken()) return;
  void loadAnalyticsClient().then((posthog) => posthog?.opt_in_capturing());
}

/** Whether this browser is currently opted out (including DNT/GPC via
 * posthog-js's own consent check). `false` when unconfigured. */
export function isAnalyticsOptedOut(): Promise<boolean> {
  if (!hasAnalyticsToken()) return Promise.resolve(false);
  return loadAnalyticsClient().then((posthog) =>
    posthog ? posthog.has_opted_out_capturing() === true : false,
  );
}
