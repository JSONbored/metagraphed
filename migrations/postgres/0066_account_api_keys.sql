-- API keys in the application's own database (ADR 0029 phase 6): minted,
-- verified and revoked here, with no third party in the request path.
--
-- A key is `mg_<prefix>_<secret>` (the ADR 0020 form): 8 random bytes of
-- public prefix and 32 random bytes of secret, both lowercase hex. The prefix
-- finds the row and is safe to show, log and name in a URL. The secret is the
-- credential, and only its SHA-256 is stored; a verifier compares digests in
-- constant time. 32 random bytes need no slow hash, since there is nothing
-- guessable to protect.
--
-- A key belongs to the wallet account that minted it, so its requests draw on
-- that account's tier, usage, quota and block like any other of its calls. A
-- revoked key keeps its row with `revoked_at` set: the account's list still
-- shows it, and its prefix is never issued again.
--
-- The table starts empty and nothing here fills it. Nothing writes it before
-- the application that mints keys starts, and that application refuses to
-- start until its login holds every relation it declares
-- (src/native-source-manifest.ts), so the grant comes with the deployment's
-- own grants and not from this file.

CREATE TABLE app.account_api_keys (
  prefix text COLLATE "C" PRIMARY KEY CHECK (prefix ~ '^[0-9a-f]{16}$'),
  secret_sha256 bytea NOT NULL CHECK (octet_length(secret_sha256) = 32),
  account_id bigint NOT NULL REFERENCES app.rpc_accounts (id) ON DELETE CASCADE,
  scopes text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 8),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);

-- An account's own list, newest first, and its count of live keys.
CREATE INDEX account_api_keys_by_account
  ON app.account_api_keys (account_id, created_at DESC);
