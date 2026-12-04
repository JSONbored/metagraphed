-- A limit order's terms beside its relation events (#13165): the limit
-- price the order carried, which no LimitOrders event states.
--
-- An order lives in the call that carries it. OrderExecuted names the order's
-- id, signer, subnet, type and the amounts that moved, and LimitOrders.Orders
-- holds only its status, so a subnet's order book had no price to serve: the
-- price is a field of the order itself (`limit_price`, in every OrderTerms
-- version), which the extrinsic that executed, cancelled or authorized it
-- carries. That extrinsic is the one the event's phase names, and 0095's
-- relation_row already reads it for an identity or a multisig event; here it
-- does the same for a limit order event, keeping the orders the extrinsic
-- carried in the event's `detail`.
--
-- An order's id is the Blake2-256 of its SCALE-encoded VersionedOrder, which
-- SQL cannot compute, so every order the extrinsic carried is kept as a
-- candidate ({"signer", "netuid", "order_type", "limit_price"}) and a reader
-- keeps the one whose signer, subnet and type are the event's own, or none
-- when two candidates share them and differ in price.
--
-- The rows derived before this file carry no detail, and 0095's derivation
-- leaves a derived row as it is, so this file fills theirs once from the same
-- extrinsics: a limit order event's row, bounded by that family's events.
-- relation_row keeps the plan setting 0099 gave it, and its owner and grants,
-- since CREATE OR REPLACE changes the definition alone.
SET LOCAL lock_timeout = '10s';

-- The orders a LimitOrders call in the extrinsic carried, wherever the
-- extrinsic holds it (execute_orders, execute_batched_orders, cancel_order or
-- authorize_order, at the top level or under a batch, proxy or multisig, and
-- an account-approved order's terms as well). NULL when it carries none.
CREATE FUNCTION state.limit_order_detail(args jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, state
RETURN (
  WITH found AS (
    SELECT o FROM jsonb_path_query(args,
      'strict $.** ? (exists (@.signer) && exists (@.order_type) && exists (@.limit_price))') o
  ), candidates AS (
    SELECT DISTINCT jsonb_build_object(
      'signer', encode(state.scale_account(o -> 'signer'), 'hex'),
      'netuid', state.scale_netuid(o -> 'netuid'),
      'order_type', CASE jsonb_typeof(o -> 'order_type')
        WHEN 'object' THEN o -> 'order_type' ->> 'name'
        WHEN 'string' THEN o ->> 'order_type'
      END,
      'limit_price', state.scale_int(o -> 'limit_price')::text) AS c
    FROM found
  )
  SELECT jsonb_build_object('limit_order', jsonb_agg(c ORDER BY c::text)) FROM candidates
  HAVING count(*) > 0
);

-- 0095's definition, with a limit order event's detail read from its
-- extrinsic as an identity's and a multisig's are.
CREATE OR REPLACE FUNCTION state.relation_row(p_network text, p_block bigint, p_index integer, p_extrinsic integer,
  p_kind smallint, p_args jsonb, m state.relation_event_kinds)
RETURNS SETOF state.relation_events
LANGUAGE sql STABLE
SET search_path = pg_catalog, state, chain
SET plan_cache_mode = force_custom_plan
AS $$
  SELECT p_network, p_block, p_index, p_extrinsic, p_kind, m.family,
    state.scale_account(state.scale_arg(p_args, m.account_arg)),
    state.scale_account(state.scale_arg(p_args, m.counterparty_arg)),
    state.scale_netuid(state.scale_arg(p_args, m.netuid_arg)),
    state.scale_hash(state.scale_arg(p_args, m.item_arg)),
    state.scale_int(state.scale_arg(p_args, m.item_arg)),
    state.scale_int(state.scale_arg(p_args, m.amount_arg)),
    p_args,
    CASE WHEN m.family IN ('identity', 'multisig', 'limit_order') AND p_extrinsic IS NOT NULL THEN (
      SELECT CASE m.family
        WHEN 'identity' THEN state.identity_detail(x.args)
        WHEN 'multisig' THEN state.multisig_detail(x.args)
        ELSE state.limit_order_detail(x.args)
      END
      FROM chain.extrinsics x
      WHERE x.network_id = p_network AND x.block_number = p_block AND x.extrinsic_index = p_extrinsic)
    END
$$;

-- The limit order events derived before this file: an order event's row
-- (one that names an order) whose extrinsic is held.
UPDATE state.relation_events r
SET detail = state.limit_order_detail(x.args)
FROM chain.extrinsics x
WHERE r.family = 'limit_order' AND r.detail IS NULL
  AND r.item_hash IS NOT NULL AND r.extrinsic_index IS NOT NULL
  AND x.network_id = r.network_id AND x.block_number = r.block_number
  AND x.extrinsic_index = r.extrinsic_index;
