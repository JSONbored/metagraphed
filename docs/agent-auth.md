# Owner-approved agent registration (Auth.md `service_auth`)

An agent can act for a person only after that person approves it. The agent
registers against an email address; the owner of that address signs in with
GitHub, which must report the address verified, and approves the agent with
the six-digit code the agent shows them. Only then does the agent's claim
become an ES256 identity assertion and opaque access tokens for the MCP server.
Signing in alone approves nothing.

## The flow

1. `POST /agent/register` with `type=service_auth`, `login_hint` (the owner's
   email) and an optional `client_name`. The answer carries a `claim_token`,
   the `user_code` to show the owner and the `verification_uri` to send them
   to. The claim lives ten minutes.
2. The agent polls `POST /oauth/token` with
   `grant_type=urn:workos:agent-auth:grant-type:claim` and its `claim_token`,
   no faster than every five seconds. It answers `authorization_pending` until
   the owner approves.
3. The owner opens the `verification_uri`, continues to GitHub, returns to an
   approval page naming the agent, and enters the code. Five wrong codes end
   that browser session.
4. The next poll answers an `access_token` (`mg_agent_…`), bound to
   `https://api.metagraph.sh/mcp` unless `resource` names
   `https://api.metagraph.sh/mcp/core`, and an `identity_assertion` that stays
   valid for one hour from the approval.
5. Within that hour, `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`
   with the assertion buys further access tokens, for either audience.

`POST /agent/claim` shows the same claim again with a fresh code, and
`POST /agent/rotate` replaces the claim token; either ends any browser approval
already in flight. `GET /oauth/jwks` publishes the assertion key.

An access token acts with its owner's account and tier. Revocation is
`POST /oauth/revoke` (or the token endpoint) with the access token, which ends
that token, or with the identity assertion, which ends the registration and
every token it led to. The owner can also revoke a registration by
`registration_id` with their own OAuth bearer.

## Storage and configuration

`migrations/postgres/0097_agent_auth.sql` creates the private registration,
approval and token tables. Every secret is stored only as its SHA-256. The
tables are bounded by admission caps, and the hourly schedule prunes expired
rows. One email address holds at most five live pending registrations. Browser
approvals are capped per registration only, so unauthenticated registrations
filling the store cannot block the approval of one already admitted.

The flow answers `503`, and the authorization-server metadata does not
advertise its `agent_auth` block, unless every one of these is present:

- the native `AGENT_AUTH_STORE` (migration 0097 applied and granted),
- `AUTHMD_SIGNING_JWK`, a P-256 private JWK dedicated to this protocol,
- the `AGENT_AUTH_RATE_LIMITER` policy (60 requests a minute per address),
- the GitHub sign-in settings and account storage the OAuth sign-in uses.

The owner's GitHub sign-in reuses the existing OAuth app and its
`/oauth/callback/github` callback, asking for `read:user user:email` so the
verified addresses can be read.
