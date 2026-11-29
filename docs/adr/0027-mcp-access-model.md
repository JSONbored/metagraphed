# ADR 0027 — MCP access model: authenticated free access

- **Status:** Accepted · amended 2026-09-30
- **Date:** 2026-08-02
- **Relates to:** #8967 (this ADR), #8608 / #8611 / #8812 (the tiered ceilings,
  blocklist and daily quota that landed on `/mcp` before this was written),
  #7151 / #7153 (the OAuth provider and its GitHub identity), ADR 0020 (API-key
  issuance and storage), ADR 0022 (the deferred paid-tier decision this feeds)

## Current decision — 2026-09-30

The maintainer has approved requiring an account for all public MCP access,
with free sign-in and no new billing requirement. This supersedes the anonymous
MCP policy recorded below. Public REST access retains its existing policy.

- Every MCP mount and catalog profile requires either an OAuth access token or
  a verified `mg_` API key. Missing credentials return HTTP 401 with a
  path-specific RFC 9728 metadata pointer before body parsing or tool dispatch.
- OAuth metadata, client registration and the server card remain public so
  clients can discover the server and complete sign-in. Browser preflight
  requests remain available.
- Authentication reuses the existing rate-limit gate's verified account.
  Session IDs, client names and unverified headers do not establish identity.
  A validated OAuth grant whose account cannot be resolved returns HTTP 503
  with `Retry-After`, rather than proceeding anonymously or requesting consent
  again. Key revocation, account blocks and account quotas retain their checks.
- Free accounts retain the full tool catalog. Existing permissions, paid history
  depth and tier limits still apply; requiring authentication does not introduce
  a subscription purchase or remove a tool.
- The public HTTP router always enables this policy. In-process MCP composers
  may supply their own access policy; their dispatch and schemas are unchanged.

The server card, README and generated authentication guide must state this
policy together. Registration and metadata replace anonymous MCP initialization
as the public discovery path.

## Historical rationale — 2026-08-02

The following records the earlier decision and its evidence at that date. Its
anonymous MCP access clauses are superseded by the current decision above.

## Context

`/mcp` is the surface with the largest plans attached to it and the least
written down about who may call it. This ADR records the decision that had been
accreting in code without ever being stated.

**The starting assumption was wrong, and that matters for the decision.** The
issue behind this ADR described `/mcp` as "fully public … no `Authorization`
check, no bearer verification, no `WWW-Authenticate` challenge, no
`/.well-known/oauth-protected-resource`", with three auth systems built and
none connected. Checking the tree and then production found most of that had
already been built:

