# API keys

## Keys in the application's own database

Where the native account store is bound (`ACCOUNT_STATE_STORE`), every key is minted, verified and revoked in
PostgreSQL (`app.account_api_keys`, migration 0066), with no third party in the request path:

- **Form.** `mg_<prefix>_<secret>`: an 8-byte public prefix and a 32-byte secret, both lowercase hex. The prefix is
  the key's id everywhere a key is named, including `DELETE /api/v1/keys/{key_id}`. The secret is returned once, at
  creation, and only its SHA-256 is stored; a verifier compares the digests in constant time.
- **Row.** The prefix, the secret's digest, the owning wallet user (`app.users`, kind `rpc`, migration 0075), its
  scopes (`api:read`), `created_at`, `last_used_at` (to the minute) and `revoked_at`. A revoked key keeps its row,
  so its prefix is never issued again. An account holds at most ten live keys, enforced under a lock on its user row.
- **Verification.** Every request that presents a key is verified against its row: one primary-key read, never
  cached as a positive. The key draws on its account's tier (read live, so a promotion moves every key at once),
  usage, quota and block, exactly as the account's other calls do, and opens an MCP session as that account.
- **Revocation.** `DELETE /api/v1/keys/{key_id}` sets `revoked_at`; the key is refused on its next request.

