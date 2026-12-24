-- Keep SubtensorModule.Burn over the chain's whole u64 range (issue #14547).
-- At finalized block 4,258,440 netuid 28 holds u64::MAX. The old signed-63-bit
-- amount contract and PostgreSQL bigints refused that real value. numeric(20,0)
-- holds every u64 exactly; all existing non-negative checks stay in place.
SET LOCAL lock_timeout = '10s';

ALTER TABLE state.metagraph_epochs
  ALTER COLUMN burn TYPE numeric(20,0) USING burn::numeric(20,0);
ALTER TABLE state.metagraph_current
  ALTER COLUMN burn TYPE numeric(20,0) USING burn::numeric(20,0);
ALTER TABLE state.metagraph_day_passes
  ALTER COLUMN burn TYPE numeric(20,0) USING burn::numeric(20,0);
ALTER TABLE market.pool_samples
  ALTER COLUMN burn TYPE numeric(20,0) USING burn::numeric(20,0);
