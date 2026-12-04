-- Stake moved between coldkeys, and stake swapped between subnets, in the
-- relations feed: SubtensorModule.StakeTransferred and StakeSwapped as
-- relation kinds of a new family, `stake`.
--
-- StakeTransferred (transfer_stake) moves a coldkey's stake on one hotkey to
-- another coldkey: its account is the origin coldkey, its counterparty the
-- destination coldkey, its subnet the origin subnet. StakeSwapped
-- (swap_stake) moves a coldkey's stake on one hotkey from one subnet to
-- another: its account is the coldkey, its counterparty the hotkey (as a
-- Gamma deposit's is), its subnet the origin subnet. Both carry the
-- destination subnet and the amount in their arguments. Their fields arrive
-- as unnamed tuples, so each is read by position, in the order
-- src/chain-event-args.ts confirmed live:
--   StakeTransferred: origin_coldkey, destination_coldkey, hotkey,
--     origin_netuid, destination_netuid, amount
--   StakeSwapped: coldkey, hotkey, origin_netuid, destination_netuid, amount
--
-- 0095 derives a kind it knows as its events arrive, and its fill derived
-- only the kinds it knew. These two are frequent, so the events held before
-- this file are not derived by it, as 0115 derived Gamma's: a refill does
-- it, a slice per insert, as 0113's refill folds the weight sets.
--
-- Here:
-- - the family CHECK admits `stake`;
-- - the two kinds;
-- - state.relation_refill, one record per (network, family) a later file
--   adds kinds to, and state.fill_relation_refill, which derives the next
--   1,000 blocks below its pending_through of that family's kinds alone. A
--   slice reads the two kinds' rows through chain.events' kind index, not
--   every event of its blocks, so it is wider than the 250 blocks 0095's
--   fill derives of every kind. A slice that fails is a miss to retry, as a
--   fill's is: state.relation_misses derives every kind of its range again,
--   and a derived row is kept as it is.
-- - state.derive_relation_events is 0095's with the refill's slice after
--   the fill's, and keeps 0112's per-call plan. The trigger derives each
--   insert's own events of every kind, these two included, so the refill
--   needs no exclusion: an event derived twice is one row.
-- - state.relation_coverage keeps its columns and adds `refilling`, the
--   families whose refill has older blocks still to derive. `derived` stays
--   the claim for the families 0095 knew, so a reader of those is not held
--   by this refill; a reader of `stake` reads both.
SET LOCAL lock_timeout = '10s';

-- No event lands while the kinds and the trigger change: an insert already
-- running finishes first, and every later one derives the new kinds.
LOCK TABLE chain.events IN SHARE MODE;

ALTER TABLE state.relation_event_kinds DROP CONSTRAINT relation_event_kinds_family_check;
ALTER TABLE state.relation_event_kinds ADD CONSTRAINT relation_event_kinds_family_check
  CHECK (family IN ('identity', 'proxy', 'multisig', 'key_swap', 'evm', 'liquidity', 'limit_order', 'lease',
    'crowdloan', 'gamma', 'hashed_account', 'safe_mode', 'contract', 'stake'));

INSERT INTO state.relation_event_kinds
  (pallet, name, family, account_arg, counterparty_arg, netuid_arg, item_arg, amount_arg) VALUES
  ('SubtensorModule', 'StakeTransferred', 'stake', '0', '1', '3', NULL, '5'),
  ('SubtensorModule', 'StakeSwapped', 'stake', '0', '1', '2', NULL, '4')
ON CONFLICT DO NOTHING;

CREATE TABLE state.relation_refill (
  network_id text NOT NULL,
  family text COLLATE "C" NOT NULL,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  -- The refill has derived (pending_through, last_block]; it is done once
  -- this is below first_block.
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN first_block - 1 AND last_block),
  PRIMARY KEY (network_id, family)
);

-- One slice of a refill: the next 1,000 blocks below pending_through, the
-- events of its family's kinds there derived. Skipped rather than waited for
-- when another transaction holds the record, and a failure is a warning, as
-- 0095's fill: this is the writer's background work.
CREATE FUNCTION state.fill_relation_refill() RETURNS void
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
  low := greatest(f.first_block, f.pending_through - 999);
  BEGIN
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
REVOKE ALL ON FUNCTION state.fill_relation_refill() FROM PUBLIC;

-- 0095's trigger, with the refill's slice after the fill's.
CREATE OR REPLACE FUNCTION state.derive_relation_events() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, state, chain
SET plan_cache_mode = force_custom_plan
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
  PERFORM state.fill_relation_refill();
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION state.derive_relation_events() FROM PUBLIC;

-- Each network's held events, first block to newest, read under the lock
-- above: every event after them meets the new kinds in the trigger.
INSERT INTO state.relation_refill (network_id, family, first_block, last_block, pending_through)
SELECT n.network_id, 'stake', held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN LATERAL (SELECT
  (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL;

-- 0095's view, and the families still refilling.
CREATE OR REPLACE VIEW state.relation_coverage AS
SELECT c.network_id, c.complete_from, c.complete_through,
  NOT EXISTS (SELECT FROM state.relation_fill f
    WHERE f.network_id = c.network_id AND f.pending_through >= f.first_block)
  AND NOT EXISTS (SELECT FROM state.relation_misses m WHERE m.network_id = c.network_id) AS derived,
  ARRAY(SELECT r.family::text FROM state.relation_refill r
    WHERE r.network_id = c.network_id AND r.pending_through >= r.first_block
    ORDER BY r.family) AS refilling
FROM chain.coverage c
WHERE c.family = 'events';
