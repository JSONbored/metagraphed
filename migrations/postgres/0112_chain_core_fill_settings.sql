-- The 0099 settings for the chain core's functions that came after it.
--
-- 0099 planned every fill and every insert trigger's derivations with the
-- call's own values (plan_cache_mode = force_custom_plan), and bounded a
-- fill's lock waits at 2 s, so a writer never queues behind the compress
-- job's AccessExclusiveLock on a chunk: a generic plan over a parameter range
-- locks every chunk it could read, the one being compressed among them. The
-- fills 0105, 0109 and 0110 added (and state.fill_relations, 0095, which
-- 0099 left to state.derive_relations) carry neither setting, and their
-- triggers read the fill's slice inline, with no bound at all: a re-posted
-- batch whose slice met a chunk being compressed waited out the job.
--
-- Here:
-- - every fill function takes both of 0099's settings, as 0099's and 0100's
--   do;
-- - every function an insert into chain.extrinsics, chain.events or
--   chain.account_events triggers plans each call with its own values;
-- - the three triggers that read a fill slice inline (0105, 0109, 0110)
--   bound that slice's block, and only it, at 2 s. Not the whole function:
--   a trigger also waits on the fill record (FOR SHARE) and on span rows
--   other writers hold, waits that are the writers' own ordering and end
--   when the other transaction does, and a function-wide 2 s would turn each
--   into a failed insert. Inside the block a held chunk fails the block,
--   whose subtransaction undoes the bound with it, and the statement's own
--   rows are upserted again without the slice, as any failed slice is.
--   Their definitions are otherwise 0105's, 0109's and 0110's, unchanged.
--
-- 0111 defines no function. Each statement changes a function's definition
-- or settings in place, keeping its owner and grants: no table, row or grant
-- changes, and the file runs in one transaction.
SET LOCAL lock_timeout = '10s';

-- The fills: each slice planned over its own blocks, and given up (to be
-- retried) rather than waited out when a chunk it reads is held.
ALTER FUNCTION chain.fill_transfer_pairs()
  SET plan_cache_mode = force_custom_plan SET lock_timeout = '2s';
ALTER FUNCTION chain.fill_subnet_events()
  SET plan_cache_mode = force_custom_plan SET lock_timeout = '2s';
ALTER FUNCTION chain.fill_stake_nominators()
  SET plan_cache_mode = force_custom_plan SET lock_timeout = '2s';
ALTER FUNCTION state.fill_relations()
  SET plan_cache_mode = force_custom_plan SET lock_timeout = '2s';

-- The insert triggers whose fill is a function call: planned per call.
ALTER FUNCTION chain.index_extrinsics() SET plan_cache_mode = force_custom_plan;
ALTER FUNCTION chain.index_account_events() SET plan_cache_mode = force_custom_plan;
ALTER FUNCTION chain.roll_up_account_events() SET plan_cache_mode = force_custom_plan;
ALTER FUNCTION chain.index_weight_sets() SET plan_cache_mode = force_custom_plan;
ALTER FUNCTION state.derive_relation_events() SET plan_cache_mode = force_custom_plan;
ALTER FUNCTION chain.index_subnet_owner_changes() SET plan_cache_mode = force_custom_plan;

