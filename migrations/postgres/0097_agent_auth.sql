-- Owner-approved Auth.md agent registration (`service_auth`): the private
-- state behind /agent/register, the owner's browser approval and the opaque
-- access tokens it leads to (src/agent-auth.ts, src/agent-auth-store-pg.ts).
--
--   agent_auth_registrations  one agent's request to act for the owner of an
--                             email address: pending until that owner signs
--                             in with GitHub (which must report the address
--                             verified) and approves it with the six-digit
--                             code the agent shows them, then approved for one
--                             hour from that moment, or revoked.
--   agent_auth_ceremonies     one browser approval attempt: its OAuth state,
--                             cookie and CSRF values, the GitHub owner it
--                             resolved to and its bounded code attempts.
--   agent_auth_tokens         the opaque access tokens an approved
--                             registration was issued, each bound to one MCP
--                             audience.
--
-- Every secret is stored as the lowercase hex SHA-256 of its value: the claim
-- token, the user code, the OAuth state, the cookie, the CSRF value and the
-- access token. Each is 32 random bytes from the application (the user code
-- excepted, which is why its attempts are bounded per ceremony and its claim
-- expires in ten minutes), so no slow hash is needed. Times are epoch seconds
-- of the application's clock, the one every comparison below is made against.
--
-- An approved registration belongs to the GitHub user who approved it. The
-- owner keys reference app.users, so removing that user removes everything it
-- approved, and with it every derived token, at once.
--
-- The application bounds this state by admission, not by cleanup: a write
-- that would take a table past its cap (or one registration past its own) is
-- refused, after one bounded reclaim of expired rows. The hourly prune keeps
-- the steady state small. Ceremonies are bounded by their registration's cap
-- alone, so filling the registrations cannot starve an admitted registration's
-- approval, and one address holds only a few live pending registrations.
--
-- The tables start empty and nothing here fills them. The application that
-- writes them refuses to start until its login holds every relation it
-- declares (src/native-source-manifest.ts), so the grant comes with the
-- deployment's own grants and not from this file.
SET LOCAL lock_timeout = '10s';

CREATE TABLE app.agent_auth_registrations (
  id text COLLATE "C" PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,128}$'),
  agent_name text NOT NULL CHECK (char_length(agent_name) BETWEEN 1 AND 80),
  email_hint text NOT NULL CHECK (
    char_length(email_hint) BETWEEN 3 AND 320
    AND email_hint = lower(btrim(email_hint))
  ),
  permissions text[] NOT NULL CHECK (permissions = ARRAY['profile']::text[]),
  claim_token_hash text COLLATE "C" NOT NULL UNIQUE
    CHECK (claim_token_hash ~ '^[0-9a-f]{64}$'),
  user_code_hash text COLLATE "C" NOT NULL
    CHECK (user_code_hash ~ '^[0-9a-f]{64}$'),
  claim_version integer NOT NULL DEFAULT 1 CHECK (claim_version > 0),
  created_at bigint NOT NULL CHECK (created_at > 0),
  expires_at bigint NOT NULL CHECK (expires_at > created_at),
  approved_at bigint CHECK (
    approved_at IS NULL OR (approved_at >= created_at AND approved_at < expires_at)
  ),
  owner_kind text COLLATE "C" CHECK (owner_kind = 'github'),
  owner_id bigint,
  owner_email text,
  revoked_at bigint,
  poll_count integer NOT NULL DEFAULT 0 CHECK (poll_count >= 0),
  next_poll_at bigint NOT NULL DEFAULT 0,
  CHECK (
    (approved_at IS NULL AND owner_kind IS NULL AND owner_id IS NULL AND owner_email IS NULL)
    OR (approved_at IS NOT NULL AND owner_kind IS NOT NULL AND owner_id IS NOT NULL
      AND owner_email IS NOT NULL AND owner_email = email_hint)
  ),
  FOREIGN KEY (owner_kind, owner_id) REFERENCES app.users (kind, id) ON DELETE CASCADE
);

CREATE TABLE app.agent_auth_ceremonies (
  state_hash text COLLATE "C" PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  registration_id text COLLATE "C" NOT NULL
    REFERENCES app.agent_auth_registrations (id) ON DELETE CASCADE,
  claim_version integer NOT NULL CHECK (claim_version > 0),
  cookie_hash text COLLATE "C" NOT NULL CHECK (cookie_hash ~ '^[0-9a-f]{64}$'),
  csrf_hash text COLLATE "C" NOT NULL CHECK (csrf_hash ~ '^[0-9a-f]{64}$'),
  created_at bigint NOT NULL CHECK (created_at > 0),
  expires_at bigint NOT NULL CHECK (expires_at > created_at),
  oauth_consumed_at bigint,
  owner_kind text COLLATE "C" CHECK (owner_kind = 'github'),
  owner_id bigint,
  owner_email text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  consumed_by text COLLATE "C",
  CHECK (
    (owner_kind IS NULL AND owner_id IS NULL AND owner_email IS NULL)
    OR (owner_kind IS NOT NULL AND owner_id IS NOT NULL AND owner_email IS NOT NULL
      AND oauth_consumed_at IS NOT NULL)
  ),
  FOREIGN KEY (owner_kind, owner_id) REFERENCES app.users (kind, id) ON DELETE CASCADE
);

CREATE TABLE app.agent_auth_tokens (
  token_hash text COLLATE "C" PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  registration_id text COLLATE "C" NOT NULL
    REFERENCES app.agent_auth_registrations (id) ON DELETE CASCADE,
  claim_version integer NOT NULL CHECK (claim_version > 0),
  resource text COLLATE "C" NOT NULL CHECK (
    resource IN ('https://api.metagraph.sh/mcp', 'https://api.metagraph.sh/mcp/core')
  ),
  created_at bigint NOT NULL CHECK (created_at > 0),
  expires_at bigint NOT NULL CHECK (expires_at > created_at)
);

-- A registration's own ceremonies and tokens (the per-registration caps and the
-- cascades), each table's oldest expiries (reclaim and prune), an address's
-- live pending registrations (its admission budget), and the owner keys a
-- user's removal cascades through.
CREATE INDEX agent_auth_ceremonies_registration
  ON app.agent_auth_ceremonies (registration_id);
CREATE INDEX agent_auth_tokens_registration
  ON app.agent_auth_tokens (registration_id);
CREATE INDEX agent_auth_registrations_expiry
  ON app.agent_auth_registrations (expires_at, id);
CREATE INDEX agent_auth_ceremonies_expiry
  ON app.agent_auth_ceremonies (expires_at, state_hash);
CREATE INDEX agent_auth_tokens_expiry
  ON app.agent_auth_tokens (expires_at, token_hash);
CREATE INDEX agent_auth_registrations_pending_hint
  ON app.agent_auth_registrations (email_hint, expires_at)
  WHERE approved_at IS NULL AND revoked_at IS NULL;
CREATE INDEX agent_auth_registrations_owner
  ON app.agent_auth_registrations (owner_kind, owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX agent_auth_ceremonies_owner
  ON app.agent_auth_ceremonies (owner_kind, owner_id) WHERE owner_id IS NOT NULL;
