-- Account events a later decoder would have indexed, derived from the raw
-- events the chain core already holds, and the index the EVM receipt repair
-- walks. Nothing here reads a chain node.
--
-- chain.events holds every event of every block from genesis. The account
-- index beside it (chain.account_events) holds what the producer's decoder
-- knew when each block was written, and most of the chain was written by the
-- 2026-12-01 backfill, whose decoder knew less than today's:
--
-- - StakeAdded and StakeRemoved name one account and an amount in every
--   runtime below block 4,920,351. The decoder asked for three fields or
--   more and passed all of them by, so no account's stake history begins
--   before February 2025. The account is the hotkey: each runtime of that
--   era emits Event::StakeAdded(hotkey, amount) and
--   Event::StakeRemoved(hotkey, amount) and nothing else (opentensor/
--   subtensor pallets/subtensor/src/staking.rs at v0.0.1 and v1.0.0,
--   staking/add_stake.rs and remove_stake.rs at v1.1.11 and v1.2.5). The
--   coldkey is the origin of the add_stake or remove_stake call that emitted
--   it, read from the extrinsic: its signer, or through a wrapper the account
--   the wrapper dispatched as (a proxy's `real`, a multisig's own account
--   from its MultisigExecuted event). It is NULL where the extrinsic leaves
--   more than one answer, or dispatched the call in a way this does not read.
-- - The lock, identity, arbitration and limit-order kinds were decoded from
--   2026-12-04. The backfill had passed about block 4,840,000 by then, and
--   the re-posts since covered only blocks 9,427,464 (locks) or 9,484,619
--   (every kind) and above.
-- - TimelockedWeightsCommitted, TimelockedWeightsRevealed,
--   CRV3WeightsCommitted and CRV3WeightsRevealed name a NetUidStorageIndex,
--   netuid + mechanism * 4096, as WeightsSet does (0113). The decoder read an
--   index past 1024 as no subnet, so each row of a second mechanism was kept
--   with a NULL netuid. The row takes its subnet; no column keeps the
--   mechanism, which is index / 4096 in the args of the raw event at the same
--   block and event index.
-- - 43 more SubtensorModule kinds name an account and were in no decoder: the
--   burns, the swaps of a key, a subnet's changes of owner, the reveals and
--   commits of weights, gamma. The producer reads them from the release this
--   is to run after, so their rows are missing from genesis to its first block.
--
-- Here:
--   account_event_refill_kinds  the kinds the refill derives, the blocks it
--                               derives them for, and the event argument each
--                               column is read from (state.scale_arg's form).
--   account_event_refill_unproved  the early stakes it leaves with no
--                               coldkey, counted by the call that made them.
--   early_stake_examples        early stakes whose coldkey is known, against
--                               what this reads for them: the job adds nothing
--                               while one differs.
--   account_event_refill        its cursor. The range is set by its first run,
--                               which is the operator's to schedule once the
--                               producer reads a mechanism's subnet and every
--                               kind below itself: from the newest block held
--                               then, to genesis. What it writes later is above
--                               it. Taking the job off the schedule stops the
--                               refill after a slice; put back, it goes on. If
--                               an older producer ever writes above last_block,
--                               what it missed there is refilled by setting
--                               last_block and pending_through to the newest
--                               such block, in one UPDATE: a row already held
--                               is passed over. Where the refill had reached
--                               genesis, that UPDATE also sets first_block to
--                               the old last_block + 1, or it walks the whole
--                               chain again; where it had not, first_block
--                               stays, or the older blocks are never read.
--   fill_account_event_refill   one slice of 250 blocks: it adds the rows the
--                               index lacks and never changes one it has, but
--                               for the netuid of a second mechanism's row.
--   run_account_event_refill    the job: slices, each its own transaction,
--                               for a bounded time; then the chunks its
--                               passed rows left partly compressed.
--
-- A row is added by INSERT, so the statement triggers of 0068, 0093, 0105,
-- 0109 and 0110 fold it into every rollup as they do a live one. A second
-- mechanism's row is deleted and inserted again with its subnet for the same
-- reason, and taken out of 0093's no-subnet total by hand, since nothing
-- folds a delete.
SET LOCAL lock_timeout = '10s';

-- The held EVM transactions whose receipt is unread, newest first: what
-- GET /internal/chain-detail-sync/evm-receipts pages through. It empties as
-- the producer fills them.
CREATE INDEX evm_transactions_unread ON chain.evm_transactions (network_id, block_number DESC)
  WHERE gas_used IS NULL;

-- An account's SS58 address (prefix 42), for an account no row has named
-- before. The checksum is the first two bytes of blake2b-512 over "SS58PRE",
-- the prefix and the key: one 40-byte block, of whose digest only the first
-- word is needed. bigint holds a 64-bit word as its two's complement, so each
-- sum is made in 32-bit halves and each right shift is masked.
CREATE FUNCTION chain.ss58_address(public_key bytea) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog
AS $$
DECLARE
  low32 CONSTANT bigint := 4294967295;
  iv CONSTANT bigint[] := ARRAY[
    x'6a09e667f3bcc908'::bigint, x'bb67ae8584caa73b'::bigint, x'3c6ef372fe94f82b'::bigint, x'a54ff53a5f1d36f1'::bigint,
    x'510e527fade682d1'::bigint, x'9b05688c2b3e6c1f'::bigint, x'1f83d9abfb41bd6b'::bigint, x'5be0cd19137e2179'::bigint];
  sigma CONSTANT integer[] := ARRAY[
    [0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15], [14,10,4,8,9,15,13,6,1,12,0,2,11,7,5,3],
    [11,8,12,0,5,2,15,13,10,14,3,6,7,1,9,4], [7,9,3,1,13,12,11,14,2,6,5,10,4,0,15,8],
    [9,0,5,7,2,4,10,15,14,1,11,12,6,8,3,13], [2,12,6,10,0,11,8,3,4,13,7,5,15,14,1,9],
    [12,5,1,15,14,13,4,10,0,7,6,3,9,2,8,11], [13,11,7,14,12,1,3,9,5,0,15,4,8,6,2,10],
    [6,15,14,9,11,3,0,8,12,2,13,7,1,4,10,5], [10,2,8,4,7,6,1,5,15,11,9,14,3,12,13,0],
    [0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15], [14,10,4,8,9,15,13,6,1,12,0,2,11,7,5,3]];
  mix CONSTANT integer[] := ARRAY[
    [1,5,9,13], [2,6,10,14], [3,7,11,15], [4,8,12,16], [1,6,11,16], [2,7,12,13], [3,8,9,14], [4,5,10,15]];
  payload bytea := '\x2a'::bytea || public_key;
  block bytea := convert_to('SS58PRE', 'UTF8') || payload;
  m bigint[] := array_fill(0::bigint, ARRAY[16]);
  v bigint[];
  a bigint; b bigint; c bigint; d bigint; w bigint; lo bigint;
  digest bigint;
  num numeric := 0;
  address text := '';
BEGIN
  IF octet_length(public_key) <> 32 THEN
    RETURN NULL;
  END IF;
  FOR i IN 0..39 LOOP
    m[i / 8 + 1] := m[i / 8 + 1] | (get_byte(block, i)::bigint << (8 * (i % 8)));
  END LOOP;
  v := iv || iv;
  v[1] := v[1] # x'0000000001010040'::bigint; -- no key, a 64-byte digest
  digest := v[1];
  v[13] := v[13] # 40; -- the bytes hashed
  v[15] := ~v[15]; -- the last block
  FOR r IN 1..12 LOOP
    FOR g IN 1..8 LOOP
      a := v[mix[g][1]]; b := v[mix[g][2]]; c := v[mix[g][3]]; d := v[mix[g][4]];
      FOR half IN 0..1 LOOP
        w := m[sigma[r][2 * g - 1 + half] + 1];
        lo := (a & low32) + (b & low32) + (w & low32);
        a := ((((a >> 32) & low32) + ((b >> 32) & low32) + ((w >> 32) & low32) + (lo >> 32)) << 32) | (lo & low32);
        d := d # a;
        d := CASE half WHEN 0 THEN ((d >> 32) & low32) | (d << 32)
          ELSE ((d >> 16) & 281474976710655) | (d << 48) END;
        lo := (c & low32) + (d & low32);
        c := ((((c >> 32) & low32) + ((d >> 32) & low32) + (lo >> 32)) << 32) | (lo & low32);
        b := b # c;
        b := CASE half WHEN 0 THEN ((b >> 24) & 1099511627775) | (b << 40)
          ELSE ((b >> 63) & 1) | (b << 1) END;
      END LOOP;
      v[mix[g][1]] := a; v[mix[g][2]] := b; v[mix[g][3]] := c; v[mix[g][4]] := d;
    END LOOP;
  END LOOP;
  digest := digest # v[1] # v[9];
  payload := payload || set_byte(set_byte('\x0000'::bytea, 0, (digest & 255)::integer), 1, ((digest >> 8) & 255)::integer);
  FOR i IN 0..34 LOOP
    num := num * 256 + get_byte(payload, i);
  END LOOP;
  WHILE num > 0 LOOP
    address := substr('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz', (num % 58)::integer + 1, 1) || address;
    num := div(num, 58);
  END LOOP;
  RETURN address;
END $$;

-- The subnet of a NetUidStorageIndex, as 0113's chain.weight_set_netuid reads
-- one: no subnet at or past 1024.
CREATE FUNCTION chain.storage_index_netuid(index numeric) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
RETURN CASE WHEN index BETWEEN 0 AND 65535 AND index % 4096 < 1024 THEN (index % 4096)::integer END;

-- The early stake calls named `p_call` that a call dispatches, in the order it
-- dispatches them: each one's hotkey, and the account it ran as. A dispatched
-- call is {"name": pallet, "values": [{"name": call, "values": arguments}]}
-- (0095). In that era add_stake and remove_stake alone emitted the events, and
-- besides an extrinsic the staking precompile dispatched them, as an account
-- of the EVM caller's. So a call is passed over only where it is known to
-- dispatch nothing; any other gives one row of NULLs, whatever its arguments
-- show, and nothing in the extrinsic is taken for proof past it.
CREATE FUNCTION chain.early_stake_calls(p_pallet text, p_name text, p_args jsonb, p_origin bytea,
  p_multisig bytea, p_call text)
RETURNS TABLE (hotkey bytea, coldkey bytea)
LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, chain, state
AS $$
DECLARE
  dispatched jsonb;
  origin bytea := p_origin;
BEGIN
  IF p_pallet = 'SubtensorModule' AND p_name = p_call THEN
    hotkey := state.scale_account(p_args -> 'hotkey');
    coldkey := p_origin;
    RETURN NEXT;
    RETURN;
  ELSIF p_pallet IN ('System', 'Balances', 'Commitments', 'Registry')
    OR (p_pallet = 'SubtensorModule' AND p_name NOT IN ('sudo', 'sudo_unchecked_weight'))
    OR (p_pallet = 'Proxy' AND p_name NOT IN ('proxy', 'proxy_announced'))
    OR (p_pallet = 'Multisig' AND p_name IN ('approve_as_multi', 'cancel_as_multi'))
  THEN
    RETURN;
  ELSIF p_pallet = 'Utility' AND p_name IN ('batch', 'batch_all', 'force_batch')
    AND jsonb_typeof(p_args -> 'calls') = 'array'
  THEN
    dispatched := p_args -> 'calls';
  ELSIF p_pallet = 'Proxy' AND jsonb_typeof(p_args -> 'call') = 'object' THEN
    dispatched := jsonb_build_array(p_args -> 'call');
    -- An AccountId32, or since the runtime took addresses here, its Id.
    origin := state.scale_account(CASE WHEN jsonb_typeof(p_args -> 'real') = 'object'
      THEN CASE WHEN p_args -> 'real' ->> 'name' = 'Id' THEN p_args -> 'real' -> 'values' END
      ELSE p_args -> 'real' END);
  ELSIF p_pallet = 'Multisig' AND p_name = 'as_multi' AND jsonb_typeof(p_args -> 'call') = 'object' THEN
    dispatched := jsonb_build_array(p_args -> 'call');
    origin := p_multisig;
  ELSE
    hotkey := NULL;
    coldkey := NULL;
    RETURN NEXT;
    RETURN;
  END IF;
  RETURN QUERY
    SELECT i.hotkey, i.coldkey
    FROM jsonb_array_elements(dispatched) WITH ORDINALITY AS d(node, o)
    CROSS JOIN LATERAL chain.early_stake_calls(d.node ->> 'name', d.node -> 'values' -> 0 ->> 'name',
      d.node -> 'values' -> 0 -> 'values', origin, p_multisig, p_call) WITH ORDINALITY AS i(hotkey, coldkey, n)
    ORDER BY d.o, i.n;
END $$;

-- The coldkeys of one extrinsic's early stake events of one kind, read once
-- for all of them. The events are in the order the calls ran, so where they
-- pair with the calls one for one by hotkey, each event's own call names it.
-- Where they do not (a call failed inside a batch), every call of the event's
-- hotkey must have run as the same account. A call that could not be read
-- leaves every answer NULL.
CREATE FUNCTION chain.early_stake_coldkeys(p_network text, p_block bigint, p_extrinsic integer, p_kind smallint,
  p_call text)
RETURNS TABLE (event_index integer, coldkey bytea)
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, chain, state
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  top record;
  keys bytea[];
  places integer[];
  multisig bytea;
BEGIN
  SELECT c.pallet, c.name, state.call_fields(x.args) AS args, a.public_key AS signer INTO top
  FROM chain.extrinsics x
  JOIN chain.calls c ON c.call = x.call
  JOIN chain.accounts a ON a.account = x.signer
  WHERE x.network_id = p_network AND x.block_number = p_block AND x.extrinsic_index = p_extrinsic AND x.success;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT array_agg(state.scale_account(e.args -> 0) ORDER BY e.event_index),
    array_agg(e.event_index ORDER BY e.event_index)
  INTO keys, places
  FROM chain.events e
  WHERE e.network_id = p_network AND e.block_number = p_block AND e.extrinsic_index = p_extrinsic AND e.kind = p_kind;
  -- The one multisig the extrinsic executed as; none when it was several.
  SELECT CASE WHEN count(DISTINCT m.key) = 1 THEN (array_agg(m.key))[1] END INTO multisig
  FROM (SELECT state.scale_account(e.args -> 'multisig') AS key
    FROM chain.events e
    WHERE e.network_id = p_network AND e.block_number = p_block AND e.extrinsic_index = p_extrinsic
      AND e.kind = ANY (ARRAY(SELECT k.kind FROM chain.event_kinds k
        WHERE k.pallet = 'Multisig' AND k.name = 'MultisigExecuted'))) m;
  RETURN QUERY
    WITH calls AS MATERIALIZED (
      SELECT l.hotkey, l.coldkey AS ran_as, l.o
      FROM chain.early_stake_calls(top.pallet, top.name, top.args, top.signer, multisig, p_call)
        WITH ORDINALITY AS l(hotkey, coldkey, o)
    ), emitted AS MATERIALIZED (
      SELECT u.key, u.place, u.o FROM unnest(keys, places) WITH ORDINALITY AS u(key, place, o)
    ), whole AS (
      SELECT NOT EXISTS (SELECT FROM calls c WHERE c.hotkey IS NULL) AS legible,
        NOT EXISTS (SELECT FROM emitted v FULL JOIN calls c ON c.o = v.o
          WHERE c.o IS NULL OR v.o IS NULL OR c.hotkey IS DISTINCT FROM v.key) AS paired
    ), sole AS (
      SELECT c.hotkey, CASE WHEN count(DISTINCT c.ran_as) = 1 AND bool_and(c.ran_as IS NOT NULL)
        THEN (array_agg(c.ran_as))[1] END AS ran_as
      FROM calls c GROUP BY c.hotkey
    )
    SELECT v.place, CASE WHEN NOT w.legible THEN NULL WHEN w.paired THEN c.ran_as ELSE s.ran_as END
    FROM emitted v
    CROSS JOIN whole w
    LEFT JOIN calls c ON c.o = v.o
    LEFT JOIN sole s ON s.hotkey = v.key;
END $$;
REVOKE ALL ON FUNCTION chain.early_stake_coldkeys(text, bigint, integer, smallint, text) FROM PUBLIC;

-- Early stakes on finney whose coldkey was worked out by hand from the
-- extrinsic (2026-12-23), one for each way a call is wrapped, against what
-- early_stake_coldkeys reads from the stored arguments. A shape this misreads
-- would otherwise only show as rows with no coldkey. The multisig's account is
-- also the hash of its signatories and threshold. A network that does not hold
-- an example's event has no row for it.
--
-- Each is read by its own block number, a constant to the plan, so a read opens
-- one chunk: joined to a list of blocks it would lock and open every chunk
-- (0099, src/chain-core-read.ts).
CREATE FUNCTION chain.early_stake_examples()
RETURNS TABLE (block_number bigint, event_index integer, made_by text, expected text, read_as text)
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, chain
SET plan_cache_mode = force_custom_plan
SET lock_timeout = '2s'
AS $$
DECLARE
  x record;
  e record;
BEGIN
  FOR x IN
    SELECT v.n, v.i, v.made_by, v.coldkey
    FROM (VALUES
      (4899976::bigint, 21, 'add_stake', '5Gj9t53ymip5mE36DwXqXbMUHRNR316jCXXyC7fa3eE3aDT9'),
      (1035674, 3, 'batch_all', '5Gdq5dufH9fPx2W3QNRcvQ1534eYsqpHhSsK38xKRC463Ch2'),
      (3499555, 75, 'proxy', '5HZAAREPzwBc4EPWWeTHA2WRcJoCgy4UBk8mwYFWR5BTCNcT'),
      (2475257, 107, 'as_multi', '5FVm4Y9GY45BQxGmxS3cwn7vbfi8CDcFVpgskVnxsXt5hvmF'),
      (4299949, 31, 'batch of proxies', '5DnnNbdLfGn5UWpM5hQoFgwjP3FkgDETzDdew3fcDfGcx6s2'),
      (4299949, 35, 'batch of proxies', '5DnnNbdLfGn5UWpM5hQoFgwjP3FkgDETzDdew3fcDfGcx6s2'),
      (4299949, 39, 'batch of proxies', '5DnnNbdLfGn5UWpM5hQoFgwjP3FkgDETzDdew3fcDfGcx6s2')
    ) AS v (n, i, made_by, coldkey)
  LOOP
    SELECT r.extrinsic_index, r.kind, k.name INTO e
    FROM chain.events r JOIN chain.event_kinds k ON k.kind = r.kind
    WHERE r.network_id = 'finney' AND r.block_number = x.n AND r.event_index = x.i;
    CONTINUE WHEN NOT FOUND;
    block_number := x.n;
    event_index := x.i;
    made_by := x.made_by;
    expected := x.coldkey;
    read_as := (SELECT chain.ss58_address(w.coldkey)
      FROM chain.early_stake_coldkeys('finney', x.n, e.extrinsic_index, e.kind,
        CASE e.name WHEN 'StakeAdded' THEN 'add_stake' ELSE 'remove_stake' END) AS w(place, coldkey)
      WHERE w.place = x.i);
    RETURN NEXT;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION chain.early_stake_examples() FROM PUBLIC;

CREATE TABLE chain.account_event_refill_kinds (
  pallet text COLLATE "C" NOT NULL,
  name text COLLATE "C" NOT NULL,
  first_block bigint NOT NULL CHECK (first_block >= 0),
  -- NULL: to the newest block the refill reads.
  last_block bigint CHECK (last_block >= first_block),
  coldkey_arg text,
  hotkey_arg text,
  netuid_arg text,
  amount_arg text,
  alpha_arg text,
  -- The netuid argument is a NetUidStorageIndex.
  netuid_is_index boolean NOT NULL DEFAULT false,
  PRIMARY KEY (pallet, name),
  CHECK (coldkey_arg IS NOT NULL OR hotkey_arg IS NOT NULL)
);
-- As the producer's decoder reads each. An order's amounts are TAO or alpha by
-- its side, and an identity has none, so neither fills a column.
INSERT INTO chain.account_event_refill_kinds
  (pallet, name, first_block, last_block, coldkey_arg, hotkey_arg, netuid_arg, amount_arg, alpha_arg) VALUES
  ('SubtensorModule', 'StakeAdded', 0, 4920350, NULL, '0', NULL, '1', NULL),
  ('SubtensorModule', 'StakeRemoved', 0, 4920350, NULL, '0', NULL, '1', NULL),
  ('SubtensorModule', 'StakeLocked', 0, 9686000, 'coldkey|0', 'hotkey|1', 'netuid|2', NULL, 'amount|3'),
  ('SubtensorModule', 'StakeUnlocked', 0, 9686000, 'coldkey|0', 'hotkey|1', 'netuid|2', NULL, 'amount|3'),
  ('SubtensorModule', 'LockMoved', 0, 9686000, 'coldkey|0', 'destination_hotkey|2', 'netuid|3', NULL, NULL),
  ('SubtensorModule', 'PerpetualLockUpdated', 0, 9686000, 'coldkey|0', NULL, 'netuid|1', NULL, NULL),
  ('SubtensorModule', 'ChainIdentitySet', 0, 9686000, 'who|coldkey|0', NULL, NULL, NULL, NULL),
  ('SubtensorModule', 'ArbitrationPeriodExtended', 0, 9686000, 'coldkey|0', NULL, NULL, NULL, NULL),
  ('LimitOrders', 'OrderExecuted', 0, 9686000, 'signer|1', NULL, 'netuid|2', NULL, NULL),
  ('LimitOrders', 'OrderCancelled', 0, 9686000, 'signer|1', NULL, NULL, NULL, NULL),
  ('LimitOrders', 'LinkedOutputRecorded', 0, 9686000, 'signer|1', NULL, NULL, NULL, NULL),
  ('LimitOrders', 'OrderApproved', 0, 9686000, 'signer|1', NULL, NULL, NULL, NULL);

-- The 43 kinds no decoder read before, in the roles of the pallet's Event enum
-- in every tagged release from spec 121 to 602. Twelve more kinds of specs
-- 273-277 (Aggregated* and FailedTo*Aggregated*) name an account and are left
-- out: every emit of theirs is commented out. Field names
-- never changed within a kind; GammaSpent changed its fields at spec 493, from
-- (netuid, coldkey, hotkey, spender, amount, reference) to (netuid, hotkey,
-- service, amount), and is stored by name, so its names alone are asked for.
--
-- Two columns hold two accounts. Where both are coldkeys, the new one takes the
-- hotkey's, as ColdkeySwapped's does. Of a move between two hotkeys the one the
-- position is with afterwards is kept. Any further account is in the raw event
-- alone: the destination of StakeAndHotkeyTransferred, the origin hotkey of
-- GammaMoved, the old hotkey of HotkeySwappedOnSubnet, the new one of
-- HotkeySwapStakeRetained, SetChildren's children, SenateAdjusted's old member,
-- MechWeightDelegateSet's delegate, and gamma's spenders and services.
-- An amount is kept where it is TAO or alpha the event moved and no other event
-- of its extrinsic states. A fee, a cost, a cap, an escrow, gamma, and
-- GammaEmissionMinted's four legs are not, nor what AddStakeBurn repeats of the
-- StakeAdded and AlphaBurned before it. As for the four older weights kinds, no
-- column keeps the mechanism a weights commit or reveal was for.
INSERT INTO chain.account_event_refill_kinds
  (pallet, name, first_block, coldkey_arg, hotkey_arg, netuid_arg, amount_arg, alpha_arg, netuid_is_index)
SELECT 'SubtensorModule', v.name, 0, v.coldkey, v.hotkey, v.netuid, v.amount, v.alpha, v.is_index
FROM (VALUES
  ('AddStakeBurn', NULL, 'hotkey|1', 'netuid|0', NULL, NULL, false),
  ('AllBalanceUnstakedAndTransferredToNewColdkey', 'current_coldkey|0', 'new_coldkey|1', NULL, 'total_balance|2', NULL,
    false),
  ('AlphaBurned', '0', '1', '3', NULL, '2', false),
  ('AlphaRecycled', '0', '1', '3', NULL, '2', false),
  ('AutoParentDelegationEnabledSet', NULL, 'hotkey|0', NULL, NULL, NULL, false),
  ('AutoStakeDestinationSet', 'coldkey|0', 'hotkey|2', 'netuid|1', NULL, NULL, false),
  ('BasketRedeemed', 'coldkey|1', 'hotkey|0', NULL, 'tao|3', NULL, false),
  ('BatchWeightsCompleted', NULL, '1', NULL, NULL, NULL, false),
  ('ColdkeySwapAnnounced', 'who|0', NULL, NULL, NULL, NULL, false),
  ('ColdkeySwapCleared', 'who|0', NULL, NULL, NULL, NULL, false),
  ('ColdkeySwapDisputed', 'coldkey|0', NULL, NULL, NULL, NULL, false),
  ('ColdkeySwapReset', 'who|0', NULL, NULL, NULL, NULL, false),
  ('ColdkeySwapScheduled', 'old_coldkey|0', 'new_coldkey|1', NULL, NULL, NULL, false),
  ('DissolveNetworkScheduled', 'account|0', NULL, 'netuid|1', NULL, NULL, false),
  ('EpochTriggered', 'by|1', NULL, 'netuid|0', NULL, NULL, false),
  ('EvmKeyAssociated', NULL, 'hotkey|1', 'netuid|0', NULL, NULL, false),
  ('Faucet', '0', NULL, NULL, '1', NULL, false),
  ('GammaDepositClosed', 'coldkey|1', 'hotkey|2', 'netuid|0', NULL, NULL, false),
  ('GammaDepositDailySpendCapSet', 'coldkey|1', 'hotkey|2', 'netuid|0', NULL, NULL, false),
  ('GammaDepositSpenderSet', 'coldkey|1', 'hotkey|2', 'netuid|0', NULL, NULL, false),
  ('GammaEmissionMinted', 'coldkey|2', 'hotkey|3', 'netuid|0', NULL, NULL, false),
  ('GammaMoved', 'coldkey|1', 'destination_hotkey|3', 'netuid|0', NULL, NULL, false),
  ('GammaSpendSkipped', NULL, 'hotkey|1', 'netuid|0', NULL, NULL, false),
  ('GammaSpent', 'coldkey', 'hotkey', 'netuid', NULL, NULL, false),
  ('HotkeySwapStakeRetained', 'coldkey|0', 'old_hotkey|1', 'netuid|3', NULL, NULL, false),
  ('HotkeySwappedOnSubnet', 'coldkey|0', 'new_hotkey|2', 'netuid|3', NULL, NULL, false),
  ('LendingBuyLongLockReduced', 'coldkey|0', 'hotkey|1', 'netuid|2', NULL, 'amount|3', false),
  ('MechWeightDelegateSet', NULL, 'hotkey|2', 'netuid|0', NULL, NULL, false),
  ('NetworkRegistrationCancelled', 'coldkey|0', 'hotkey|1', NULL, NULL, NULL, false),
  ('NetworkRegistrationQueued', 'coldkey|0', 'hotkey|1', NULL, NULL, NULL, false),
  ('RejectLockedAlphaUpdated', 'coldkey|0', NULL, NULL, NULL, NULL, false),
  ('RejectStakingHotkeyGrowthUpdated', 'coldkey|0', NULL, NULL, NULL, NULL, false),
  ('RootClaimTypeSet', 'coldkey|0', NULL, NULL, NULL, NULL, false),
  ('SenateAdjusted', NULL, 'new_member|1', NULL, NULL, NULL, false),
  ('SetChildren', NULL, '0', '1', NULL, NULL, false),
  ('StakeAndHotkeyTransferred', 'origin_coldkey|0', 'origin_hotkey|2', 'origin_netuid|4', 'amount|6', NULL, false),
  ('SubnetOwnerChanged', 'old_coldkey|1', 'new_coldkey|2', 'netuid|0', NULL, NULL, false),
  ('SubnetOwnerHotkeySet', NULL, '1', '0', NULL, NULL, false),
  ('SubnetOwnerRemark', 'owner|1', NULL, 'netuid|0', NULL, NULL, false),
  ('TransactionFeePaidWithAlpha', 'who|0', NULL, 'netuid|1', NULL, NULL, false),
  ('WeightsBatchRevealed', NULL, '0', '1', NULL, NULL, true),
  ('WeightsCommitted', NULL, '0', '1', NULL, NULL, true),
  ('WeightsRevealed', NULL, '0', '1', NULL, NULL, true)
) AS v (name, coldkey, hotkey, netuid, amount, alpha, is_index);

CREATE TABLE chain.account_event_refill (
  network_id text PRIMARY KEY REFERENCES chain.networks,
  first_block bigint NOT NULL DEFAULT 0 CHECK (first_block >= 0),
  -- NULL until the first run sets the range.
  last_block bigint,
  -- The refill has read (pending_through, last_block]; it is done once this
  -- is below first_block.
  pending_through bigint CHECK (pending_through BETWEEN first_block - 1 AND last_block),
  -- Rows added, those of them that are early stakes with no coldkey proved,
  -- rows of a second mechanism given their subnet, and events of a refilled
  -- kind that name no account this reads, which stay raw alone.
  added bigint NOT NULL DEFAULT 0,
  no_coldkey bigint NOT NULL DEFAULT 0,
  attributed bigint NOT NULL DEFAULT 0,
  unread bigint NOT NULL DEFAULT 0,
  CHECK ((last_block IS NULL) = (pending_through IS NULL))
);
-- The early stakes left with no coldkey, by their extrinsic's own call, with
-- one of each to look at.
CREATE TABLE chain.account_event_refill_unproved (
  network_id text NOT NULL REFERENCES chain.networks,
  call text COLLATE "C" NOT NULL,
  events bigint NOT NULL CHECK (events > 0),
  sample_block bigint NOT NULL,
  sample_event integer NOT NULL,
  PRIMARY KEY (network_id, call)
);
INSERT INTO chain.account_event_refill (network_id)
SELECT network_id FROM chain.networks WHERE network_id = 'finney';

-- A row on its way into the index.
CREATE TYPE chain.account_event_refill_row AS (
  block_number bigint, event_index integer, extrinsic_index integer, kind smallint,
  coldkey bytea, hotkey bytea, netuid integer, amount_rao numeric, alpha_rao numeric
);

-- One slice, newest first. False when there is nothing it may read now.
CREATE FUNCTION chain.fill_account_event_refill(blocks integer DEFAULT 250) RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, chain, state
SET plan_cache_mode = force_custom_plan
SET lock_timeout = '2s'
AS $$
DECLARE
  f chain.account_event_refill;
  low bigint;
  high bigint;
  wanted smallint[];
  stakes smallint[];
  weights smallint[];
  missed chain.account_event_refill_row[];
  moved chain.account_events[] := '{}';
  n_added bigint;
  n_no_coldkey bigint;
  n_unread bigint;
BEGIN
  SELECT * INTO f FROM chain.account_event_refill r
  WHERE r.pending_through IS NULL OR r.pending_through >= r.first_block
  ORDER BY r.network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF f.last_block IS NULL THEN
    SELECT min(c.complete_through) INTO high FROM chain.coverage c
    WHERE c.network_id = f.network_id AND c.family IN ('blocks', 'extrinsics', 'events', 'account_events')
    HAVING count(*) = 4;
    IF high IS NULL OR high < f.first_block THEN
      RETURN false;
    END IF;
    UPDATE chain.account_event_refill SET last_block = high, pending_through = high
    WHERE network_id = f.network_id RETURNING * INTO f;
  END IF;
  high := f.pending_through;
  low := greatest(f.first_block, high - blocks + 1);
  -- Only over blocks every family holds whole, and only once 0093's own fill
  -- is done: until then a row's no-subnet total may not have been folded yet.
  IF (SELECT count(*) FROM chain.coverage c
      WHERE c.network_id = f.network_id AND c.family IN ('blocks', 'extrinsics', 'events', 'account_events')
        AND c.complete_from <= low AND c.complete_through >= high) <> 4
    OR EXISTS (SELECT FROM chain.account_event_rollup_fill p
      WHERE p.network_id = f.network_id AND p.pending_through >= p.first_block)
  THEN
    RETURN false;
  END IF;

  wanted := ARRAY(SELECT k.kind FROM chain.event_kinds k
    JOIN chain.account_event_refill_kinds r ON r.pallet = k.pallet AND r.name = k.name
    WHERE r.first_block <= high AND COALESCE(r.last_block, high) >= low);
  stakes := ARRAY(SELECT k.kind FROM chain.event_kinds k
    WHERE k.pallet = 'SubtensorModule' AND k.name IN ('StakeAdded', 'StakeRemoved'));
  weights := ARRAY(SELECT k.kind FROM chain.event_kinds k
    WHERE k.pallet = 'SubtensorModule' AND k.name IN ('TimelockedWeightsCommitted', 'TimelockedWeightsRevealed',
      'CRV3WeightsCommitted', 'CRV3WeightsRevealed'));

  -- The events of a refilled kind the index has no row for.
  missed := ARRAY(
    SELECT ROW(e.block_number, e.event_index, e.extrinsic_index, e.kind,
      COALESCE(state.scale_account(state.scale_arg(e.args, r.coldkey_arg)), signer.public_key),
      hot.key, CASE WHEN r.netuid_is_index THEN chain.storage_index_netuid(state.scale_int(state.scale_arg(e.args,
        r.netuid_arg))) ELSE state.scale_netuid(state.scale_arg(e.args, r.netuid_arg)) END,
      state.scale_int(state.scale_arg(e.args, r.amount_arg)),
      state.scale_int(state.scale_arg(e.args, r.alpha_arg)))::chain.account_event_refill_row
    FROM chain.events e
    JOIN chain.event_kinds k ON k.kind = e.kind
    JOIN chain.account_event_refill_kinds r ON r.pallet = k.pallet AND r.name = k.name
    CROSS JOIN LATERAL (SELECT state.scale_account(state.scale_arg(e.args, r.hotkey_arg)) AS key) hot
    -- An early stake event's coldkey, for the call nearly all of them come
    -- from: the signer of an extrinsic that is the stake call itself.
    LEFT JOIN LATERAL (
      SELECT a.public_key
      FROM chain.extrinsics x
      JOIN chain.calls c ON c.call = x.call AND c.pallet = 'SubtensorModule'
        AND c.name = CASE k.name WHEN 'StakeAdded' THEN 'add_stake' ELSE 'remove_stake' END
      JOIN chain.accounts a ON a.account = x.signer
      WHERE e.kind = ANY(stakes) AND x.network_id = e.network_id AND x.block_number = e.block_number
        AND x.block_number BETWEEN low AND high AND x.extrinsic_index = e.extrinsic_index AND x.success
        AND state.scale_account(state.call_fields(x.args) -> 'hotkey') = hot.key
    ) signer ON true
    WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND high AND e.kind = ANY(wanted)
      AND e.block_number BETWEEN r.first_block AND COALESCE(r.last_block, high)
      AND NOT EXISTS (SELECT FROM chain.account_events h
        WHERE h.network_id = e.network_id AND h.block_number = e.block_number AND h.event_index = e.event_index
          AND h.block_number BETWEEN low AND high)
    ORDER BY e.block_number, e.event_index);
  -- The others', from the calls their extrinsic wrapped, each read once.
  IF EXISTS (SELECT FROM unnest(missed) t WHERE t.coldkey IS NULL AND t.hotkey IS NOT NULL AND t.kind = ANY(stakes)) THEN
    missed := ARRAY(
      SELECT ROW(t.block_number, t.event_index, t.extrinsic_index, t.kind, COALESCE(t.coldkey, w.coldkey), t.hotkey,
        t.netuid, t.amount_rao, t.alpha_rao)::chain.account_event_refill_row
      FROM unnest(missed) t
      LEFT JOIN (
        SELECT d.block_number, p.place, p.coldkey
        FROM (SELECT DISTINCT q.block_number, q.extrinsic_index, q.kind FROM unnest(missed) q
          WHERE q.coldkey IS NULL AND q.hotkey IS NOT NULL AND q.kind = ANY(stakes) AND q.extrinsic_index IS NOT NULL) d
        JOIN chain.event_kinds k ON k.kind = d.kind
        CROSS JOIN LATERAL chain.early_stake_coldkeys(f.network_id, d.block_number, d.extrinsic_index, d.kind,
          CASE k.name WHEN 'StakeAdded' THEN 'add_stake' ELSE 'remove_stake' END) AS p(place, coldkey)
      ) w ON w.block_number = t.block_number AND w.place = t.event_index
      ORDER BY t.block_number, t.event_index);
  END IF;
  SELECT count(*) FILTER (WHERE t.coldkey IS NULL AND t.hotkey IS NULL),
    count(*) FILTER (WHERE t.coldkey IS NULL AND t.hotkey IS NOT NULL AND t.kind = ANY(stakes))
  INTO n_unread, n_no_coldkey FROM unnest(missed) t;

  IF n_no_coldkey > 0 THEN
    INSERT INTO chain.account_event_refill_unproved AS u (network_id, call, events, sample_block, sample_event)
    SELECT f.network_id, COALESCE(c.pallet || '.' || c.name, 'no extrinsic'), count(*),
      (array_agg(t.block_number ORDER BY t.block_number, t.event_index))[1],
      (array_agg(t.event_index ORDER BY t.block_number, t.event_index))[1]
    FROM unnest(missed) t
    LEFT JOIN chain.extrinsics x ON x.network_id = f.network_id AND x.block_number = t.block_number
      AND x.block_number BETWEEN low AND high AND x.extrinsic_index = t.extrinsic_index
    LEFT JOIN chain.calls c ON c.call = x.call
    WHERE t.coldkey IS NULL AND t.hotkey IS NOT NULL AND t.kind = ANY(stakes)
    GROUP BY 2
    ON CONFLICT (network_id, call) DO UPDATE SET events = u.events + excluded.events;
  END IF;

  -- An account no row has named before, in the writer's own order.
  INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
  SELECT t.key, chain.ss58_address(t.key), f.network_id, min(t.block_number)
  FROM (SELECT coldkey AS key, block_number FROM unnest(missed)
    UNION ALL SELECT hotkey, block_number FROM unnest(missed)) t
  WHERE t.key IS NOT NULL AND NOT EXISTS (SELECT FROM chain.accounts a WHERE a.public_key = t.key)
  GROUP BY t.key
  ORDER BY t.key
  ON CONFLICT DO NOTHING;

  -- The rows of a second mechanism, each with the subnet its event names. The
  -- events are read only for a slice that holds a row with none.
  IF EXISTS (SELECT FROM chain.account_events a
    WHERE a.network_id = f.network_id AND a.block_number BETWEEN low AND high AND a.kind = ANY(weights)
      AND a.netuid IS NULL)
  THEN
    moved := ARRAY(
      SELECT ROW(a.network_id, a.block_number, a.event_index, a.extrinsic_index, a.kind, a.coldkey, a.hotkey,
        s.netuid, a.uid, a.amount_rao, a.alpha_rao)::chain.account_events
      FROM chain.account_events a
      JOIN chain.event_kinds k ON k.kind = a.kind
      JOIN chain.events e ON e.network_id = a.network_id AND e.block_number = a.block_number
        AND e.event_index = a.event_index AND e.block_number BETWEEN low AND high
      CROSS JOIN LATERAL (SELECT chain.storage_index_netuid(state.scale_int(state.scale_arg(e.args,
        CASE WHEN k.name LIKE '%Committed' THEN 'netuid|1' ELSE 'netuid|0' END))) AS netuid) s
      WHERE a.network_id = f.network_id AND a.block_number BETWEEN low AND high AND a.kind = ANY(weights)
        AND a.netuid IS NULL AND s.netuid IS NOT NULL
      ORDER BY a.block_number, a.event_index);
  END IF;
  -- The blocks this slice changes, locked before their account events as the
  -- writer locks a re-sent block's: the other way round, each could hold what
  -- the other waits for.
  PERFORM FROM chain.blocks b
  WHERE b.network_id = f.network_id AND b.block_number BETWEEN low AND high
    AND b.block_number IN (SELECT t.block_number FROM unnest(missed) t UNION SELECT m.block_number FROM unnest(moved) m)
  ORDER BY b.block_number
  FOR UPDATE;

  IF cardinality(moved) > 0 THEN
    DELETE FROM chain.account_events a USING unnest(moved) m
    WHERE a.network_id = f.network_id AND a.block_number BETWEEN low AND high
      AND a.block_number = m.block_number AND a.event_index = m.event_index;
  END IF;

  -- One insert for both. Its triggers upsert rows the live writer upserts too
  -- (0109's participants are not kept by day), each table in its key's order:
  -- two inserts in this transaction would take that order twice, and could
  -- hold a row of the first while waiting for one of the second.
  INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
    coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
  SELECT f.network_id, t.block_number, t.event_index, t.extrinsic_index, t.kind,
    c.account, h.account, t.netuid, NULL, t.amount_rao::bigint, t.alpha_rao::bigint
  FROM unnest(missed) t
  LEFT JOIN chain.accounts c ON c.public_key = t.coldkey
  LEFT JOIN chain.accounts h ON h.public_key = t.hotkey
  WHERE t.coldkey IS NOT NULL OR t.hotkey IS NOT NULL
  UNION ALL
  SELECT m.network_id, m.block_number, m.event_index, m.extrinsic_index, m.kind,
    m.coldkey, m.hotkey, m.netuid, m.uid, m.amount_rao, m.alpha_rao
  FROM unnest(moved) m
  ORDER BY 2, 3;
  GET DIAGNOSTICS n_added = ROW_COUNT;
  n_added := n_added - cardinality(moved);

  -- The moved rows leave 0093's no-subnet totals: after the insert, since its
  -- triggers take the rollups last.
  IF cardinality(moved) > 0 THEN
    WITH gone AS (
      SELECT p.account, p.side, (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date AS day, m.kind,
        count(*)::integer AS n
      FROM unnest(moved) m
      JOIN chain.blocks b ON b.network_id = m.network_id AND b.block_number = m.block_number
      CROSS JOIN LATERAL (VALUES
        (m.coldkey, CASE WHEN m.hotkey = m.coldkey THEN 3 ELSE 1 END),
        (CASE WHEN m.hotkey IS DISTINCT FROM m.coldkey THEN m.hotkey END, 2)) AS p(account, side)
      WHERE p.account IS NOT NULL
      GROUP BY 1, 2, 3, 4
    ), emptied AS (
      DELETE FROM chain.account_event_rollups r USING gone g
      WHERE r.network_id = f.network_id AND r.account = g.account AND r.side = g.side AND r.day = g.day
        AND r.kind = g.kind AND r.netuid = -1 AND r.events <= g.n
    )
    -- Its block bounds stay: the day's other rows may be anywhere in them.
    UPDATE chain.account_event_rollups r SET events = r.events - g.n FROM gone g
    WHERE r.network_id = f.network_id AND r.account = g.account AND r.side = g.side AND r.day = g.day
      AND r.kind = g.kind AND r.netuid = -1 AND r.events > g.n;
  END IF;

  -- The subnets and account-event count each block's row was summarised with,
  -- which came from the rows its decoder named.
  UPDATE chain.blocks b SET
    account_event_count = b.account_event_count + t.n,
    subnet_ids = CASE WHEN b.subnet_ids IS NOT NULL THEN ARRAY(
      SELECT DISTINCT s FROM unnest(b.subnet_ids || t.netuids) s ORDER BY s) END
  FROM (SELECT u.block_number, sum(u.n)::integer AS n,
      COALESCE(array_agg(DISTINCT u.netuid) FILTER (WHERE u.netuid IS NOT NULL), '{}') AS netuids
    FROM (SELECT block_number, netuid, 1 AS n FROM unnest(missed) WHERE coldkey IS NOT NULL OR hotkey IS NOT NULL
      UNION ALL SELECT block_number, netuid, 0 FROM unnest(moved)) u
    GROUP BY u.block_number) t
  WHERE b.network_id = f.network_id AND b.block_number BETWEEN low AND high AND b.block_number = t.block_number;

  UPDATE chain.account_event_refill SET pending_through = low - 1, added = added + n_added,
    no_coldkey = no_coldkey + n_no_coldkey, attributed = attributed + cardinality(moved), unread = unread + n_unread
  WHERE network_id = f.network_id;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION chain.fill_account_event_refill(integer) FROM PUBLIC;

-- The job: slices for at most config's `budget` (15 seconds by default), each
-- its own transaction, so a cancelled run keeps every slice it finished. A
-- procedure that commits takes no SET clause, so every name is qualified.
--
-- An insert into a compressed chunk leaves its rows, and the batches its key
-- check opened, outside the columnstore, and 0063's job takes only chunks not
-- compressed at all. So a run first puts back the account_events chunks the
-- refill has wholly passed, one a transaction, skipping a chunk whose locks
-- are held.
CREATE PROCEDURE chain.run_account_event_refill(job_id integer, config jsonb)
LANGUAGE plpgsql AS $$
DECLARE
  deadline timestamptz;
  target regclass;
  wrong text;
BEGIN
  IF EXISTS (SELECT FROM chain.account_event_refill r
    WHERE r.pending_through IS NULL OR r.pending_through >= r.first_block)
  THEN
    SELECT pg_catalog.string_agg(pg_catalog.format('%s at %s-%s reads %s, not %s', x.made_by, x.block_number,
      x.event_index, COALESCE(x.read_as, 'nothing'), x.expected), '; ' ORDER BY x.block_number, x.event_index) INTO wrong
    FROM chain.early_stake_examples() x WHERE x.read_as IS DISTINCT FROM x.expected;
    IF wrong IS NOT NULL THEN
      RAISE EXCEPTION 'chain.run_account_event_refill: an early stake whose coldkey is known is misread: %', wrong;
    END IF;
  END IF;
  -- The check's locks end here, and its time is not the slices'.
  COMMIT;
  deadline := pg_catalog.clock_timestamp() + COALESCE((config ->> 'budget')::interval, interval '15 seconds');
  FOR target IN
    SELECT pg_catalog.format('%I.%I', c.chunk_schema, c.chunk_name)::regclass
    FROM timescaledb_information.chunks c
    JOIN chain.account_event_refill r ON r.network_id = 'finney'
    WHERE c.hypertable_schema = 'chain' AND c.hypertable_name = 'account_events' AND c.is_compressed
      AND c.range_start_integer > r.pending_through AND c.range_start_integer <= r.last_block
      AND 'PARTIAL' = ANY(_timescaledb_functions.chunk_status_text(
        pg_catalog.format('%I.%I', c.chunk_schema, c.chunk_name)::regclass))
    ORDER BY c.range_start_integer DESC
  LOOP
    PERFORM pg_catalog.set_config('lock_timeout', '2s', true);
    BEGIN
      PERFORM public.compress_chunk(target, true);
    -- A recompression gives up on a chunk being written with a serialization
    -- failure of its own, whatever lock_timeout says.
    EXCEPTION WHEN lock_not_available OR deadlock_detected OR serialization_failure THEN
      RAISE LOG 'chain.run_account_event_refill: % skipped, its locks are held (%)', target, SQLERRM;
    END;
    COMMIT;
    EXIT WHEN pg_catalog.clock_timestamp() >= deadline;
  END LOOP;
  WHILE pg_catalog.clock_timestamp() < deadline LOOP
    EXIT WHEN NOT chain.fill_account_event_refill();
    COMMIT;
  END LOOP;
END $$;
REVOKE ALL ON PROCEDURE chain.run_account_event_refill(integer, jsonb) FROM PUBLIC;
