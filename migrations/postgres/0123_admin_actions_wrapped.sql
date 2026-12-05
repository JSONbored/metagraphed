-- The admin actions a wrapper dispatched: a Sudo or AdminUtils call reached
-- through Multisig, Proxy or Utility, derived beside the ones made directly.
--
-- 0095 derives an admin action from an extrinsic whose top-level call is an
-- AdminUtils or Sudo call. The sudo key has been a 2-of-3 multisig account
-- since about block 7.06M, so it signs nothing itself: every root call since
-- then reached the chain as Multisig.as_multi { call: Sudo.sudo { call } },
-- signed by one of its signatories, and none of them is an admin action. The
-- root call table (/api/v1/sudo) and the admin actions feed stopped there,
-- and every row they still showed was a direct Sudo.sudo by an account that
-- is not the key: the one kind that never succeeds. A subnet owner's
-- AdminUtils call made through a proxy or a batch was missing the same way.
--
-- Here:
-- - state.admin_actions_wrapped_in, the admin actions among a range's
--   Multisig, Proxy and Utility calls. The action is the first Sudo or
--   AdminUtils call in the wrapper's tree, outermost first: a Sudo call with
--   a dispatched call is that call, `via` naming the Sudo call, as 0095's;
--   any other is the call itself, `via` naming the wrapper. `signer` is the
--   account that signed the wrapper (for the sudo key, the signatory whose
--   approval executed it). A multisig approval that did not execute is not
--   an action, nor a Sudo call that neither dispatched (no Sudid or
--   SudoAsDone) nor failed. `success` is the dispatched call's own result
--   (Sudid's sudo_result) for a Sudo call, else the innermost wrapper's
--   (ProxyExecuted's or MultisigExecuted's result), else the extrinsic's.
--   It finds its candidates one of two ways, with the same derivation for
--   each: every wrapper call in the range (`p_scan`), or only the extrinsics
--   that emitted Sudid, SudoAsDone or MultisigExecuted, read through
--   chain.events' kind index, which finds every root call and every
--   multisig-executed admin call in a fraction of the reads.
-- - state.admin_actions_in is 0099's with the wrapped actions after the
--   direct ones, so the insert trigger (0120) and a miss's retry (0095)
--   derive both. The two are disjoint by top-level call.
-- - two refills of the rows held before this file, in 0120's
--   state.relation_refill: `root_calls`, the event-driven candidates in
--   5,000-block slices, and `wrapped_admin_actions`, every wrapper call in
--   250-block slices, as 0095's fill reads. A refill runs one record at a
--   time in family order, so the root calls are whole first, and the second
--   runs after 0120's `stake`. state.fill_relation_refill is 0120's with
--   their branch.
-- - an index on the root calls: those a Sudo call dispatched and the Sudo
--   pallet's own, newest first, as /api/v1/sudo reads them.
--
-- Additive: a function, an index and two refill records; 0095's rows stay as
-- they are, and a derived row is kept as it is (ON CONFLICT DO NOTHING).
SET LOCAL lock_timeout = '10s';

-- No event lands while the derivation and its refills change: an insert
-- already running finishes first, and every later one derives the wrapped
-- actions.
LOCK TABLE chain.events IN SHARE MODE;

CREATE FUNCTION state.admin_actions_wrapped_in(p_network text, p_low bigint, p_high bigint, p_scan boolean)
RETURNS SETOF state.admin_actions
LANGUAGE sql STABLE
SET search_path = pg_catalog, state, chain
SET plan_cache_mode = force_custom_plan
AS $$
  WITH wrappers AS (
    SELECT call FROM chain.calls WHERE (pallet, name) IN (
      ('Multisig', 'as_multi'), ('Multisig', 'as_multi_threshold_1'),
      ('Proxy', 'proxy'), ('Proxy', 'proxy_announced'),
      ('Utility', 'batch'), ('Utility', 'batch_all'), ('Utility', 'force_batch'),
      ('Utility', 'dispatch_as'), ('Utility', 'with_weight'), ('Utility', 'as_derivative'))
  ), cand AS MATERIALIZED (
    SELECT x.network_id, x.block_number, x.extrinsic_index, x.signer, x.success, x.call, x.args
    FROM chain.extrinsics x
    WHERE p_scan AND x.network_id = p_network AND x.block_number BETWEEN p_low AND p_high
      AND x.call = ANY (ARRAY(SELECT call FROM wrappers))
    UNION ALL
    SELECT x.network_id, x.block_number, x.extrinsic_index, x.signer, x.success, x.call, x.args
    FROM (SELECT DISTINCT e.block_number, e.extrinsic_index FROM chain.events e
      WHERE NOT p_scan AND e.network_id = p_network AND e.block_number BETWEEN p_low AND p_high
        AND e.extrinsic_index IS NOT NULL
        AND e.kind = ANY (ARRAY(SELECT kind FROM chain.event_kinds WHERE (pallet, name) IN (
          ('Sudo', 'Sudid'), ('Sudo', 'SudoAsDone'), ('Multisig', 'MultisigExecuted'))))) k
    CROSS JOIN LATERAL (SELECT * FROM chain.extrinsics x
      WHERE x.network_id = p_network AND x.block_number = k.block_number
        AND x.block_number BETWEEN p_low AND p_high AND x.extrinsic_index = k.extrinsic_index
        AND x.call = ANY (ARRAY(SELECT call FROM wrappers))) x
  ), found AS MATERIALIZED (
    -- A dispatched call is {"name": pallet, "values": [{"name": call,
    -- "values": arguments}]}. strict, so an array (a batch's calls) is never
    -- taken for the call it holds; `.**` visits a node before its children.
    SELECT c.network_id, c.block_number, c.extrinsic_index, c.signer, c.success,
      w.pallet AS wrapper_pallet, w.name AS wrapper_call,
      jsonb_path_query_first(c.args,
        'strict $.** ? ((@.name == "Sudo" || @.name == "AdminUtils") && @.values[0].name.type() == "string")')
        AS node,
      (w.pallet = 'Multisig' AND w.name = 'as_multi')
        OR jsonb_path_exists(c.args, 'strict $.** ? (@.name == "as_multi" && exists (@.values.call))')
        AS approval
    FROM cand c
    JOIN chain.calls w ON w.call = c.call
  ), d AS (
    SELECT f.*,
      CASE WHEN f.node ->> 'name' = 'Sudo'
        AND jsonb_typeof(f.node -> 'values' -> 0 -> 'values' -> 'call') = 'object'
        AND f.node -> 'values' -> 0 -> 'values' -> 'call' ->> 'name' IS NOT NULL
        AND jsonb_typeof(f.node -> 'values' -> 0 -> 'values' -> 'call' -> 'values' -> 0) = 'object'
        AND f.node -> 'values' -> 0 -> 'values' -> 'call' -> 'values' -> 0 ->> 'name' IS NOT NULL
      THEN f.node -> 'values' -> 0 -> 'values' -> 'call' END AS dispatched,
      -- What the extrinsic's dispatches reported, in the order they ran:
      -- an inner wrapper's before an outer one's.
      (SELECT jsonb_agg(jsonb_build_object('pallet', k.pallet, 'name', k.name, 'args', e.args)
          ORDER BY e.event_index)
        FROM chain.events e
        JOIN chain.event_kinds k ON k.kind = e.kind
        WHERE e.network_id = f.network_id AND e.block_number = f.block_number
          AND e.block_number BETWEEN p_low AND p_high
          AND e.extrinsic_index = f.extrinsic_index
          AND e.kind = ANY (ARRAY(SELECT kind FROM chain.event_kinds WHERE (pallet, name) IN (
            ('Sudo', 'Sudid'), ('Sudo', 'SudoAsDone'), ('Multisig', 'MultisigExecuted'),
            ('Proxy', 'ProxyExecuted'))))) AS outcomes
    FROM found f
    WHERE f.node IS NOT NULL
  ), o AS (
    SELECT d.*,
      (SELECT o -> 'args' -> 'sudo_result' ->> 'name' = 'Ok' FROM jsonb_array_elements(d.outcomes) o
        WHERE o ->> 'pallet' = 'Sudo' LIMIT 1) AS sudid,
      (SELECT o -> 'args' -> 'result' ->> 'name' = 'Ok' FROM jsonb_array_elements(d.outcomes) o
        WHERE o ->> 'pallet' IN ('Multisig', 'Proxy') LIMIT 1) AS wrapped,
      COALESCE(d.outcomes @> '[{"name": "MultisigExecuted"}]', false) AS executed,
      COALESCE(d.outcomes @> '[{"args": {"result": {"name": "Err"}}}]', false) AS errored
    FROM d
  )
  SELECT o.network_id, o.block_number, o.extrinsic_index, o.signer,
    CASE WHEN o.dispatched IS NOT NULL THEN 'Sudo.' || (o.node -> 'values' -> 0 ->> 'name')
      ELSE o.wrapper_pallet || '.' || o.wrapper_call END,
    COALESCE(o.dispatched ->> 'name', o.node ->> 'name'),
    COALESCE(o.dispatched -> 'values' -> 0 ->> 'name', o.node -> 'values' -> 0 ->> 'name'),
    state.scale_netuid(COALESCE(o.dispatched, o.node) -> 'values' -> 0 -> 'values' -> 'netuid'),
    CASE WHEN o.success IS NOT TRUE THEN o.success
      WHEN o.dispatched IS NOT NULL THEN COALESCE(o.sudid, false)
      ELSE COALESCE(o.wrapped, o.success) END,
    COALESCE(o.dispatched, o.node) -> 'values' -> 0 -> 'values'
  FROM o
  WHERE NOT (o.approval AND NOT o.executed AND o.success IS TRUE)
    AND NOT (o.dispatched IS NOT NULL AND o.success IS TRUE AND o.sudid IS NULL AND NOT o.errored)
$$;
REVOKE ALL ON FUNCTION state.admin_actions_wrapped_in(text, bigint, bigint, boolean) FROM PUBLIC;

-- 0099's definition, with the wrapped actions after the direct ones.
CREATE OR REPLACE FUNCTION state.admin_actions_in(p_network text, p_low bigint, p_high bigint)
RETURNS SETOF state.admin_actions
LANGUAGE sql STABLE
SET search_path = pg_catalog, state, chain
SET plan_cache_mode = force_custom_plan
AS $$
  (WITH x AS (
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
        AND e.block_number BETWEEN p_low AND p_high
        AND e.extrinsic_index = d.extrinsic_index
      ORDER BY e.event_index LIMIT 1), d.success) END,
    CASE WHEN d.dispatched IS NOT NULL THEN d.dispatched -> 'values' -> 0 -> 'values' ELSE d.fields END
  FROM d)
  UNION ALL
  SELECT * FROM state.admin_actions_wrapped_in(p_network, p_low, p_high, true)
$$;

-- 0120's refill slice, with the admin actions' two families: `root_calls`
-- reads the event-driven candidates 5,000 blocks a slice, and
-- `wrapped_admin_actions` every wrapper call 250 blocks a slice. Every other
-- family is 0120's, unchanged.
CREATE OR REPLACE FUNCTION state.fill_relation_refill() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, state, chain
SET plan_cache_mode = force_custom_plan
SET lock_timeout = '2s'
AS $$
DECLARE
  f state.relation_refill;
  low bigint;
BEGIN
  SELECT * INTO f FROM state.relation_refill
  WHERE pending_through >= first_block
  ORDER BY network_id, family LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  low := greatest(f.first_block, f.pending_through - CASE f.family
    WHEN 'root_calls' THEN 4999 WHEN 'wrapped_admin_actions' THEN 249 ELSE 999 END);
  BEGIN
    IF f.family IN ('root_calls', 'wrapped_admin_actions') THEN
      INSERT INTO state.admin_actions
      SELECT * FROM state.admin_actions_wrapped_in(f.network_id, low, f.pending_through,
        f.family = 'wrapped_admin_actions')
      ORDER BY 1, 2, 3
      ON CONFLICT DO NOTHING;
    ELSE
      INSERT INTO state.relation_events
      SELECT r.* FROM chain.events e
      JOIN chain.event_kinds k ON k.kind = e.kind
      JOIN state.relation_event_kinds m ON m.pallet = k.pallet AND m.name = k.name
      CROSS JOIN LATERAL state.relation_row(e.network_id, e.block_number, e.event_index, e.extrinsic_index,
        e.kind, e.args, m) r
      WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through
        AND e.kind = ANY (ARRAY(SELECT k2.kind FROM chain.event_kinds k2
          JOIN state.relation_event_kinds m2 ON m2.pallet = k2.pallet AND m2.name = k2.name
          WHERE m2.family = f.family))
      ORDER BY 1, 2, 3
      ON CONFLICT DO NOTHING;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    -- A slice that fails is a miss to retry, never a refill that stops.
    INSERT INTO state.relation_misses (network_id, first_block, last_block, error, retry_at)
    VALUES (f.network_id, low, f.pending_through, SQLERRM, clock_timestamp() + interval '1 minute')
    ON CONFLICT (network_id, first_block, last_block) DO UPDATE SET error = excluded.error;
  END;
  UPDATE state.relation_refill SET pending_through = low - 1
  WHERE network_id = f.network_id AND family = f.family;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'state.fill_relation_refill: % (%)', SQLERRM, SQLSTATE;
END $$;

-- The root calls, newest first: what a Sudo call dispatched, and the Sudo
-- pallet's own calls.
CREATE INDEX admin_actions_root
  ON state.admin_actions (network_id, block_number DESC, extrinsic_index DESC)
  WHERE via LIKE 'Sudo.%' OR pallet = 'Sudo';

-- Each network's held blocks, read under the lock above: every insert after
-- them derives the wrapped actions in the trigger.
INSERT INTO state.relation_refill (network_id, family, first_block, last_block, pending_through)
SELECT n.network_id, f.family, held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN (VALUES ('root_calls'), ('wrapped_admin_actions')) f (family)
CROSS JOIN LATERAL (SELECT
  (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL;
