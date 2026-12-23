-- A runtime upgrade can rewrite SubtensorModule.NetworkRegisteredAt under a
-- subnet that never left the chain. state.subnets took each new value for a
-- new registration, so subnet 1 read as registered again at blocks 1,404,225
-- and 1,497,824 and subnet 11 at 1,404,224. The upgrade at block 1,404,224
-- moved both to the foundation's key and wrote those values; no NetworkAdded
-- or NetworkRemoved event names either subnet at any of the three.
--
-- registered_at_block is now the block a subnet's registration began at,
-- which is what every reader takes it for, and chain_registered_at is the
-- chain's own value where that differs. The writer tells the two apart from
-- here on (src/db/state-registrations.ts).
--
-- Five subnets were there before the chain kept the item (0, 1, 3, 11 and 21)
-- and held 0 for it, so their registrations carried no block at all. Three
-- were announced: subnet 1 at 172,898, subnet 11 at 518,104 and subnet 21 at
-- 806,187. Subnet 11 was removed at 518,144 and added again at 518,355, which
-- under one 0 read as one registration; it gets both. Two have no such event:
-- subnet 3 came with the chain, and root with the upgrade of block 1,404,224,
-- first there at the next block.
--
-- Only those five netuids change, and only these two columns. Each row keeps
-- its owner, token and block range, but for a row of subnet 11 that runs
-- across the 211 blocks it was gone: that one becomes the two it should have
-- been. A second run changes nothing.
SET LOCAL lock_timeout = '10s';

-- The evidence, read before anything is locked or changed: the events of the
-- blocks the stored rows and this file name, one block at a time, and no range
-- of them. A rewrite this file corrects must have no NetworkAdded event at its
-- block, and a start it takes from an event must have it; events that are not
-- whole from the first block cannot say so, and nothing is changed. Every other
-- stored registration or end without its event is named and left alone: a
-- runtime migration can remove a subnet and say nothing.
-- Events that no stored row answers to are not looked for here.
DO $$
DECLARE
  rewrites integer;
  firsts integer;
  entry record;
  seen boolean;
  first_seen bigint[];
