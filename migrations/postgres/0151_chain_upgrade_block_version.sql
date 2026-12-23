-- One meaning for chain.blocks.spec_version: the runtime that executed the
-- block, which is also the one its calls and events decode with.
--
-- A runtime upgrade is applied inside a block, so that block is executed by the
-- old runtime and leaves the new one in its state: asked for its version at that
-- block, a node answers with the new one. 188 of finney's 198 upgrades are held
-- under the version that executed them. The live producer asked the node, and
-- held the rest under the new one, 498 to 602; 0141 did so for 509 on purpose.
-- This is the correction for both, and 0141's exception in the writer goes.
--
-- A block is corrected only where it holds the event that sets the code and
-- stands under another version than the block before it. A producer that asks the
-- node again would undo this, so it must run no longer. The range begins below
-- the first of them: an upgrade above 602 that such a producer wrote before it
-- was replaced is corrected too.
SET LOCAL lock_timeout = '2s';
-- A generic plan of the loop's update would lock every chunk of chain.events
-- (migration 0099).
SET LOCAL plan_cache_mode = force_custom_plan;

-- One block at a time, each read by its own number: joined to the events, the
-- whole range's would be read for their kind, which no index of a compressed
-- chunk holds.
DO $$
DECLARE
  upgrade record;
BEGIN
  FOR upgrade IN
    SELECT b.block_number, before.spec_version AS executed_with
    FROM chain.blocks b
    JOIN chain.blocks before ON before.network_id = b.network_id AND before.block_number = b.block_number - 1
    WHERE b.network_id = 'finney' AND b.block_number > 9600000
      AND before.block_number >= 9600000 AND before.spec_version < b.spec_version
  LOOP
    UPDATE chain.blocks SET spec_version = upgrade.executed_with
    WHERE network_id = 'finney' AND block_number = upgrade.block_number
      AND EXISTS (SELECT FROM chain.events e JOIN chain.event_kinds k ON k.kind = e.kind
        WHERE e.network_id = 'finney' AND e.block_number = upgrade.block_number
          AND k.pallet = 'System' AND k.name = 'CodeUpdated');
  END LOOP;
END $$;

-- The metadata of those versions was stored at the block that is now the old
-- version's last. No read takes it any more (src/chain-core-runtime-metadata.ts),
-- and nothing would delete it: the producer stores it again at the block after.
DELETE FROM chain.runtime_metadata r
USING chain.blocks b
WHERE b.network_id = r.network_id AND b.block_number = r.block_number AND b.spec_version <> r.spec_version;