-- The insert triggers that read a fill slice inline: planned per call, and
-- the slice's block bounded at 2 s.
CREATE OR REPLACE FUNCTION chain.index_transfer_pairs() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain, pg_temp
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  tk smallint[];
  claimed chain.transfer_pair_fill;
  low bigint;
  prior text;
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to count. When this statement has one, the
  -- network's record is held FOR SHARE until commit, so no slice passes the
  -- row unseen, and a slice already running is waited for and read where it
  -- stopped. pending_through only falls, so a row outside the range now stays
  -- outside it.
  PERFORM FROM chain.transfer_pair_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;

  tk := chain.transfer_kinds();
  -- The writer's share of the fill: the next slice, if no other transaction
  -- holds the record (never waited for).
  SELECT * INTO claimed FROM chain.transfer_pair_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF FOUND THEN
    low := greatest(claimed.first_block, claimed.pending_through - 249);
  END IF;

  -- This statement's own rows and the slice's, in ONE upsert ordered by the
  -- key, so every span row this transaction locks is locked in the key's
  -- order: two writers whose keys overlap queue on the first they share and
  -- never cycle, whatever order their blocks arrived in (the chain core runs
  -- the head, the re-post and two backfill writes at once). A slice that
  -- reaches a row this statement left to it counts that row from the table.
  -- The slice is the fill's background work: if the upsert fails with it,
  -- the statement's own rows are kept alone, and the insert lands.
  BEGIN
    -- 0099's bound on a fill slice, for this block alone: a lock it waits
    -- for past 2 s (a chunk being compressed, a span row another writer
    -- holds) fails the block, and the statement's own rows are upserted
    -- again below, waiting as long as they must. Undone with the block.
    IF low IS NOT NULL THEN
      prior := pg_catalog.current_setting('lock_timeout');
      PERFORM pg_catalog.set_config('lock_timeout', '2s', true);
    END IF;
    INSERT INTO chain.transfer_pair_spans AS s
      (network_id, span, sender, recipient, valued, transfers, amount_rao, first_block, last_block)
    SELECT r.network_id, (r.block_number / 1000)::integer, r.hotkey, r.coldkey,
      COALESCE(r.amount_rao >= 0, false), count(*), sum(r.amount_rao), min(r.block_number), max(r.block_number)
    FROM (
      SELECT i.network_id, i.block_number, i.hotkey, i.coldkey, i.amount_rao
      FROM inserted i
      WHERE i.kind = ANY(tk)
        AND NOT EXISTS (SELECT FROM chain.transfer_pair_fill p WHERE p.network_id = i.network_id
          AND i.block_number BETWEEN p.first_block AND p.pending_through)
      UNION ALL
      SELECT e.network_id, e.block_number, e.hotkey, e.coldkey, e.amount_rao
      FROM chain.account_events e
      WHERE low IS NOT NULL AND e.network_id = claimed.network_id
        AND e.block_number BETWEEN low AND claimed.pending_through AND e.kind = ANY(tk)
    ) r
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY 1, 2, 3, 4, 5
    ON CONFLICT ON CONSTRAINT transfer_pair_spans_key DO UPDATE SET
      transfers = s.transfers + excluded.transfers,
      amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
        WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
      first_block = least(s.first_block, excluded.first_block),
      last_block = greatest(s.last_block, excluded.last_block);
    IF low IS NOT NULL THEN
      UPDATE chain.transfer_pair_fill SET pending_through = low - 1 WHERE network_id = claimed.network_id;
    END IF;
    IF low IS NOT NULL THEN
      PERFORM pg_catalog.set_config('lock_timeout', prior, true);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    IF low IS NULL THEN
      RAISE;
    END IF;
    RAISE WARNING 'chain.index_transfer_pairs: the fill slice failed: % (%)', SQLERRM, SQLSTATE;
    INSERT INTO chain.transfer_pair_spans AS s
      (network_id, span, sender, recipient, valued, transfers, amount_rao, first_block, last_block)
    SELECT i.network_id, (i.block_number / 1000)::integer, i.hotkey, i.coldkey,
      COALESCE(i.amount_rao >= 0, false), count(*), sum(i.amount_rao), min(i.block_number), max(i.block_number)
    FROM inserted i
    WHERE i.kind = ANY(tk)
      AND NOT EXISTS (SELECT FROM chain.transfer_pair_fill p WHERE p.network_id = i.network_id
        AND i.block_number BETWEEN p.first_block AND p.pending_through)
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY 1, 2, 3, 4, 5
    ON CONFLICT ON CONSTRAINT transfer_pair_spans_key DO UPDATE SET
      transfers = s.transfers + excluded.transfers,
      amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
        WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
      first_block = least(s.first_block, excluded.first_block),
      last_block = greatest(s.last_block, excluded.last_block);
  END;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION chain.index_subnet_events() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain, pg_temp
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  claimed chain.subnet_event_fill;
  low bigint;
  prior text;
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to count. When this statement has one, the
  -- network's record is held FOR SHARE until commit, so no slice passes the
  -- row unseen, and a slice already running is waited for and read where it
  -- stopped. pending_through only falls, so a row outside the range now stays
  -- outside it.
  PERFORM FROM chain.subnet_event_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;

  -- The writer's share of the fill: the next slice, if no other transaction
  -- holds the record (never waited for).
  SELECT * INTO claimed FROM chain.subnet_event_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF FOUND THEN
    low := greatest(claimed.first_block, claimed.pending_through - 249);
  END IF;

  -- This statement's own rows and the slice's, in ONE upsert a table, each
  -- ordered by its key and the spans' before the participants', so every row
  -- this transaction locks is locked in one order (0105). The slice is the
  -- fill's background work: if an upsert fails with it, the statement's own
  -- rows are kept alone, and the insert lands.
  BEGIN
    -- 0099's bound on a fill slice, for this block alone: a lock it waits
    -- for past 2 s (a chunk being compressed, a span row another writer
    -- holds) fails the block, and the statement's own rows are upserted
    -- again below, waiting as long as they must. Undone with the block.
    IF low IS NOT NULL THEN
      prior := pg_catalog.current_setting('lock_timeout');
      PERFORM pg_catalog.set_config('lock_timeout', '2s', true);
    END IF;
    INSERT INTO chain.subnet_event_spans AS s
          (network_id, netuid, span, kind, events, amount_rao, alpha_rao, first_block, last_block)
        SELECT r.network_id, r.netuid, (r.block_number / 1000)::integer, r.kind, count(*),
          sum(r.amount_rao), sum(r.alpha_rao), min(r.block_number), max(r.block_number)
        FROM (SELECT i.network_id, i.block_number, i.kind, i.netuid, i.hotkey, i.coldkey, i.uid,
            i.amount_rao, i.alpha_rao
          FROM inserted i
          WHERE i.netuid IS NOT NULL
            AND NOT EXISTS (SELECT FROM chain.subnet_event_fill p WHERE p.network_id = i.network_id
              AND i.block_number BETWEEN p.first_block AND p.pending_through)
          UNION ALL
          SELECT e.network_id, e.block_number, e.kind, e.netuid, e.hotkey, e.coldkey, e.uid,
            e.amount_rao, e.alpha_rao
          FROM chain.account_events e
          WHERE low IS NOT NULL AND e.network_id = claimed.network_id
            AND e.block_number BETWEEN low AND claimed.pending_through AND e.netuid IS NOT NULL) r
        GROUP BY 1, 2, 3, 4
        ORDER BY 1, 2, 3, 4
        ON CONFLICT (network_id, netuid, span, kind) DO UPDATE SET
          events = s.events + excluded.events,
          amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
            WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
          alpha_rao = CASE WHEN s.alpha_rao IS NULL THEN excluded.alpha_rao
            WHEN excluded.alpha_rao IS NULL THEN s.alpha_rao ELSE s.alpha_rao + excluded.alpha_rao END,
          first_block = least(s.first_block, excluded.first_block),
          last_block = greatest(s.last_block, excluded.last_block);
    INSERT INTO chain.subnet_event_actors AS a (network_id, netuid, kind, role, actor, last_block)
        SELECT r.network_id, r.netuid, r.kind, p.role, p.actor, max(r.block_number)
        FROM (SELECT i.network_id, i.block_number, i.kind, i.netuid, i.hotkey, i.coldkey, i.uid,
            i.amount_rao, i.alpha_rao
          FROM inserted i
          WHERE i.netuid IS NOT NULL
            AND NOT EXISTS (SELECT FROM chain.subnet_event_fill p WHERE p.network_id = i.network_id
              AND i.block_number BETWEEN p.first_block AND p.pending_through)
          UNION ALL
          SELECT e.network_id, e.block_number, e.kind, e.netuid, e.hotkey, e.coldkey, e.uid,
            e.amount_rao, e.alpha_rao
          FROM chain.account_events e
          WHERE low IS NOT NULL AND e.network_id = claimed.network_id
            AND e.block_number BETWEEN low AND claimed.pending_through AND e.netuid IS NOT NULL) r
        CROSS JOIN LATERAL (
          SELECT 1::smallint AS role, r.hotkey AS actor WHERE r.hotkey IS NOT NULL
          UNION ALL SELECT 2::smallint, r.uid::bigint WHERE r.hotkey IS NULL AND r.uid IS NOT NULL
          UNION ALL SELECT 3::smallint, r.coldkey WHERE r.coldkey IS NOT NULL) p
        GROUP BY 1, 2, 3, 4, 5
        ORDER BY 1, 2, 3, 4, 5
        ON CONFLICT (network_id, netuid, kind, role, actor) DO UPDATE SET
          last_block = excluded.last_block
        WHERE excluded.last_block > a.last_block;
    IF low IS NOT NULL THEN
      UPDATE chain.subnet_event_fill SET pending_through = low - 1 WHERE network_id = claimed.network_id;
    END IF;
    IF low IS NOT NULL THEN
      PERFORM pg_catalog.set_config('lock_timeout', prior, true);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    IF low IS NULL THEN
      RAISE;
    END IF;
    RAISE WARNING 'chain.index_subnet_events: the fill slice failed: % (%)', SQLERRM, SQLSTATE;
    INSERT INTO chain.subnet_event_spans AS s
          (network_id, netuid, span, kind, events, amount_rao, alpha_rao, first_block, last_block)
        SELECT r.network_id, r.netuid, (r.block_number / 1000)::integer, r.kind, count(*),
          sum(r.amount_rao), sum(r.alpha_rao), min(r.block_number), max(r.block_number)
        FROM (SELECT i.network_id, i.block_number, i.kind, i.netuid, i.hotkey, i.coldkey, i.uid,
            i.amount_rao, i.alpha_rao
          FROM inserted i
          WHERE i.netuid IS NOT NULL
            AND NOT EXISTS (SELECT FROM chain.subnet_event_fill p WHERE p.network_id = i.network_id
              AND i.block_number BETWEEN p.first_block AND p.pending_through)) r
        GROUP BY 1, 2, 3, 4
        ORDER BY 1, 2, 3, 4
        ON CONFLICT (network_id, netuid, span, kind) DO UPDATE SET
          events = s.events + excluded.events,
          amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
            WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
          alpha_rao = CASE WHEN s.alpha_rao IS NULL THEN excluded.alpha_rao
            WHEN excluded.alpha_rao IS NULL THEN s.alpha_rao ELSE s.alpha_rao + excluded.alpha_rao END,
          first_block = least(s.first_block, excluded.first_block),
          last_block = greatest(s.last_block, excluded.last_block);
    INSERT INTO chain.subnet_event_actors AS a (network_id, netuid, kind, role, actor, last_block)
        SELECT r.network_id, r.netuid, r.kind, p.role, p.actor, max(r.block_number)
        FROM (SELECT i.network_id, i.block_number, i.kind, i.netuid, i.hotkey, i.coldkey, i.uid,
            i.amount_rao, i.alpha_rao
          FROM inserted i
          WHERE i.netuid IS NOT NULL
            AND NOT EXISTS (SELECT FROM chain.subnet_event_fill p WHERE p.network_id = i.network_id
              AND i.block_number BETWEEN p.first_block AND p.pending_through)) r
        CROSS JOIN LATERAL (
          SELECT 1::smallint AS role, r.hotkey AS actor WHERE r.hotkey IS NOT NULL
          UNION ALL SELECT 2::smallint, r.uid::bigint WHERE r.hotkey IS NULL AND r.uid IS NOT NULL
          UNION ALL SELECT 3::smallint, r.coldkey WHERE r.coldkey IS NOT NULL) p
        GROUP BY 1, 2, 3, 4, 5
        ORDER BY 1, 2, 3, 4, 5
        ON CONFLICT (network_id, netuid, kind, role, actor) DO UPDATE SET
          last_block = excluded.last_block
        WHERE excluded.last_block > a.last_block;
  END;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION chain.index_stake_nominators() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain, pg_temp
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  sk smallint[];
  claimed chain.stake_nominator_fill;
  low bigint;
  prior text;
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to count. When this statement has one, the
  -- network's record is held FOR SHARE until commit, so no slice passes the
  -- row unseen, and a slice already running is waited for and read where it
  -- stopped. pending_through only falls, so a row outside the range now stays
  -- outside it.
  PERFORM FROM chain.stake_nominator_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;

  sk := chain.stake_kinds();
  -- The writer's share of the fill: the next slice, if no other transaction
  -- holds the record (never waited for).
  SELECT * INTO claimed FROM chain.stake_nominator_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF FOUND THEN
    low := greatest(claimed.first_block, claimed.pending_through - 249);
  END IF;

  -- This statement's own rows and the slice's, in ONE upsert ordered by the
  -- key, so every span row this transaction locks is locked in the key's
  -- order (0105). The slice is the fill's background work: if the upsert
  -- fails with it, the statement's own rows are kept alone, and the insert
  -- lands.
  BEGIN
    -- 0099's bound on a fill slice, for this block alone: a lock it waits
    -- for past 2 s (a chunk being compressed, a span row another writer
    -- holds) fails the block, and the statement's own rows are upserted
    -- again below, waiting as long as they must. Undone with the block.
    IF low IS NOT NULL THEN
      prior := pg_catalog.current_setting('lock_timeout');
      PERFORM pg_catalog.set_config('lock_timeout', '2s', true);
    END IF;
    INSERT INTO chain.stake_nominator_spans AS s
      (network_id, hotkey, span, coldkey, kind, events, amount_rao, first_block, last_block)
    SELECT r.network_id, r.hotkey, (r.block_number / 1000)::integer, r.coldkey, r.kind,
      count(*), sum(r.amount_rao), min(r.block_number), max(r.block_number)
    FROM (
      SELECT i.network_id, i.block_number, i.hotkey, i.coldkey, i.kind, i.amount_rao
      FROM inserted i
      WHERE i.kind = ANY(sk) AND i.hotkey IS NOT NULL
        AND NOT EXISTS (SELECT FROM chain.stake_nominator_fill p WHERE p.network_id = i.network_id
          AND i.block_number BETWEEN p.first_block AND p.pending_through)
      UNION ALL
      SELECT e.network_id, e.block_number, e.hotkey, e.coldkey, e.kind, e.amount_rao
      FROM chain.account_events e
      WHERE low IS NOT NULL AND e.network_id = claimed.network_id
        AND e.block_number BETWEEN low AND claimed.pending_through
        AND e.kind = ANY(sk) AND e.hotkey IS NOT NULL
    ) r
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY 1, 2, 3, 4, 5
    ON CONFLICT ON CONSTRAINT stake_nominator_spans_key DO UPDATE SET
      events = s.events + excluded.events,
      amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
        WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
      first_block = least(s.first_block, excluded.first_block),
      last_block = greatest(s.last_block, excluded.last_block);
    IF low IS NOT NULL THEN
      UPDATE chain.stake_nominator_fill SET pending_through = low - 1 WHERE network_id = claimed.network_id;
    END IF;
    IF low IS NOT NULL THEN
      PERFORM pg_catalog.set_config('lock_timeout', prior, true);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    IF low IS NULL THEN
      RAISE;
    END IF;
    RAISE WARNING 'chain.index_stake_nominators: the fill slice failed: % (%)', SQLERRM, SQLSTATE;
    INSERT INTO chain.stake_nominator_spans AS s
      (network_id, hotkey, span, coldkey, kind, events, amount_rao, first_block, last_block)
    SELECT i.network_id, i.hotkey, (i.block_number / 1000)::integer, i.coldkey, i.kind,
      count(*), sum(i.amount_rao), min(i.block_number), max(i.block_number)
    FROM inserted i
    WHERE i.kind = ANY(sk) AND i.hotkey IS NOT NULL
      AND NOT EXISTS (SELECT FROM chain.stake_nominator_fill p WHERE p.network_id = i.network_id
        AND i.block_number BETWEEN p.first_block AND p.pending_through)
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY 1, 2, 3, 4, 5
    ON CONFLICT ON CONSTRAINT stake_nominator_spans_key DO UPDATE SET
      events = s.events + excluded.events,
      amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
        WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
      first_block = least(s.first_block, excluded.first_block),
      last_block = greatest(s.last_block, excluded.last_block);
  END;
  RETURN NULL;
END $$;
