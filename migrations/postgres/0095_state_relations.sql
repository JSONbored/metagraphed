-- Accounts, identity and relations over time (ADR 0029 phase 5).
--
-- Two kinds of table, each for what its source can say:
--
--   from the chain core, for all of history
--     state.relation_events  every event that changes who an account is
--                            or who acts for it: identities, proxies,
--                            multisig operations, key swaps, EVM keys, past
--                            liquidity positions, limit orders, subnet
--                            leases, crowdloans and gamma deposits, with
--                            typed keys (account, counterparty, subnet, the
--                            item an event is about, its amount)
--     state.admin_actions    every AdminUtils call and every Sudo call, the
--                            call a Sudo call dispatched unwrapped, with the
--                            subnet it names and whether it took effect
--
--   from complete storage reads, as validity ranges (ADR 0029 section 2)
--     state.identities, state.proxies, state.coldkey_swap_announcements,
--     state.coldkey_swap_policy, state.coldkey_successors,
--     state.hotkey_successors, state.evm_associations
--
-- Events cannot rebuild current state on their own: Proxy.remove_proxies and
-- kill_pure emit no ProxyRemoved, a coldkey swap moves an identity without
-- ChainIdentitySet, and an account set up before the chain core's floor has
-- no event in it. The storage reads hold what is, from their first
-- observation on; the events hold when and by which extrinsic each change
-- was made, as far back as the chain core reaches.
--
-- The event-derived tables are kept by one statement trigger on chain.events.
-- The writer inserts a batch's extrinsics before its events, in one
-- transaction, so an event's extrinsic is there to read. Each statement's own
-- rows are derived as they land, the producer's backfill toward genesis
-- included, and the rows held before this file are derived by the writer
-- itself, a bounded slice per insert, never by this file (relation_fill, as
-- 0068's fill). A derived row is keyed by the event or extrinsic it comes
-- from and written ON CONFLICT DO NOTHING, so a row derived twice is one row.
-- The trigger is SECURITY DEFINER, owned by the schema owner like every table
-- here, so the writing role needs no grant on them; a failure to derive is
-- recorded (relation_misses) and retried by later inserts, never a failed
-- insert of the chain core.
--
-- Keys are the 32-byte public key (bytea), as state.commitments keeps them:
-- an account a relation names may never have signed or staked, so it may
-- have no chain.accounts row, and SS58 needs a Blake2 checksum SQL does not
-- have. Readers render SS58. Event arguments are the decoded SCALE values the
-- chain core holds: an AccountId32 is [[b0, ..., b31]], an H256 or H160 its
-- bytes in one more array, an integer a number possibly wrapped in a
-- one-element array (a NetUid or balance newtype), an Option or enum
-- {"name": variant, "values": ...}; an event with unnamed fields is an array
-- of them in order.
SET LOCAL lock_timeout = '10s';

-- The bytes a SCALE value holds: its single-element array wrappers peeled,
-- then an array of integers 0..255. NULL for anything else, never an error:
-- these run inside the chain core's insert.
CREATE FUNCTION state.scale_bytes(v jsonb) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
AS $$
DECLARE
  n integer;
  out bytea;
BEGIN
  FOR depth IN 1..8 LOOP
    EXIT WHEN v IS NULL OR jsonb_typeof(v) <> 'array' OR jsonb_array_length(v) <> 1
      OR jsonb_typeof(v -> 0) <> 'array';
    v := v -> 0;
  END LOOP;
  IF v IS NULL OR jsonb_typeof(v) <> 'array' THEN
    RETURN NULL;
  END IF;
  n := jsonb_array_length(v);
  IF n = 0 THEN
    RETURN '\x'::bytea;
  END IF;
  IF n > 65536 OR EXISTS (SELECT FROM jsonb_array_elements(v) e
      WHERE CASE WHEN jsonb_typeof(e) = 'number' AND e::text ~ '^[0-9]{1,3}$'
        THEN e::text::integer > 255 ELSE true END) THEN
    RETURN NULL;
  END IF;
  SELECT decode(string_agg(lpad(to_hex(e::text::integer), 2, '0'), '' ORDER BY o), 'hex') INTO out
  FROM jsonb_array_elements(v) WITH ORDINALITY AS t(e, o);
  RETURN out;
END $$;

CREATE FUNCTION state.scale_account(v jsonb) RETURNS bytea
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
RETURN (SELECT b FROM (SELECT state.scale_bytes(v) AS b) s WHERE octet_length(b) = 32);

-- An H256 or H160: an order id, a call hash, an EVM key.
CREATE FUNCTION state.scale_hash(v jsonb) RETURNS bytea
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
RETURN (SELECT b FROM (SELECT state.scale_bytes(v) AS b) s WHERE octet_length(b) IN (20, 32));

-- An integer, through newtype wrappers and an Option's Some; NULL for None.
CREATE FUNCTION state.scale_int(v jsonb) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
AS $$
BEGIN
  FOR depth IN 1..8 LOOP
    IF v IS NULL THEN
      RETURN NULL;
    END IF;
    CASE jsonb_typeof(v)
      WHEN 'number' THEN
        RETURN CASE WHEN v::text ~ '^-?[0-9]{1,39}$' THEN v::text::numeric END;
      WHEN 'string' THEN
        RETURN CASE WHEN (v #>> '{}') ~ '^-?[0-9]{1,39}$' THEN (v #>> '{}')::numeric END;
      WHEN 'array' THEN
        IF jsonb_array_length(v) <> 1 THEN
          RETURN NULL;
        END IF;
        v := v -> 0;
      WHEN 'object' THEN
        IF v ? 'name' AND v ? 'values' THEN
          IF v ->> 'name' <> 'Some' THEN
            RETURN NULL;
          END IF;
          v := v -> 'values';
        ELSIF (SELECT count(*) FROM jsonb_object_keys(v)) = 1 THEN
          v := (SELECT value FROM jsonb_each(v));
        ELSE
          RETURN NULL;
        END IF;
      ELSE
        RETURN NULL;
    END CASE;
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION state.scale_netuid(v jsonb) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
RETURN (SELECT n::integer FROM (SELECT state.scale_int(v) AS n) s WHERE n BETWEEN 0 AND 65535);

-- A byte string as UTF-8 text; NULL where the bytes are not UTF-8.
CREATE FUNCTION state.scale_text(v jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
AS $$
DECLARE
  b bytea := state.scale_bytes(v);
BEGIN
  IF b IS NULL THEN
    RETURN CASE WHEN jsonb_typeof(v) = 'string' THEN v #>> '{}' END;
  END IF;
  RETURN convert_from(b, 'UTF8');
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END $$;

-- An event argument by name, or by position for an event whose fields are
-- unnamed; `a|b` takes the first of several that is present.
CREATE FUNCTION state.scale_arg(args jsonb, field text) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
RETURN (
  SELECT CASE
    WHEN jsonb_typeof(args) = 'array' AND f ~ '^[0-9]{1,2}$' THEN args -> f::integer
    WHEN jsonb_typeof(args) = 'object' THEN args -> f
  END
  FROM unnest(string_to_array(field, '|')) WITH ORDINALITY AS t(f, o)
  WHERE CASE
    WHEN jsonb_typeof(args) = 'array' AND f ~ '^[0-9]{1,2}$' THEN args -> f::integer
    WHEN jsonb_typeof(args) = 'object' THEN args -> f
  END IS NOT NULL
  ORDER BY o
  LIMIT 1
);

-- A call's arguments as one object: the chain core holds a top-level call's
-- as [{"name", "type", "value"}], a dispatched call's as an object already.
CREATE FUNCTION state.call_fields(args jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
RETURN CASE
  WHEN jsonb_typeof(args) = 'object' THEN args
  WHEN jsonb_typeof(args) = 'array' THEN (
    SELECT COALESCE(jsonb_object_agg(a ->> 'name', a -> 'value'), '{}'::jsonb)
    FROM jsonb_array_elements(args) a
    WHERE jsonb_typeof(a) = 'object' AND a ? 'name' AND a ? 'value')
END;

-- The identity a set_identity call carried, wherever the extrinsic holds it
-- (the top-level call, or one a proxy, batch or multisig dispatched). NULL
-- when the extrinsic holds none, or more than one, since an event names only
-- its account and two calls could not be told apart.
CREATE FUNCTION state.identity_detail(args jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, state
RETURN (
  WITH found AS (
    SELECT o FROM (SELECT state.call_fields(args) AS o) top
    WHERE jsonb_typeof(args) = 'array' AND o ? 'name' AND o ? 'discord' AND o ? 'description'
    UNION ALL
    SELECT o FROM jsonb_path_query(args,
      'strict $.** ? (exists (@.name) && exists (@.discord) && exists (@.description))') o
  )
  SELECT jsonb_build_object('identity', jsonb_build_object(
    'name', state.scale_text(o -> 'name'),
    'url', state.scale_text(o -> 'url'),
    'github_repo', state.scale_text(o -> 'github_repo'),
    'image', state.scale_text(o -> 'image'),
    'discord', state.scale_text(o -> 'discord'),
    'description', state.scale_text(o -> 'description'),
    'additional', state.scale_text(o -> 'additional')))
  FROM found
  WHERE (SELECT count(*) FROM found) = 1
);

-- The multisig compositions a Multisig call in the extrinsic named: each
-- {"threshold", "other_signatories": [hex, ...]}. The multisig account is a
-- Blake2 hash of the sorted signatories and the threshold, which SQL cannot
-- compute, so every candidate is kept and a reader keeps the one whose hash
-- is the event's multisig account.
CREATE FUNCTION state.multisig_detail(args jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, state
RETURN (
  WITH found AS (
    SELECT o FROM (SELECT state.call_fields(args) AS o) top
    WHERE jsonb_typeof(args) = 'array' AND o ? 'other_signatories'
    UNION ALL
    SELECT o FROM jsonb_path_query(args, 'strict $.** ? (exists (@.other_signatories))') o
  ), candidates AS (
    SELECT DISTINCT jsonb_build_object(
      'threshold', COALESCE(state.scale_int(o -> 'threshold'), 1),
      'other_signatories', (
        SELECT jsonb_agg(encode(state.scale_account(s), 'hex') ORDER BY i)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o -> 'other_signatories') = 'array'
          THEN o -> 'other_signatories' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(s, i))) AS c
    FROM found
  )
  SELECT jsonb_build_object('multisig', jsonb_agg(c ORDER BY c::text)) FROM candidates
  HAVING count(*) > 0
);

-- Which events are relations, and where each keeps its keys: an argument
-- name, or a position for an event whose fields are unnamed. The item is an
-- order id, call hash or EVM key (a hash) or a lease, crowdloan or position
-- id (a number).
CREATE TABLE state.relation_event_kinds (
  pallet text COLLATE "C" NOT NULL,
  name text COLLATE "C" NOT NULL,
  family text COLLATE "C" NOT NULL CHECK (family IN ('identity', 'proxy', 'multisig', 'key_swap', 'evm',
    'liquidity', 'limit_order', 'lease', 'crowdloan', 'gamma', 'hashed_account', 'safe_mode', 'contract')),
  account_arg text COLLATE "C",
  counterparty_arg text COLLATE "C",
  netuid_arg text COLLATE "C",
  item_arg text COLLATE "C",
  amount_arg text COLLATE "C",
  PRIMARY KEY (pallet, name)
);

-- Field names from opentensor/subtensor at spec 497 (pallets/subtensor
-- src/macros/events.rs, pallets/proxy, multisig, crowdloan, limit-orders) and,
-- for the removed user liquidity and the first coldkey swap, from the
-- releases that emitted them (v3.3.0-361, v3.4.0-411).
INSERT INTO state.relation_event_kinds
  (pallet, name, family, account_arg, counterparty_arg, netuid_arg, item_arg, amount_arg) VALUES
  ('SubtensorModule', 'ChainIdentitySet', 'identity', '0|who', NULL, NULL, NULL, NULL),
  ('Registry', 'IdentitySet', 'identity', 'who', NULL, NULL, NULL, NULL),
  ('Registry', 'IdentityDissolved', 'identity', 'who', NULL, NULL, NULL, NULL),
  ('HashedAccounts', 'Registered', 'hashed_account', 'account', 'sponsor', NULL, NULL, 'deposit'),
  ('HashedAccounts', 'RegisteredMlDsa', 'hashed_account', 'account', 'sponsor', NULL, NULL, 'deposit'),
  ('HashedAccounts', 'DerivedProtected', 'hashed_account', 'account', 'sponsor', NULL, NULL, 'deposit'),
  ('SafeMode', 'DepositPlaced', 'safe_mode', 'account', NULL, NULL, NULL, 'amount'),
  ('SafeMode', 'DepositReleased', 'safe_mode', 'account', NULL, NULL, NULL, 'amount'),
  ('SafeMode', 'DepositSlashed', 'safe_mode', 'account', NULL, NULL, NULL, 'amount'),
  ('SafeMode', 'CannotDeposit', 'safe_mode', NULL, NULL, NULL, NULL, NULL),
  ('SafeMode', 'CannotRelease', 'safe_mode', NULL, NULL, NULL, NULL, NULL),
  ('SafeMode', 'Entered', 'safe_mode', NULL, NULL, NULL, NULL, NULL),
  ('SafeMode', 'Extended', 'safe_mode', NULL, NULL, NULL, NULL, NULL),
  ('SafeMode', 'Exited', 'safe_mode', NULL, NULL, NULL, NULL, NULL),
  ('Contracts', 'Instantiated', 'contract', 'deployer', 'contract', NULL, NULL, NULL),
  ('Contracts', 'Terminated', 'contract', 'contract', 'beneficiary', NULL, NULL, NULL),
  ('Contracts', 'CodeStored', 'contract', 'uploader', NULL, NULL, 'code_hash', 'deposit_held'),
  ('Contracts', 'CodeRemoved', 'contract', 'remover', NULL, NULL, 'code_hash', 'deposit_released'),
  ('Contracts', 'ContractCodeUpdated', 'contract', 'contract', NULL, NULL, 'new_code_hash', NULL),
  ('Proxy', 'ProxyAdded', 'proxy', 'delegator', 'delegatee', NULL, NULL, NULL),
  ('Proxy', 'ProxyRemoved', 'proxy', 'delegator', 'delegatee', NULL, NULL, NULL),
  ('Proxy', 'PureCreated', 'proxy', 'who', 'pure', NULL, NULL, NULL),
  ('Proxy', 'PureKilled', 'proxy', 'spawner', 'pure', NULL, NULL, NULL),
  ('Proxy', 'Announced', 'proxy', 'real', 'proxy', NULL, 'call_hash', NULL),
  ('Proxy', 'RealPaysFeeSet', 'proxy', 'real', 'delegate', NULL, NULL, NULL),
  ('Proxy', 'DepositPoked', 'proxy', 'who', NULL, NULL, NULL, 'new_deposit'),
  ('Multisig', 'NewMultisig', 'multisig', 'multisig', 'approving', NULL, 'call_hash', NULL),
  ('Multisig', 'MultisigApproval', 'multisig', 'multisig', 'approving', NULL, 'call_hash', NULL),
  ('Multisig', 'MultisigExecuted', 'multisig', 'multisig', 'approving', NULL, 'call_hash', NULL),
  ('Multisig', 'MultisigCancelled', 'multisig', 'multisig', 'cancelling', NULL, 'call_hash', NULL),
  ('Multisig', 'DepositPoked', 'multisig', 'who', NULL, NULL, 'call_hash', 'new_deposit'),
  ('SubtensorModule', 'ColdkeySwapScheduled', 'key_swap', 'old_coldkey', 'new_coldkey', NULL, NULL, 'swap_cost'),
  ('SubtensorModule', 'ArbitrationPeriodExtended', 'key_swap', 'coldkey', NULL, NULL, NULL, NULL),
  ('SubtensorModule', 'ColdkeySwapAnnounced', 'key_swap', 'who', NULL, NULL, 'new_coldkey_hash', NULL),
  ('SubtensorModule', 'ColdkeySwapReset', 'key_swap', 'who', NULL, NULL, NULL, NULL),
  ('SubtensorModule', 'ColdkeySwapCleared', 'key_swap', 'who', NULL, NULL, NULL, NULL),
  ('SubtensorModule', 'ColdkeySwapDisputed', 'key_swap', 'coldkey', NULL, NULL, NULL, NULL),
  ('SubtensorModule', 'ColdkeySwapped', 'key_swap', 'old_coldkey', 'new_coldkey', NULL, NULL, NULL),
  ('SubtensorModule', 'AllBalanceUnstakedAndTransferredToNewColdkey', 'key_swap', 'current_coldkey',
    'new_coldkey', NULL, NULL, 'total_balance'),
  ('SubtensorModule', 'HotkeySwapped', 'key_swap', 'old_hotkey', 'new_hotkey', NULL, NULL, NULL),
  ('SubtensorModule', 'HotkeySwappedOnSubnet', 'key_swap', 'old_hotkey', 'new_hotkey', 'netuid', NULL, NULL),
  ('SubtensorModule', 'EvmKeyAssociated', 'evm', 'hotkey', NULL, 'netuid', 'evm_key', NULL),
  ('Swap', 'LiquidityAdded', 'liquidity', 'coldkey', 'hotkey', 'netuid', 'position_id', 'liquidity'),
  ('Swap', 'LiquidityRemoved', 'liquidity', 'coldkey', 'hotkey', 'netuid', 'position_id', 'liquidity'),
  ('Swap', 'LiquidityModified', 'liquidity', 'coldkey', 'hotkey', 'netuid', 'position_id', 'liquidity'),
  ('Swap', 'UserLiquidityToggled', 'liquidity', NULL, NULL, 'netuid', NULL, NULL),
  ('LimitOrders', 'OrderExecuted', 'limit_order', 'signer', NULL, 'netuid', 'order_id', 'amount_in'),
  ('LimitOrders', 'OrderSkipped', 'limit_order', NULL, NULL, NULL, 'order_id', NULL),
  ('LimitOrders', 'OrderCancelled', 'limit_order', 'signer', NULL, NULL, 'order_id', NULL),
  ('LimitOrders', 'OrderApproved', 'limit_order', 'signer', NULL, NULL, 'order_id', NULL),
  ('LimitOrders', 'GroupExecutionSummary', 'limit_order', NULL, NULL, 'netuid', NULL, 'net_amount'),
  ('LimitOrders', 'LinkedOutputRecorded', 'limit_order', 'signer', NULL, NULL, 'order_id', 'total'),
  ('LimitOrders', 'LinkedOutputConsumed', 'limit_order', NULL, NULL, NULL, 'provider', 'amount'),
  ('LimitOrders', 'LinkedOutputPruned', 'limit_order', NULL, NULL, NULL, 'order_id', 'total'),
  ('LimitOrders', 'LimitOrdersPalletStatusChanged', 'limit_order', NULL, NULL, NULL, NULL, NULL),
  ('SubtensorModule', 'SubnetLeaseCreated', 'lease', 'beneficiary', NULL, 'netuid', 'lease_id', NULL),
  ('SubtensorModule', 'SubnetLeaseTerminated', 'lease', 'beneficiary', NULL, 'netuid', NULL, 'alpha'),
  ('SubtensorModule', 'SubnetLeaseDividendsDistributed', 'lease', 'contributor', NULL, NULL, 'lease_id', 'alpha'),
  ('SubtensorModule', 'SubnetLeaseDividendSkipped', 'lease', 'contributor', NULL, NULL, 'lease_id', 'alpha'),
  ('Crowdloan', 'Created', 'crowdloan', 'creator', NULL, NULL, 'crowdloan_id', 'cap'),
  ('Crowdloan', 'Contributed', 'crowdloan', 'contributor', NULL, NULL, 'crowdloan_id', 'amount'),
  ('Crowdloan', 'Withdrew', 'crowdloan', 'contributor', NULL, NULL, 'crowdloan_id', 'amount'),
  ('Crowdloan', 'PartiallyRefunded', 'crowdloan', NULL, NULL, NULL, 'crowdloan_id', NULL),
  ('Crowdloan', 'AllRefunded', 'crowdloan', NULL, NULL, NULL, 'crowdloan_id', NULL),
  ('Crowdloan', 'Finalized', 'crowdloan', NULL, NULL, NULL, 'crowdloan_id', NULL),
  ('Crowdloan', 'Dissolved', 'crowdloan', NULL, NULL, NULL, 'crowdloan_id', NULL),
  ('Crowdloan', 'MinContributionUpdated', 'crowdloan', NULL, NULL, NULL, 'crowdloan_id', 'new_min_contribution'),
  ('Crowdloan', 'MaxContributionUpdated', 'crowdloan', NULL, NULL, NULL, 'crowdloan_id', 'new_max_contribution'),
  ('Crowdloan', 'EndUpdated', 'crowdloan', NULL, NULL, NULL, 'crowdloan_id', NULL),
  ('Crowdloan', 'CapUpdated', 'crowdloan', NULL, NULL, NULL, 'crowdloan_id', 'new_cap'),
  ('SubtensorModule', 'GammaMinted', 'gamma', 'coldkey', 'hotkey', 'netuid', NULL, 'gamma'),
  ('SubtensorModule', 'GammaMoved', 'gamma', 'coldkey', 'destination_hotkey', 'netuid', NULL, 'amount'),
  ('SubtensorModule', 'GammaDepositClosed', 'gamma', 'coldkey', 'hotkey', 'netuid', NULL, NULL),
  ('SubtensorModule', 'GammaDepositSpenderSet', 'gamma', 'coldkey', 'hotkey', 'netuid', NULL, NULL),
  ('SubtensorModule', 'GammaDepositDailySpendCapSet', 'gamma', 'coldkey', 'hotkey', 'netuid', NULL,
    'daily_spend_cap'),
  ('SubtensorModule', 'GammaSpent', 'gamma', 'hotkey', 'service', 'netuid', NULL, 'amount'),
  ('SubtensorModule', 'GammaSpendSkipped', 'gamma', 'hotkey', 'spender', 'netuid', NULL, 'amount'),
  ('SubtensorModule', 'GammaEmissionMinted', 'gamma', 'coldkey', 'hotkey', 'target', NULL, 'gamma');

CREATE TABLE state.relation_events (
  network_id text NOT NULL,
  block_number bigint NOT NULL CHECK (block_number >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  extrinsic_index integer CHECK (extrinsic_index >= 0),
  kind smallint NOT NULL,
  family text COLLATE "C" NOT NULL,
  account bytea CHECK (octet_length(account) = 32),
  counterparty bytea CHECK (octet_length(counterparty) = 32),
  netuid integer CHECK (netuid BETWEEN 0 AND 65535),
  item_hash bytea CHECK (octet_length(item_hash) IN (20, 32)),
  item_id numeric(39, 0),
  amount numeric(39, 0),
  args jsonb,
  -- What the event's extrinsic adds: {"identity": {...}} for a
  -- ChainIdentitySet, {"multisig": [composition, ...]} for a multisig event.
  detail jsonb,
  PRIMARY KEY (network_id, block_number, event_index)
);
CREATE INDEX relation_events_account
  ON state.relation_events (account, block_number DESC, event_index DESC) WHERE account IS NOT NULL;
CREATE INDEX relation_events_counterparty
  ON state.relation_events (counterparty, block_number DESC, event_index DESC) WHERE counterparty IS NOT NULL;
CREATE INDEX relation_events_family
  ON state.relation_events (family, block_number DESC, event_index DESC);
CREATE INDEX relation_events_netuid
  ON state.relation_events (family, netuid, block_number DESC, event_index DESC) WHERE netuid IS NOT NULL;
CREATE INDEX relation_events_item_hash
  ON state.relation_events (item_hash, block_number DESC, event_index DESC) WHERE item_hash IS NOT NULL;
CREATE INDEX relation_events_item_id
  ON state.relation_events (family, item_id, block_number DESC, event_index DESC) WHERE item_id IS NOT NULL;
-- A multisig's members: the compositions its events' extrinsics named, so a
-- signatory that never approved anything still finds its multisigs.
CREATE INDEX relation_events_signatories
  ON state.relation_events USING gin ((detail -> 'multisig') jsonb_path_ops) WHERE family = 'multisig';

-- signer is the chain.accounts id of the key that signed: the sudo key, or a
-- subnet owner setting its own subnet's parameters. via names the Sudo call
-- that dispatched pallet.call, NULL for a call made directly; success is the
-- dispatched call's own result (Sudo.Sudid) for one made through Sudo.
CREATE TABLE state.admin_actions (
  network_id text NOT NULL,
  block_number bigint NOT NULL CHECK (block_number >= 0),
  extrinsic_index integer NOT NULL CHECK (extrinsic_index >= 0),
  signer bigint,
  via text COLLATE "C",
  pallet text COLLATE "C" NOT NULL,
  call text COLLATE "C" NOT NULL,
  netuid integer CHECK (netuid BETWEEN 0 AND 65535),
  success boolean,
  args jsonb,
  PRIMARY KEY (network_id, block_number, extrinsic_index)
);
CREATE INDEX admin_actions_netuid
  ON state.admin_actions (network_id, netuid, block_number DESC, extrinsic_index DESC) WHERE netuid IS NOT NULL;
CREATE INDEX admin_actions_call
  ON state.admin_actions (network_id, pallet, call, block_number DESC, extrinsic_index DESC);
CREATE INDEX admin_actions_signer
  ON state.admin_actions (signer, block_number DESC, extrinsic_index DESC) WHERE signer IS NOT NULL;

-- One event's relation row, or none.
CREATE FUNCTION state.relation_row(p_network text, p_block bigint, p_index integer, p_extrinsic integer,
  p_kind smallint, p_args jsonb, m state.relation_event_kinds)
RETURNS SETOF state.relation_events
LANGUAGE sql STABLE
SET search_path = pg_catalog, state, chain
AS $$
  SELECT p_network, p_block, p_index, p_extrinsic, p_kind, m.family,
    state.scale_account(state.scale_arg(p_args, m.account_arg)),
    state.scale_account(state.scale_arg(p_args, m.counterparty_arg)),
    state.scale_netuid(state.scale_arg(p_args, m.netuid_arg)),
    state.scale_hash(state.scale_arg(p_args, m.item_arg)),
    state.scale_int(state.scale_arg(p_args, m.item_arg)),
    state.scale_int(state.scale_arg(p_args, m.amount_arg)),
    p_args,
    CASE WHEN m.family IN ('identity', 'multisig') AND p_extrinsic IS NOT NULL THEN (
      SELECT CASE m.family WHEN 'identity' THEN state.identity_detail(x.args) ELSE state.multisig_detail(x.args) END
      FROM chain.extrinsics x
      WHERE x.network_id = p_network AND x.block_number = p_block AND x.extrinsic_index = p_extrinsic)
    END
$$;

-- The admin actions among a range's extrinsics.
CREATE FUNCTION state.admin_actions_in(p_network text, p_low bigint, p_high bigint)
RETURNS SETOF state.admin_actions
LANGUAGE sql STABLE
SET search_path = pg_catalog, state, chain
AS $$
  WITH x AS (
    SELECT x.network_id, x.block_number, x.extrinsic_index, x.signer, x.success, c.pallet, c.name,
      state.call_fields(x.args) AS fields
    FROM chain.extrinsics x
    JOIN chain.calls c ON c.call = x.call
    WHERE x.network_id = p_network AND x.block_number BETWEEN p_low AND p_high
      AND x.call = ANY (ARRAY(SELECT call FROM chain.calls WHERE pallet IN ('AdminUtils', 'Sudo')))
  ), d AS (
    -- A Sudo call's `call` argument is the RuntimeCall it dispatched:
    -- {"name": pallet, "values": [{"name": call, "values": arguments}]}.
    SELECT x.*, CASE WHEN x.pallet = 'Sudo' AND jsonb_typeof(x.fields -> 'call') = 'object'
        AND jsonb_typeof(x.fields -> 'call' -> 'values' -> 0) = 'object'
        AND x.fields -> 'call' ->> 'name' IS NOT NULL
        AND x.fields -> 'call' -> 'values' -> 0 ->> 'name' IS NOT NULL
      THEN x.fields -> 'call' END AS dispatched
    FROM x
  )
  SELECT d.network_id, d.block_number, d.extrinsic_index, d.signer,
    CASE WHEN d.dispatched IS NOT NULL THEN d.pallet || '.' || d.name END,
    COALESCE(d.dispatched ->> 'name', d.pallet),
    COALESCE(d.dispatched -> 'values' -> 0 ->> 'name', d.name),
    state.scale_netuid(CASE WHEN d.dispatched IS NOT NULL
      THEN d.dispatched -> 'values' -> 0 -> 'values' -> 'netuid' ELSE d.fields -> 'netuid' END),
    CASE WHEN d.dispatched IS NULL OR d.success IS NOT TRUE THEN d.success ELSE COALESCE((
      SELECT e.args -> 'sudo_result' ->> 'name' = 'Ok'
      FROM chain.events e
      JOIN chain.event_kinds k ON k.kind = e.kind AND k.pallet = 'Sudo' AND k.name IN ('Sudid', 'SudoAsDone')
      WHERE e.network_id = d.network_id AND e.block_number = d.block_number
        AND e.extrinsic_index = d.extrinsic_index
      ORDER BY e.event_index LIMIT 1), d.success) END,
    CASE WHEN d.dispatched IS NOT NULL THEN d.dispatched -> 'values' -> 0 -> 'values' ELSE d.fields END
  FROM d
$$;

-- Everything a block range holds, derived again; what is already derived
-- stays as it is.
CREATE FUNCTION state.derive_relations(p_network text, p_low bigint, p_high bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, state, chain
AS $$
BEGIN
  INSERT INTO state.relation_events
  SELECT r.* FROM chain.events e
  JOIN chain.event_kinds k ON k.kind = e.kind
  JOIN state.relation_event_kinds m ON m.pallet = k.pallet AND m.name = k.name
  CROSS JOIN LATERAL state.relation_row(e.network_id, e.block_number, e.event_index, e.extrinsic_index,
    e.kind, e.args, m) r
  WHERE e.network_id = p_network AND e.block_number BETWEEN p_low AND p_high
    AND e.kind = ANY (ARRAY(SELECT k2.kind FROM chain.event_kinds k2
      JOIN state.relation_event_kinds m2 ON m2.pallet = k2.pallet AND m2.name = k2.name))
  ORDER BY 1, 2, 3
  ON CONFLICT DO NOTHING;
  INSERT INTO state.admin_actions
  SELECT * FROM state.admin_actions_in(p_network, p_low, p_high)
  ORDER BY 1, 2, 3
  ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION state.derive_relations(text, bigint, bigint) FROM PUBLIC;

-- The rows held before this file, per network: the fill has derived
-- (pending_through, last_block] and is done once pending_through is below
-- first_block.
CREATE TABLE state.relation_fill (
  network_id text PRIMARY KEY,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN first_block - 1 AND last_block)
);

-- A range an insert's derivation failed on, retried by later inserts at a
-- growing interval until it derives; an empty table is the claim that every
-- relation the chain core holds is derived.
CREATE TABLE state.relation_misses (
  network_id text NOT NULL,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  error text NOT NULL,
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  retry_at timestamptz NOT NULL,
  PRIMARY KEY (network_id, first_block, last_block)
);

-- One slice of the fill (the next 250 blocks below pending_through), then one
-- due miss, each in its own subtransaction. A record another transaction
-- holds is skipped, never waited for, and a failure is a warning: this is the
-- writer's background work, and the insert it rides on must land whatever
-- becomes of it.
CREATE FUNCTION state.fill_relations() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, state, chain
AS $$
DECLARE
  f state.relation_fill;
  m state.relation_misses;
  low bigint;
BEGIN
  BEGIN
    SELECT * INTO f FROM state.relation_fill
    WHERE pending_through >= first_block
    ORDER BY network_id LIMIT 1
    FOR UPDATE SKIP LOCKED;
    IF FOUND THEN
      low := greatest(f.first_block, f.pending_through - 249);
      BEGIN
        PERFORM state.derive_relations(f.network_id, low, f.pending_through);
      EXCEPTION WHEN OTHERS THEN
        -- A slice that fails is a miss to retry, never a fill that stops.
        INSERT INTO state.relation_misses (network_id, first_block, last_block, error, retry_at)
        VALUES (f.network_id, low, f.pending_through, SQLERRM, clock_timestamp() + interval '1 minute')
        ON CONFLICT (network_id, first_block, last_block) DO UPDATE SET error = excluded.error;
      END;
      UPDATE state.relation_fill SET pending_through = low - 1 WHERE network_id = f.network_id;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'state.fill_relations: % (%)', SQLERRM, SQLSTATE;
  END;
  BEGIN
    SELECT * INTO m FROM state.relation_misses
    WHERE retry_at <= clock_timestamp()
    ORDER BY retry_at LIMIT 1
    FOR UPDATE SKIP LOCKED;
    IF FOUND THEN
      BEGIN
        PERFORM state.derive_relations(m.network_id, m.first_block, m.last_block);
        DELETE FROM state.relation_misses
        WHERE (network_id, first_block, last_block) = (m.network_id, m.first_block, m.last_block);
      EXCEPTION WHEN OTHERS THEN
        UPDATE state.relation_misses SET error = SQLERRM, attempts = m.attempts + 1,
          retry_at = clock_timestamp() + least(interval '1 minute' * power(2, least(m.attempts, 10)), interval '1 day')
        WHERE (network_id, first_block, last_block) = (m.network_id, m.first_block, m.last_block);
      END;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'state.fill_relations miss: % (%)', SQLERRM, SQLSTATE;
  END;
END $$;
REVOKE ALL ON FUNCTION state.fill_relations() FROM PUBLIC;

CREATE FUNCTION state.derive_relation_events() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, state, chain
AS $$
DECLARE
  r record;
BEGIN
  BEGIN
    INSERT INTO state.relation_events
    SELECT d.* FROM inserted i
    JOIN chain.event_kinds k ON k.kind = i.kind
    JOIN state.relation_event_kinds m ON m.pallet = k.pallet AND m.name = k.name
    CROSS JOIN LATERAL state.relation_row(i.network_id, i.block_number, i.event_index, i.extrinsic_index,
      i.kind, i.args, m) d
    ORDER BY 1, 2, 3
    ON CONFLICT DO NOTHING;
    -- The batch's extrinsics were inserted before its events: every admin
    -- action among them is in the blocks this statement's events name.
    FOR r IN SELECT network_id, min(block_number) AS low, max(block_number) AS high
      FROM inserted GROUP BY network_id ORDER BY network_id
    LOOP
      INSERT INTO state.admin_actions
      SELECT * FROM state.admin_actions_in(r.network_id, r.low, r.high)
      ORDER BY 1, 2, 3
      ON CONFLICT DO NOTHING;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'state.derive_relation_events: % (%)', SQLERRM, SQLSTATE;
    INSERT INTO state.relation_misses (network_id, first_block, last_block, error, retry_at)
    SELECT network_id, min(block_number), max(block_number), SQLERRM, clock_timestamp() + interval '1 minute'
    FROM inserted GROUP BY network_id
    ON CONFLICT (network_id, first_block, last_block) DO UPDATE SET error = excluded.error;
  END;
  PERFORM state.fill_relations();
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION state.derive_relation_events() FROM PUBLIC;

-- Created before the fill's record is read, so a writer that held the table
-- when this file began has committed by then: its rows are in the range the
-- record names, and every later insert meets the trigger.
CREATE TRIGGER derive_relation_events AFTER INSERT ON chain.events
REFERENCING NEW TABLE AS inserted
FOR EACH STATEMENT EXECUTE FUNCTION state.derive_relation_events();

INSERT INTO state.relation_fill (network_id, first_block, last_block, pending_through)
SELECT n.network_id, held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN LATERAL (SELECT
  (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL;

-- What the routes read: each relation with its event's pallet and name and
-- its block's time, each admin action with its signer's SS58 address. Views
-- run as their owner, so a reader needs no grant on the chain schema.
CREATE VIEW state.relation_event_rows AS
SELECT r.network_id, r.block_number, r.event_index, r.extrinsic_index, k.pallet, k.name AS method,
  r.family, r.account, r.counterparty, r.netuid, r.item_hash, r.item_id, r.amount, r.args, r.detail,
  COALESCE(b.produced_at, b.observed_at) AS produced_at
FROM state.relation_events r
JOIN chain.event_kinds k ON k.kind = r.kind
LEFT JOIN chain.blocks b ON b.network_id = r.network_id AND b.block_number = r.block_number;

CREATE VIEW state.admin_action_rows AS
SELECT a.network_id, a.block_number, a.extrinsic_index, s.ss58 AS signer, a.via, a.pallet, a.call, a.netuid,
  a.success, a.args, COALESCE(b.produced_at, b.observed_at) AS produced_at
FROM state.admin_actions a
LEFT JOIN chain.accounts s ON s.account = a.signer
LEFT JOIN chain.blocks b ON b.network_id = a.network_id AND b.block_number = a.block_number;

-- The block range a network's relations are derived over whole: the chain
-- core's event coverage, once the fill has passed the rows held before this
-- file and no derivation is waiting on a retry.
CREATE VIEW state.relation_coverage AS
SELECT c.network_id, c.complete_from, c.complete_through,
  NOT EXISTS (SELECT FROM state.relation_fill f
    WHERE f.network_id = c.network_id AND f.pending_through >= f.first_block)
  AND NOT EXISTS (SELECT FROM state.relation_misses m WHERE m.network_id = c.network_id) AS derived
FROM chain.coverage c
WHERE c.family = 'events';

-- Validity ranges from complete storage reads, as the rest of the state
-- schema (0060): a row holds what a read observed from valid_from on, and
-- closes (valid_to, exclusive) at the first read that observed something
-- else, or nothing, for its key. The blocks are the reads' own finalized
-- blocks; the relation events carry the exact block of each change.

-- SubtensorModule.IdentitiesV2: a coldkey's identity, its seven fields as
-- the chain's bytes read as UTF-8.
CREATE TABLE state.identities (
  coldkey bytea NOT NULL CHECK (octet_length(coldkey) = 32),
  valid_from bigint NOT NULL CHECK (valid_from >= 0),
  valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
  name text NOT NULL CHECK (length(name) <= 1024),
  url text NOT NULL CHECK (length(url) <= 1024),
  github_repo text NOT NULL CHECK (length(github_repo) <= 1024),
  image text NOT NULL CHECK (length(image) <= 1024),
  discord text NOT NULL CHECK (length(discord) <= 1024),
  description text NOT NULL CHECK (length(description) <= 1024),
  additional text NOT NULL CHECK (length(additional) <= 1024),
  PRIMARY KEY (coldkey, valid_from)
);
CREATE UNIQUE INDEX identities_current ON state.identities (coldkey) WHERE valid_to IS NULL;

-- Proxy.Proxies: one row per proxy definition; deposit is the delegator's
-- whole reserve, which the chain stores once for all its definitions.
CREATE TABLE state.proxies (
  delegator bytea NOT NULL CHECK (octet_length(delegator) = 32),
  delegate bytea NOT NULL CHECK (octet_length(delegate) = 32),
  proxy_type text COLLATE "C" NOT NULL CHECK (length(proxy_type) BETWEEN 1 AND 64),
  delay bigint NOT NULL CHECK (delay BETWEEN 0 AND 4294967295),
  valid_from bigint NOT NULL CHECK (valid_from >= 0),
  valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
  deposit numeric(20, 0) CHECK (deposit BETWEEN 0 AND 18446744073709551615),
  PRIMARY KEY (delegator, delegate, proxy_type, delay, valid_from)
);
CREATE UNIQUE INDEX proxies_current ON state.proxies (delegator, delegate, proxy_type, delay) WHERE valid_to IS NULL;
CREATE INDEX proxies_delegate ON state.proxies (delegate) WHERE valid_to IS NULL;

-- The announce-then-execute coldkey swap: ColdkeySwapAnnouncements (the
-- block the swap may run and the hash of its destination),
-- ColdkeySwapReservedDestination, ColdkeySwapDisputes (a dispute's block, 0
-- when root cleared it but kept the record; NULL when there is none) and
-- ColdkeySwapV2PolicySnapshots.
CREATE TABLE state.coldkey_swap_announcements (
  coldkey bytea NOT NULL CHECK (octet_length(coldkey) = 32),
  valid_from bigint NOT NULL CHECK (valid_from >= 0),
  valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
  new_coldkey bytea CHECK (octet_length(new_coldkey) = 32),
  announcement_hash bytea CHECK (octet_length(announcement_hash) = 32),
  execute_at bigint CHECK (execute_at >= 0),
  disputed_at bigint CHECK (disputed_at >= 0),
  policy_snapshot boolean,
  PRIMARY KEY (coldkey, valid_from)
);
CREATE UNIQUE INDEX coldkey_swap_announcements_current
  ON state.coldkey_swap_announcements (coldkey) WHERE valid_to IS NULL;

-- ColdkeySwapAnnouncementDelay and ColdkeySwapReannouncementDelay.
CREATE TABLE state.coldkey_swap_policy (
  valid_from bigint PRIMARY KEY CHECK (valid_from >= 0),
  valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
  announcement_delay bigint CHECK (announcement_delay >= 0),
  reannouncement_delay bigint CHECK (reannouncement_delay >= 0)
);
CREATE UNIQUE INDEX coldkey_swap_policy_current ON state.coldkey_swap_policy ((true)) WHERE valid_to IS NULL;

-- ColdkeySuccessor and ColdkeyRoot: a swapped coldkey's successor and the
-- first key of its lineage.
CREATE TABLE state.coldkey_successors (
  coldkey bytea NOT NULL CHECK (octet_length(coldkey) = 32),
  valid_from bigint NOT NULL CHECK (valid_from >= 0),
  valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
  successor bytea CHECK (octet_length(successor) = 32),
  root bytea CHECK (octet_length(root) = 32),
  CHECK (successor IS NOT NULL OR root IS NOT NULL),
  PRIMARY KEY (coldkey, valid_from)
);
CREATE UNIQUE INDEX coldkey_successors_current ON state.coldkey_successors (coldkey) WHERE valid_to IS NULL;

-- HotkeySuccessor and HotkeyRoot, per subnet.
CREATE TABLE state.hotkey_successors (
  netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
  hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
  valid_from bigint NOT NULL CHECK (valid_from >= 0),
  valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
  successor bytea CHECK (octet_length(successor) = 32),
  root bytea CHECK (octet_length(root) = 32),
  CHECK (successor IS NOT NULL OR root IS NOT NULL),
  PRIMARY KEY (netuid, hotkey, valid_from)
);
CREATE UNIQUE INDEX hotkey_successors_current ON state.hotkey_successors (netuid, hotkey) WHERE valid_to IS NULL;

-- SubtensorModule.AssociatedEvmAddress: the EVM key a (subnet, UID) holds and
-- the block it was associated at, with the hotkey Keys gave that UID in the
-- same read.
CREATE TABLE state.evm_associations (
  netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
  uid integer NOT NULL CHECK (uid BETWEEN 0 AND 65535),
  valid_from bigint NOT NULL CHECK (valid_from >= 0),
  valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
  evm_key bytea NOT NULL CHECK (octet_length(evm_key) = 20),
  associated_block bigint NOT NULL CHECK (associated_block >= 0),
  hotkey bytea CHECK (octet_length(hotkey) = 32),
  PRIMARY KEY (netuid, uid, valid_from)
);
CREATE UNIQUE INDEX evm_associations_current ON state.evm_associations (netuid, uid) WHERE valid_to IS NULL;
CREATE INDEX evm_associations_key ON state.evm_associations (evm_key, valid_from DESC);

-- An EVM key's associations with the time of the read each was first
-- observed at, for the EVM address route's history.
CREATE VIEW state.evm_association_rows AS
SELECT e.netuid, e.uid, e.valid_from, e.valid_to, e.evm_key, e.associated_block, e.hotkey,
  COALESCE(b.produced_at, b.observed_at) AS valid_from_at
FROM state.evm_associations e
LEFT JOIN chain.blocks b ON b.network_id = 'finney' AND b.block_number = e.valid_from;

-- Every entry of the account- and relation-side storage the producer reads
-- whole, item by item, as validity ranges: the parity record of what the
-- chain holds for Proxy (Announcements, RealPaysFee), Multisig (Multisigs,
-- the open operations), Scheduler (Agenda, Lookup), Preimage, Registry
-- (IdentityOf), Crowdloan (Crowdloans, Contributions), the subnet leases,
-- LimitOrders, HashedAccounts and the Commitments channels, among others the
-- producer declares. A typed table above holds what routes filter on; this
-- holds every item whole, so nothing the chain stores is out of reach.
--
-- An entry is its storage key past the 32-byte pallet and item prefix (the
-- hashed key parts; empty for a plain value). key is the decoded key parts in
-- order and value the decoded value, both rendered by their types: an
-- account as its SS58 address, a hash or byte string as 0x hex, an enum as
-- {"name", "values"}, an integer past 2^53 as decimal text. digest is SHA-256
-- of the value's SCALE bytes, so a read tells a change by the chain's bytes.
CREATE TABLE state.storage_entries (
  pallet text COLLATE "C" NOT NULL CHECK (pallet ~ '^[A-Za-z][A-Za-z0-9]{0,63}$'),
  item text COLLATE "C" NOT NULL CHECK (item ~ '^[A-Za-z][A-Za-z0-9]{0,95}$'),
  key_suffix bytea NOT NULL CHECK (octet_length(key_suffix) <= 512),
  valid_from bigint NOT NULL CHECK (valid_from >= 0),
  valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
  key jsonb NOT NULL CHECK (jsonb_typeof(key) = 'array'),
  value jsonb NOT NULL,
  digest bytea NOT NULL CHECK (octet_length(digest) = 32),
  PRIMARY KEY (pallet, item, key_suffix, valid_from)
);
CREATE UNIQUE INDEX storage_entries_current
  ON state.storage_entries (pallet, item, key_suffix) WHERE valid_to IS NULL;
-- An account's entries, whichever key part or value field names it.
CREATE INDEX storage_entries_key ON state.storage_entries USING gin (key jsonb_path_ops);
CREATE INDEX storage_entries_value ON state.storage_entries USING gin (value jsonb_path_ops);

-- The newest block each item was read whole at, and how many entries it held.
CREATE TABLE state.storage_observations (
  pallet text COLLATE "C" NOT NULL,
  item text COLLATE "C" NOT NULL,
  block_number bigint NOT NULL CHECK (block_number >= 0),
  observed_at timestamptz NOT NULL,
  entries integer NOT NULL CHECK (entries >= 0),
  PRIMARY KEY (pallet, item)
);

-- The observation families this file's validity ranges are watermarked under,
-- added to whatever the check admits when it runs, so the order migrations
-- land in cannot drop another's (as 0077 and 0078 do). The check may read
-- back as a list of literals or as one array literal, so both are read.
DO $$
DECLARE
    definition text;
    families text;
BEGIN
    SELECT pg_get_constraintdef(c.oid) INTO definition
    FROM pg_constraint c
    WHERE c.conname = 'observations_family_check'
      AND c.conrelid = 'state.observations'::regclass;
    SELECT string_agg(quote_literal(f), ', ' ORDER BY f) INTO families
    FROM (
        SELECT m[1] AS f FROM regexp_matches(definition, '''([a-z_]+)''', 'g') AS m
        UNION
        SELECT unnest(string_to_array(m[1], ','))
        FROM regexp_matches(definition, '''\{([a-z_,]+)\}''', 'g') AS m
        UNION
        SELECT unnest(ARRAY['identities', 'proxies', 'coldkey_swaps', 'evm_associations'])
    ) AS admitted;
    ALTER TABLE state.observations DROP CONSTRAINT observations_family_check;
    EXECUTE format(
        'ALTER TABLE state.observations ADD CONSTRAINT observations_family_check '
        'CHECK (family IN (%s))',
        families
    );
END $$;