BEGIN
  SELECT count(DISTINCT registered_at_block) FILTER (
      WHERE (netuid, registered_at_block) IN ((1, 1404225), (1, 1497824), (11, 1404224))),
    count(DISTINCT netuid) FILTER (
      WHERE netuid IN (0, 1, 3, 11, 21) AND registered_at_block = 0)
  INTO rewrites, firsts FROM state.subnets;
  -- A database without this history, or one already corrected.
  IF rewrites = 0 THEN
    RETURN;
  END IF;
  IF rewrites <> 3 OR firsts <> 5 THEN
    RAISE EXCEPTION 'state.subnets holds % of the 3 rewritten registrations and % of the 5 first ones; nothing is changed',
      rewrites, firsts
      USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM chain.coverage
    WHERE network_id = 'finney' AND family = 'events' AND complete_from <= 1
      AND complete_through >= (SELECT max(registered_at_block) FROM state.subnets)
  ) THEN
    RAISE EXCEPTION 'the chain core does not hold every event from the first block to the newest registration; nothing is changed'
      USING ERRCODE = '55000';
  END IF;
  -- The first block each of the five is held at must be the one written below.
  -- Subnet 11 must be held as leaving and coming back at the blocks its events
  -- name, or as one row across them.
  SELECT array_agg(began ORDER BY netuid) INTO first_seen FROM (
    SELECT netuid, min(valid_from) AS began FROM state.subnets
    WHERE netuid IN (0, 1, 3, 11, 21) GROUP BY netuid
  ) f;
  IF first_seen <> ARRAY[1404225, 172898, 0, 518104, 806187]::bigint[] THEN
    RAISE EXCEPTION 'subnets 0, 1, 3, 11 and 21 are first held at %, not where they began; nothing is changed', first_seen
      USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM state.subnets
    WHERE netuid = 11 AND valid_from < 518144 AND valid_to > 518355
  ) AND NOT EXISTS (
    SELECT 1 FROM state.subnets a JOIN state.subnets b ON b.netuid = a.netuid
    WHERE a.netuid = 11 AND a.valid_to = 518144 AND b.valid_from = 518355
  ) THEN
    RAISE EXCEPTION 'the rows of subnet 11 fit neither one registration nor two around block 518144; nothing is changed'
      USING ERRCODE = '55000';
  END IF;
  FOR entry IN
    WITH registrations AS (
      SELECT netuid, registered_at_block AS began,
        bool_or(valid_to IS NULL) AS live, max(valid_to) AS closed
      FROM state.subnets GROUP BY netuid, registered_at_block
    ), ends AS (
      SELECT *, lead(began) OVER (PARTITION BY netuid ORDER BY began) AS next
      FROM registrations
    )
    -- expected: whether the event must be there, or NULL to name its absence.
    SELECT netuid, 'NetworkAdded' AS event, began AS block,
      CASE WHEN (netuid, began) IN ((1, 1404225), (1, 1497824), (11, 1404224))
        THEN false END AS expected
    FROM ends WHERE began > 0
    UNION ALL
    VALUES (1, 'NetworkAdded', 172898, true), (11, 'NetworkAdded', 518104, true),
      (11, 'NetworkRemoved', 518144, true), (11, 'NetworkAdded', 518355, true),
      (21, 'NetworkAdded', 806187, true)
    UNION ALL
    -- One replaced by the next registration ended with that one's own event.
    -- The first replacement with a NetworkRemoved is at block 2,585,308, so
    -- earlier runtimes are taken to have emitted none for one.
    SELECT netuid, 'NetworkRemoved', closed, NULL
    FROM ends WHERE NOT live AND (next IS NULL OR closed < next)
    ORDER BY block, netuid
  LOOP
    -- One block at a time: the columnstore cannot seek an event by its kind.
    -- The netuid is wrapped or bare, by the runtime that wrote it.
    SELECT EXISTS (
      SELECT 1 FROM chain.events e JOIN chain.event_kinds k ON k.kind = e.kind
      WHERE e.network_id = 'finney' AND e.block_number = entry.block
        AND k.pallet = 'SubtensorModule' AND k.name = entry.event
        AND COALESCE(e.args -> 0 ->> 0, e.args ->> 0) = entry.netuid::text
    ) INTO seen;
    IF entry.expected <> seen THEN
      RAISE EXCEPTION 'subnet % has % % event at block %; nothing is changed',
        entry.netuid, CASE WHEN seen THEN 'a' ELSE 'no' END, entry.event, entry.block
        USING ERRCODE = '55000';
    ELSIF entry.expected IS NULL AND NOT seen THEN
      RAISE NOTICE 'subnet %: no % event at block %; left as it is',
        entry.netuid, entry.event, entry.block;
    END IF;
  END LOOP;
END $$;

ALTER TABLE state.subnets
  ADD COLUMN chain_registered_at bigint
    CHECK (chain_registered_at >= 0 AND chain_registered_at <> registered_at_block);

-- Subnet 11's row across the blocks it was gone, if the walk held one: the
-- second registration's first, then what is left of the first.
INSERT INTO state.subnets (netuid, valid_from, valid_to, registered_at_block,
  owner_hotkey, owner_coldkey, token_name, token_symbol)
SELECT netuid, 518355, valid_to, registered_at_block,
  owner_hotkey, owner_coldkey, token_name, token_symbol
FROM state.subnets
WHERE netuid = 11 AND registered_at_block = 0 AND valid_from < 518144 AND valid_to > 518355;
UPDATE state.subnets SET valid_to = 518144
WHERE netuid = 11 AND registered_at_block = 0 AND valid_from < 518144 AND valid_to > 518355;

-- Each row joins the newest of its netuid's starts at or before it.
WITH starts (netuid, began) AS (
  VALUES (0, 1404225::bigint), (1, 172898), (3, 0), (11, 518104), (11, 518355), (21, 806187)
), settled AS (
  SELECT s.netuid, s.valid_from, max(f.began) AS began
  FROM state.subnets s JOIN starts f ON f.netuid = s.netuid AND f.began <= s.valid_from
  WHERE s.registered_at_block = 0
    OR (s.netuid, s.registered_at_block) IN ((1, 1404225), (1, 1497824), (11, 1404224))
  GROUP BY s.netuid, s.valid_from
)
UPDATE state.subnets s
SET registered_at_block = f.began, chain_registered_at = s.registered_at_block
FROM settled f
WHERE s.netuid = f.netuid AND s.valid_from = f.valid_from AND s.registered_at_block <> f.began;
