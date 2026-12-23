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
-- The five subnets that were there before the chain first wrote the item
-- (0, 1, 3, 11 and 21) held 0 for it, so their registrations carried no block
-- at all. Each began at the first block the history walk saw it at.
--
-- Only those five netuids change, and only these two columns: each row keeps
-- its owner, token and block range. A second run changes nothing.
SET LOCAL lock_timeout = '10s';

-- The evidence, read before anything is locked or changed: the events of the
-- blocks the stored rows name, one block at a time, and no range of them. A
-- rewrite this file corrects must have no NetworkAdded event at its block;
-- events that are not whole from the first block cannot say so, and nothing is
-- changed. Every other stored registration or end without its event is named
-- and left alone: a runtime migration can remove a subnet and say nothing.
-- Events that no stored row answers to are not looked for here.
DO $$
DECLARE
  rewrites integer;
  firsts integer;
  entry record;
  seen boolean;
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
  FOR entry IN
    WITH registrations AS (
      SELECT netuid, registered_at_block AS began,
        bool_or(valid_to IS NULL) AS live, max(valid_to) AS closed
      FROM state.subnets GROUP BY netuid, registered_at_block
    ), ends AS (
      SELECT *, lead(began) OVER (PARTITION BY netuid ORDER BY began) AS next
      FROM registrations
    )
    SELECT netuid, 'NetworkAdded' AS event, began AS block,
      (netuid, began) IN ((1, 1404225), (1, 1497824), (11, 1404224)) AS rewrite
    FROM ends WHERE began > 0
    UNION ALL
    -- One replaced by the next registration ended with that one's own event.
    -- The first NetworkRemoved of any stored end is at block 2,585,308, so
    -- earlier runtimes are taken to have emitted none.
    SELECT netuid, 'NetworkRemoved', closed, false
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
    IF entry.rewrite AND seen THEN
      RAISE EXCEPTION 'subnet % has a % event at block %; nothing is changed',
        entry.netuid, entry.event, entry.block
        USING ERRCODE = '55000';
    ELSIF NOT entry.rewrite AND NOT seen THEN
      RAISE NOTICE 'subnet %: no % event at block %; left as it is',
        entry.netuid, entry.event, entry.block;
    END IF;
  END LOOP;
END $$;

ALTER TABLE state.subnets
  ADD COLUMN chain_registered_at bigint
    CHECK (chain_registered_at >= 0 AND chain_registered_at <> registered_at_block);

UPDATE state.subnets s
SET registered_at_block = f.began, chain_registered_at = s.registered_at_block
FROM (
  SELECT netuid, min(valid_from) AS began FROM state.subnets
  WHERE netuid IN (0, 1, 3, 11, 21) AND registered_at_block = 0
  GROUP BY netuid
) f
WHERE s.netuid = f.netuid AND s.registered_at_block <> f.began
  AND (s.registered_at_block = 0
    OR (s.netuid, s.registered_at_block) IN ((1, 1404225), (1, 1497824), (11, 1404224)));
