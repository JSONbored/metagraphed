-- The chain core's SubnetOwnerChanged events, kept beside the columnstore
-- (ADR 0033).
--
-- The chain-ownership lane publishes every SubnetOwnerChanged event the chain
-- core holds whole (src/chain-core-ownership.ts). Read from chain.events by
-- the kind's id, that is one scan of every compressed batch of every chunk
-- from the events family's floor to the head, whatever the bloom(kind) sparse
-- index skips: the fleet's read ran in parallel into the 30 s statement
-- timeout on every tick from 2026-12-02, and the lane declined, leaving its
-- previous artifact. The read grows with the backfill toward genesis; the
-- stream does not (one event in the chain's whole history by 2026-08).
--
--   subnet_owner_changes      each SubnetOwnerChanged event: its key, kind
--                             and arguments, as the chain core holds them
--   subnet_owner_change_fill  the writer's fill of the rows held before this
--                             file, as 0092's weight_set_fill
--
-- So the lane's read is the stream's own rows, a primary-key range, at any
-- depth of history. The trigger, the fill and their coordination are 0092's:
-- one statement trigger on chain.events keeps the table from each insert's own
-- rows; the writer folds the rows held before this file a 250-block slice per
-- insert; a row inside the fill's pending range is the fill's to read, and the
-- trigger holds the fill's record FOR SHARE when its statement has one, so no
-- slice passes it unseen. A slice is planned with its own blocks and gives up
-- a chunk held for longer than 2 s (0099), and a failed slice is a warning,
-- repeated by the next insert, never the insert's failure. The reader uses the
-- table once the fill has passed its first block, and declines before.
--
-- Additive: two tables, three functions and a trigger; nothing the serving
-- image reads or writes changes. No foreign keys: every row comes from an
-- event that already references its network and kind.
SET LOCAL lock_timeout = '10s';

CREATE TABLE chain.subnet_owner_changes (
  network_id text NOT NULL,
  block_number bigint NOT NULL CHECK (block_number >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  kind smallint NOT NULL,
  args jsonb,
  PRIMARY KEY (network_id, block_number, event_index)
);

CREATE TABLE chain.subnet_owner_change_fill (
  network_id text PRIMARY KEY,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  -- The fill has read (pending_through, last_block]; it is done once this is
  -- below first_block.
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN first_block - 1 AND last_block)
);

-- The SubnetOwnerChanged kind, or NULL before the chain core has seen one.
-- Another pallet's event of the same name is not the stream.
CREATE FUNCTION chain.subnet_owner_change_kind() RETURNS smallint
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, chain
RETURN (SELECT kind FROM chain.event_kinds WHERE pallet = 'SubtensorModule' AND name = 'SubnetOwnerChanged');

-- One slice of the fill: the next 250 blocks below pending_through, read from
-- the table, in a subtransaction. A network whose record another transaction
-- holds is skipped, never waited for, and a failure is a warning that leaves
-- pending_through where it was: the fill is the writer's background work, and
-- the insert it rides on must land whatever becomes of it.
CREATE FUNCTION chain.fill_subnet_owner_changes() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, chain
SET plan_cache_mode = force_custom_plan
SET lock_timeout = '2s'
AS $$
DECLARE
  f chain.subnet_owner_change_fill;
  low bigint;
  owner_kind smallint;
BEGIN
  SELECT * INTO f FROM chain.subnet_owner_change_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  low := greatest(f.first_block, f.pending_through - 249);
  owner_kind := chain.subnet_owner_change_kind();
  IF owner_kind IS NOT NULL THEN
    INSERT INTO chain.subnet_owner_changes (network_id, block_number, event_index, kind, args)
    SELECT e.network_id, e.block_number, e.event_index, e.kind, e.args
    FROM chain.events e
    WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through AND e.kind = owner_kind
    ORDER BY 1, 2, 3
    ON CONFLICT DO NOTHING;
  END IF;
  UPDATE chain.subnet_owner_change_fill SET pending_through = low - 1 WHERE network_id = f.network_id;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chain.fill_subnet_owner_changes: % (%)', SQLERRM, SQLSTATE;
END $$;
REVOKE ALL ON FUNCTION chain.fill_subnet_owner_changes() FROM PUBLIC;

CREATE FUNCTION chain.index_subnet_owner_changes() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain
AS $$
DECLARE
  owner_kind smallint;
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to read. When this statement has one, the
  -- network's record is held FOR SHARE until commit, so no slice passes the
  -- row unseen, and a slice already running is waited for and read where it
  -- stopped. pending_through only falls, so a row outside the range now stays
  -- outside it.
  PERFORM FROM chain.subnet_owner_change_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;

  owner_kind := chain.subnet_owner_change_kind();
  IF owner_kind IS NOT NULL THEN
    INSERT INTO chain.subnet_owner_changes (network_id, block_number, event_index, kind, args)
    SELECT i.network_id, i.block_number, i.event_index, i.kind, i.args
    FROM inserted i
    WHERE i.kind = owner_kind
      AND NOT EXISTS (SELECT FROM chain.subnet_owner_change_fill f WHERE f.network_id = i.network_id
        AND i.block_number BETWEEN f.first_block AND f.pending_through)
    ORDER BY 1, 2, 3
    ON CONFLICT DO NOTHING;
  END IF;

  -- The writer's share of the fill, after its own rows: a slice that reaches
  -- a row this statement left to it reads that row from the table.
  PERFORM chain.fill_subnet_owner_changes();
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chain.index_subnet_owner_changes() FROM PUBLIC;

-- Created before the fill's record is read, so a writer that held the table
-- when this file began has committed by then: its rows are in the range the
-- record names, and every later insert meets the trigger.
CREATE TRIGGER index_subnet_owner_changes AFTER INSERT ON chain.events
REFERENCING NEW TABLE AS inserted
FOR EACH STATEMENT EXECUTE FUNCTION chain.index_subnet_owner_changes();

INSERT INTO chain.subnet_owner_change_fill (network_id, first_block, last_block, pending_through)
SELECT n.network_id, held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN LATERAL (SELECT
  (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL;
