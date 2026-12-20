-- Finney System.CodeUpdated (event 488) and the RuntimeEnvironmentUpdated
-- digest identify the upgrade block. state_getRuntimeVersion at this hash
-- returns 509; the parent state used to execute the block still reports 508.
-- Keep the execution records intact. The block timeline reports post-state.
SET LOCAL lock_timeout = '2s';

UPDATE chain.blocks
SET spec_version = 509
WHERE network_id = 'finney'
  AND block_number = 9750433
  AND block_hash = decode('bd9bc2228e256eec5071be3a1dc571fde49c36a173bfb426ed7c6421a68766bc', 'hex')
  AND spec_version = 508;