| control                                                | state | where                                                       |
| ------------------------------------------------------ | ----- | ----------------------------------------------------------- |
| `Authorization: Bearer mg_…` verified                  | live  | `workers/tiered-rate-limit.ts:219-222` via `validateApiKey` |
| per-tier ceilings, not a flat 100/60s                  | live  | `MCP_TIERED_RATE_LIMIT`, `src/mcp-server.ts` (#8608)        |
| account blocklist ahead of the ceiling                 | live  | `workers/tiered-rate-limit.ts` (#8611)                      |
| cost-weighted daily quota                              | live  | `workers/tiered-rate-limit.ts` (#8812)                      |
| `/.well-known/oauth-protected-resource`                | live  | `@cloudflare/workers-oauth-provider`                        |
| `/.well-known/oauth-protected-resource/mcp` (RFC 9728) | live  | same                                                        |
| `/.well-known/oauth-authorization-server`              | live  | same                                                        |
| `WWW-Authenticate` on 401                              | live  | same                                                        |

Verified against production, not inferred. A POST to `/mcp` with a Bearer token
the provider cannot validate returns:

```
HTTP/2 401
www-authenticate: Bearer realm="OAuth",
  resource_metadata="https://api.metagraph.sh/.well-known/oauth-protected-resource/mcp",
  error="invalid_token"
```

while an anonymous POST returns 200.

So the honest description of today is not "public with no auth". It is **an
OAuth 2.1 protected resource that permits anonymous access** — which is Model B
already implemented, arrived at incrementally and never named.

Two things were genuinely missing, and both follow from never having made the
decision explicitly:

1. **Nobody could measure it.** No event carried whether a call was
   authenticated, so "what share of MCP traffic is authenticated" — the
   question any decision to extend the tier system starts from — was
   unanswerable.
2. **We were telling registries the opposite.** The MCP server card advertised
   `"authentication": "none"`. Registry consumers were being told a
   security-relevant property of the endpoint that was false, and the OAuth
   metadata that makes Claude/ChatGPT-class clients authenticate natively was
   invisible to anything reading the card.

## Decision

**Model B: public by default, authentication optional and additive.**

1. **Anonymous access stays.** Any client may call any currently-published tool
   with no credential, at 100 requests/60s per IP.
2. **Authentication is offered on one header.** `Authorization: Bearer` accepts
   either an `mg_…` API key (Unkey, tiered per `rpc_accounts.tier`) or an OAuth
   2.1 access token from the in-repo authorization server. The OAuth path is
   advertised through RFC 9728 metadata so spec-aware clients discover it
   without configuration.
3. **Authentication buys throughput, not reach — for now.** 500/60s keyed,
   higher on paid tiers, plus a cost-weighted daily quota. It does not unlock
   tools or surfaces today, and the server card now says so in those words.
4. **Any future privileged capability is gated on authentication**, and adding
   the first one is the trigger to revisit clause 3 — not a decision to be made
   inside that feature's PR.
5. **`auth_tier` is emitted on every `$mcp_*` event**, so clause 3 can be
   revisited against data rather than intuition.

## Why not the alternatives

**Model A (public, committed — no auth at all).** Rejected because it is no
longer achievable without _removing_ working code. The OAuth provider, the key
system and the tier ceilings are deployed and serving. Model A would mean
deleting a live resource-server posture to reach a simpler state we are not in.

**Model C (authentication required).** Rejected because anonymous
discoverability is the funnel, not an accident. 30 days of `$mcp_initialize`
data shows the top clients are registry crawlers and probes — `glimind-probe`
(1,912), `mcpregistry` (661), `glama` (188), `smithery-probe` (168). Those
listings are how agent clients find the server at all. Requiring auth would
trade the distribution channel for access control over data that is, by design,
public: the registry exists to be read.

The asymmetry decides it. Anonymous reads cost us rate-limited compute against
already-public data. Anonymous _writes_ or privileged reads would cost
something real — and there are none, which is exactly why clause 4 exists.

## Consequences

- **The rate limit is the security boundary for anonymous callers.** It is
  best-effort by construction (Cloudflare's binding will not trip on a
  sufficiently concurrent burst), so it must never be the only thing standing
  between an anonymous caller and an expensive or mutating operation. Clause 4
  is what keeps that true.
- **`credential`-in-tool-arguments survives, but is no longer the only shape.**
  #9009 landed the session-bound credential store: an authenticated caller
  registers a surface credential once (`store_surface_credential`) and
  `call_subnet_surface` resolves it from that store, so the secret never
  travels through tool arguments. The in-band argument stays fully supported
  for anonymous callers — removing it would shrink anonymous reach, which
  clause 1 forbids — and is deprecated-with-a-notice, not rejected, for
  authenticated ones. **This is the first privileged capability on `/mcp`, so
  clause 4 has now fired**: the three store tools require authentication and
  refuse anonymous callers outright. Clause 3 is unchanged for every other
  tool — authentication still buys throughput, and now one capability.
- **Tier changes are now observable.** `$mcp_auth_tier` distinguishes
  `anonymous` from `free` / `community` / `paid`, so the paid-tier question ADR
  0022 deferred can be answered with measured MCP demand instead of a guess.
- **The server card is a contract with registries.** It said `none` for long
  enough that this ADR exists partly to record that a discovery document
  drifting from reality is a defect, not cosmetics — the same class as ADR
  0026's write path claiming a coalescing that did not happen.

## Implementation status

Landed with this ADR:

- `$mcp_auth_tier` on every `$mcp_*` event, resolved by the rate-limit gate
  that already verified the token (no second verification).
- Server card `authentication: "optional"` plus a structured
  `authentication_detail` describing anonymous, OAuth and API-key access, and
  stating plainly that auth does not currently unlock tools.

Already live before it (see the table above): bearer verification, tiered
ceilings, blocklist, daily quota, and the full RFC 9728 / `WWW-Authenticate`
resource-server posture.

Landed after it:

- The session-bound surface-credential store (#9009) —
  `src/mcp-surface-credentials.ts` plus `store_surface_credential` /
  `list_surface_credentials` / `delete_surface_credential`. Requires the
  `MCP_SURFACE_CREDENTIAL_SECRET` worker secret; without it the store refuses
  every operation rather than degrading to plaintext, and
  `call_subnet_surface` keeps working with an in-band `credential`.
- The OAuth 2.0 client-credentials grant for machine callers —
  `src/oauth-client-credentials.ts`. Every other authenticated path is a
  person (GitHub sign-in or a wallet-minted `mg_` key), so automation had to
  borrow a person's credential and was attributed to them. A deployment
  declares confidential clients in two secrets:
  - `MCP_OAUTH_CLIENTS`, a JSON array of
    `{ "client_id", "secret_sha256", "write_tools"? }`. Generate each client
    secret with `openssl rand -hex 32` and store only its digest
    (`printf %s "$SECRET" | shasum -a 256 | cut -d' ' -f1`).
  - `MCP_OAUTH_TOKEN_SECRET`, at least 32 random characters, which signs the
    tokens. Without it the grant is not offered, and the native runtime
    refuses a declaration that lacks it, or is malformed, at start.

  How it behaves:
  - `POST /oauth/token` with `grant_type=client_credentials`
    (`client_secret_basic` or `client_secret_post`) returns a one-hour bearer
    token and no refresh token. The digest is compared in constant time.
  - The token carries `mcp:read` — every `readOnlyHint` tool, plus resource
    reads, subscriptions, completions, prompts and the event stream — and one
    `mcp:tool:<name>` per write tool the declaration names. Anything else is a
    403 `insufficient_scope`. The credential-store tools stay a person's.
  - It identifies the client and never a person: no GitHub login or account
    id on `ctx.props`, its own `oauth-client:<id>` rate-limit bucket on the
    keyed ceiling, `$mcp_auth_tier` `oauth-client`, distinct id
    `oauth-client:<id>`, and an `mcp_oauth_client_request` log line naming
    the client and tools for each MCP POST. Like every request log, it is
    off when `METAGRAPH_DISABLE_REQUEST_LOGS` is set.
  - Tokens are stateless and bound to the issuing origin. They are signed
    with the token secret, salted with the client's digest, so the
    declaration alone mints nothing. They are re-checked against the current
    declaration on every request, so removing a client, rotating its secret
    or withdrawing a write tool takes effect immediately.
  - Dynamic registration refuses a client that asks for `client_credentials`
    without the authorization-code flow, and no registered client can obtain
    the grant. The authorization server metadata lists it only while clients
    are declared. The person-facing flows and their `profile` scope are
    unchanged.

Deliberately not in scope, tracked separately:

- Deciding whether any of the _read_ tools should require authentication.
  Clause 4 fired for a write capability; it says nothing about narrowing the
  anonymous read surface, and doing that would trade the distribution channel
  for access control over deliberately-public data.
