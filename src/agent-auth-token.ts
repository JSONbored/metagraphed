// The opaque access token an owner-approved Auth.md registration is issued
// (src/agent-auth.ts). Dependency-free, because the entrypoint's per-request
// routing and the API-key gate both ask whether a Bearer is one of these: it
// starts `mg_` like an API key, but it is not one, and it must reach the OAuth
// provider's external-token resolver instead of the key verifier.

/** Every agent access token's prefix. No API key can carry it: account keys
 * are `mg_<16 hex>_...` and the legacy keys are base58 after `mg_`, and
 * neither alphabet has an underscore after `agent`. */
export const AGENT_ACCESS_TOKEN_PREFIX = "mg_agent_";

/** A well-formed agent access token: the prefix and 32 random bytes,
 * unpadded base64url. */
export const AGENT_ACCESS_TOKEN_PATTERN = /^mg_agent_[A-Za-z0-9_-]{43}$/;

/** Does this bare credential claim to be an agent access token? A shape check
 * for routing only: the resolver decides whether it is live. */
export function isAgentAccessToken(value: string): boolean {
  return value.startsWith(AGENT_ACCESS_TOKEN_PREFIX);
}