Keys minted before this store are still answered, through `POST /api/v1/internal/keys/verify`: the producer
identity plane's where one is bound, then Unkey's, and Unkey only with a root key in its own `unkey_` form. Such a
key names no serving account (an Unkey key's `externalId` is an id of the retired Worker database), so it is served
at the keyed tier, bucketed by its caller, and never cached as a positive. Nothing mints there any more.

## Refusal

A request that presents an `mg_` key (`Authorization: Bearer mg_...`) is served only once the key verifies, on
every route: the router checks it before the cache, the payment gate or any handler runs. Anything short of a live
key is refused with HTTP 401, `x-api-key-refusal: <code>` and
`www-authenticate: Bearer error="invalid_token", error_description="<message>"`, never served as anonymous and
never as an empty success. The MCP endpoints answer the same 401 in their JSON-RPC error shape.

| Code                        | Meaning                                                             |
| --------------------------- | ------------------------------------------------------------------- |
| `invalid_key`               | No live key: unknown, malformed, a wrong secret or a missing scope. |
| `key_revoked`               | A key its account revoked.                                          |
| `key_verifier_unavailable`  | The verifier exists but could not answer (the database, the plane). |
| `key_verifier_unconfigured` | No verifier for the key's form is configured on this deployment.    |

Only a verifier's definitive answer is ever cached. A verifier that could not answer, or is not configured, is
asked again on the next request. The internal verify route says which: `UNAVAILABLE` (503) and `UNCONFIGURED` are
never reported as `NOT_FOUND`.

# Internal API-key state capability

`POST /api/v1/internal/keys/state` checks the application ledger for a
provider key identifier and its verified account identity. It requires the
same internal token as `/api/v1/internal/keys/verify`; it does not accept a
wallet session as that capability. The request body is
`{ "keyId": "key_example", "accountId": "7" }`.

The response is `{ "state": "..." }`, with `cache-control: no-store`:

| State       | Meaning                                                                                                                                        |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `active`    | The key row is active, its account matches the verified identity, and its owner account exists.                                                |
| `pending`   | A revocation intent is recorded; access must be denied.                                                                                        |
| `revoked`   | Completed revocation is recorded; access must be denied.                                                                                       |
| `unmanaged` | No application row exists for this provider identifier. This is not an authorization grant; a request must obtain fresh external verification. |
| `denied`    | A known key has an invalid or mismatched account binding, or its owner account no longer exists.                                               |

Pending or revoked rows deny access even when the supplied account differs.
A missing binding, database failure, invalid body, or invalid token produces
an error response; none is treated as an unmanaged credential.

The query uses the existing unique provider-key index and the account
primary key. It requires a Hyperdrive configuration with query caching
disabled. There is no application cache for these state results.
[Cloudflare documents that writes do not invalidate cached SELECT results
and recommends a cache-disabled configuration for authentication reads.](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/)

The internal verification route checks ledger state after the provider
responds. A successful internal result adds `keyId` and `managed` to the
existing `valid`, `code`, `tier`, and `accountId` fields. Managed results
require an active matching ledger row. Unmanaged results retain the freshly
verified provider identity without inserting a ledger row. The provider
remains the source for tier values; the ledger guard does not change them.

The key list adds `revocation_requested_at` and `revocation_state` to each
existing row. The states are `active`, `pending`, and `revoked`, with
`revoked_at` taking precedence over a pending timestamp. The nullable intent
column preserves existing records and can be deployed before its writers.

Apply migration 0038 and verify the nullable column in the bound database
before deploying the internal capability. Then deploy its request enforcement
consumers and the compatible settings UI. The intent writer requires the
migration, capability, all enforcing readers, and UI to be confirmed deployed.
The capability uses an explicit typed SELECT projection; the generated live
schema snapshot follows its separate refresh and policy workflow tracked in
#12072.

Once revocation intent can be persisted, compatible rollbacks must retain the
internal state capability and every reader that checks the ledger on each
request. A reader that relies only on a cached positive verification result
is not a compatible rollback target.

The owned DELETE route records `revocation_requested_at` before calling the
provider. This immediately causes the state readers to deny access. An intent
write failure leaves provider state untouched and returns the existing error.
Unknown IDs and IDs owned by another account retain the same 404 response.

After intent commits, provider failure or a failed completion write returns
HTTP 502 with this body:

```json
{
  "error": {
    "code": "KEY_REVOCATION_PENDING",
    "message": "Key access is disabled. Revocation confirmation is pending; retry."
  },
  "key_id": "key_example",
  "revoked": false,
  "revocation_state": "pending",
  "access_disabled": true
}
```

The key list continues to show pending until completion is persisted. Retrying
the same DELETE preserves the first intent timestamp and retries provider
confirmation. Once the provider confirms and the completion write succeeds,
the response is the existing HTTP 200 `{ "key_id": "key_example", "revoked": true }`.
Repeating an owned completed revoke returns that same success without another
provider call. There is no background retry; the settings UI offers the retry
action and refreshes the list after both successful and failed requests.

The ledger guard addresses application-managed state. Changes made directly
at the external provider still require a new provider observation; the ledger
does not independently observe provider-side disable, deletion, or expiry.

## Keys on the producer identity plane (#13040)

Where the native environment binds the producer identity plane (`identity` in its options, `IDENTITY_PLANE` in each
owner's environment) beside the native account store, the store mints every new key, and the plane's keys stay
listed and revocable until none is left. With a plane and no native store, keys live on the plane:

- `POST`, `GET` and `DELETE /api/v1/keys` mint, list and revoke through the plane's `create_api_key`,
  `list_api_keys` and `revoke_api_key`, authorized by the SHA-256 of the session token. A wallet login opens that
  plane session as it issues the token, and returns no token when the plane refuses or cannot be reached.
- `POST /api/v1/internal/keys/verify` answers the plane's `authenticate` for the API's audience and scope, with
  `cache-control: no-store`:
  `{ "valid": true, "code": "VALID", "tier": null, "accountId": null, "planeAccountId": "<uuid>", "plane": true }`.
  The validator never stores it as a positive, so a revoked key, or one whose plane account is disabled
  (`authenticate` refuses a disabled owner), refuses on its next request, and this state route is not consulted for
  it.
- A plane key carries the keyed tier and names no serving account, so its usage is not counted per account until
  the account mapping of #13040 lands. `/api/v1/keys/usage` and `/api/v1/keys/status` stay on the serving tables.
- Its plane account is its rate-limit bucket, apart from `accountId`, which every consumer reads as a serving
  account: `fullnode-rpc:plane:<uuid>` at the fullnode gate and `<prefix>:<tier>:plane:<uuid>` at the tiered
  limiter, so its keys share one ceiling and no two accounts share one. A key that names neither falls back to its
  caller's address, never a shared literal.
- A root key without Unkey's `unkey_` prefix, such as the fleet's generated placeholder, is never sent to Unkey.
