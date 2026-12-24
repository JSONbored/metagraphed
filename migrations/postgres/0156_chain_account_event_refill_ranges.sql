-- The account event refill (0150) in several ranges at once.
--
-- One process refills some 30,000 to 45,000 blocks a minute, and what bounds it
-- is that process alone: each slice unpacks and rewrites the rows of its own
-- blocks. So the refill's record becomes one row a range, and as many jobs may
-- run beside each other as the database has workers for: each slice takes the
-- highest range no other slice holds, and the job's procedure is unchanged.
--
-- Ranges are cut at chunk boundaries, so no two slices ever write the same
-- chunk, and a chunk goes back to the columnstore once its range has passed it.
--
-- The function's reads, checks and rows are 0150's, with 0155's setting. What
-- differs is what two slices at once need:
-- - it reads and moves on its own range's row;
-- - it locks the no-subnet totals it takes rows from before it reads them;
-- - it counts the stakes with no coldkey last, in the order of their calls.

-- Putting a chunk back holds this table's read lock for up to half a minute.
SET LOCAL lock_timeout = '90s';

ALTER TABLE chain.account_event_refill DROP CONSTRAINT account_event_refill_pkey;
ALTER TABLE chain.account_event_refill ADD PRIMARY KEY (network_id, first_block);

CREATE OR REPLACE FUNCTION chain.fill_account_event_refill(blocks integer DEFAULT 250) RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, chain, state
SET plan_cache_mode = force_custom_plan
SET lock_timeout = '2s'
SET timescaledb.max_tuples_decompressed_per_dml_transaction = 0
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
  ORDER BY r.network_id, r.first_block DESC LIMIT 1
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
    WHERE network_id = f.network_id AND first_block = f.first_block RETURNING * INTO f;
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
    -- Two ranges meet inside a day, so another slice may be taking rows from
    -- the same total. Locked first, in key order, so that the statement after
    -- reads what that slice left, never what it began with.
    PERFORM FROM chain.account_event_rollups r
    WHERE r.network_id = f.network_id AND r.netuid = -1
      AND (r.account, r.side, r.day, r.kind) IN (
        SELECT p.account, p.side, (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date, m.kind
        FROM unnest(moved) m
        JOIN chain.blocks b ON b.network_id = m.network_id AND b.block_number = m.block_number
        CROSS JOIN LATERAL (VALUES
          (m.coldkey, CASE WHEN m.hotkey = m.coldkey THEN 3 ELSE 1 END),
          (CASE WHEN m.hotkey IS DISTINCT FROM m.coldkey THEN m.hotkey END, 2)) AS p(account, side)
        WHERE p.account IS NOT NULL)
    ORDER BY r.account, r.side, r.day, r.kind
    FOR UPDATE;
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

  -- After the slice's own work: its row is every range's, and its lock lasts to
  -- the commit.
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
    ORDER BY 2
    ON CONFLICT (network_id, call) DO UPDATE SET events = u.events + excluded.events;
  END IF;

  UPDATE chain.account_event_refill SET pending_through = low - 1, added = added + n_added,
    no_coldkey = no_coldkey + n_no_coldkey, attributed = attributed + cardinality(moved), unread = unread + n_unread
  WHERE network_id = f.network_id AND first_block = f.first_block;
  RETURN true;
END $$;

-- Cuts what is left of every range at each multiple of `step` blocks, and
-- returns how many ranges it added. The highest piece keeps the counts so far.
CREATE FUNCTION chain.split_account_event_refill(step bigint) RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, chain
AS $$
DECLARE
  f chain.account_event_refill;
  cut bigint;
  pieces integer;
  added_ranges integer := 0;
BEGIN
  FOR f IN SELECT * FROM chain.account_event_refill r WHERE r.pending_through >= r.first_block
    ORDER BY r.network_id, r.first_block FOR UPDATE
  LOOP
    cut := f.pending_through - f.pending_through % step;
    CONTINUE WHEN cut <= f.first_block;
    UPDATE chain.account_event_refill SET first_block = cut
    WHERE network_id = f.network_id AND first_block = f.first_block;
    INSERT INTO chain.account_event_refill (network_id, first_block, last_block, pending_through)
    SELECT f.network_id, greatest(s, f.first_block), s + step - 1, s + step - 1
    FROM generate_series(f.first_block - f.first_block % step, cut - step, step) s;
    GET DIAGNOSTICS pieces = ROW_COUNT;
    added_ranges := added_ranges + pieces;
  END LOOP;
  RETURN added_ranges;
END $$;
REVOKE ALL ON FUNCTION chain.split_account_event_refill(bigint) FROM PUBLIC;

-- Ten chunks of 50,400 blocks a range. A refill that has not set its range yet
-- stays whole.
SELECT chain.split_account_event_refill(504000);
