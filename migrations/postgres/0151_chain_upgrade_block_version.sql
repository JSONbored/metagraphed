-- One meaning for chain.blocks.spec_version: the runtime that executed the
-- block, which is also the one its calls and events decode with.
--
-- A runtime upgrade is applied inside a block, so that block is executed by the
-- old runtime and leaves the new one in its state: asked for its version at that
-- block, a node answers with the new one. 188 of finney's 198 upgrades are held
-- under the version that executed them. The live producer asked the node, and
-- held these ten under the new one; 0141 did so for 509 on purpose. This
-- corrects the ten, and 0141's exception in the writer goes.
--
-- These ten and no other, each only while it is held as named here and the
-- block before it as the version that executed it. A producer that asks the node
-- again would undo this, so it must run no longer.
--
-- `held` is what each was before. To undo it, set spec_version back to that; no
-- other column of any row changes, since the events and calls were decoded with
-- the version that executed them already. The metadata rows removed below are
-- the chain's own answer at these blocks and can be read from it again.
SET LOCAL lock_timeout = '2s';

UPDATE chain.blocks b SET spec_version = c.executed
FROM (VALUES
  (9638795, 498, 497),
  (9679903, 499, 498),
  (9695241, 502, 501),
  (9729425, 506, 502),
  (9730747, 507, 506),
  (9737440, 508, 507),
  (9750433, 509, 508),
  (9751811, 600, 509),
  (9773892, 601, 600),
  (9781144, 602, 601)
) AS c(block_number, held, executed)
JOIN chain.blocks before ON before.network_id = 'finney' AND before.block_number = c.block_number - 1
WHERE b.network_id = 'finney' AND b.block_number = c.block_number
  AND b.spec_version = c.held AND before.spec_version = c.executed;

-- Each of those versions' metadata was stored at the block that is now the old
-- version's last. No read takes it any more (src/chain-core-runtime-metadata.ts),
-- and nothing would delete it: the producer stores it again at the block after.
DELETE FROM chain.runtime_metadata r
USING chain.blocks b
WHERE r.network_id = 'finney' AND b.network_id = r.network_id AND b.block_number = r.block_number
  AND b.spec_version <> r.spec_version
  AND r.block_number IN (9638795, 9679903, 9695241, 9729425, 9730747, 9737440, 9750433, 9751811, 9773892, 9781144);
