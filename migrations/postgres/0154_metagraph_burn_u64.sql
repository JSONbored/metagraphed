-- Keep SubtensorModule.Burn over the chain's whole u64 range (issue #14547).
-- At finalized block 4,258,440 netuid 28 holds u64::MAX. The old signed-63-bit
-- amount contract and PostgreSQL bigints refused that real value. numeric(20,0)
-- holds every u64 exactly; all existing non-negative checks stay in place.
SET LOCAL lock_timeout = '10s';

DROP VIEW state.metagraph_history;

ALTER TABLE state.metagraph_epochs
  ALTER COLUMN burn TYPE numeric(20,0) USING burn::numeric(20,0);
ALTER TABLE state.metagraph_current
  ALTER COLUMN burn TYPE numeric(20,0) USING burn::numeric(20,0);
ALTER TABLE state.metagraph_day_passes
  ALTER COLUMN burn TYPE numeric(20,0) USING burn::numeric(20,0);
ALTER TABLE market.pool_samples
  ALTER COLUMN burn TYPE numeric(20,0) USING burn::numeric(20,0);

CREATE VIEW state.metagraph_history AS
SELECT u.netuid, u.block_number, u.block_time, u.epoch_block, u.uids, u.burn, u.moving_price,
  u.active, u.validator_permit, u.consensus, u.incentive, u.dividends, u.validator_trust,
  u.emission, u.alpha_stake, u.tao_stake, u.total_stake, u.last_update
FROM (
  SELECT netuid, block_number, block_time, epoch_block, uids, burn, moving_price,
    active, validator_permit, consensus, incentive, dividends, validator_trust,
    emission, alpha_stake, tao_stake, total_stake, last_update
  FROM state.metagraph_epochs
  UNION ALL
  SELECT netuid, block_number, block_time, epoch_block, uids, burn, moving_price,
    active, validator_permit, consensus, incentive, dividends, validator_trust,
    emission, alpha_stake, tao_stake, total_stake, last_update
  FROM state.metagraph_day_passes
) u
WHERE u.block_time >= (SELECT served_time FROM state.neuron_history_start)
  AND u.active IS NOT NULL AND u.validator_permit IS NOT NULL
  AND u.validator_trust IS NOT NULL AND u.consensus IS NOT NULL
  AND u.incentive IS NOT NULL AND u.dividends IS NOT NULL
  AND u.emission IS NOT NULL AND u.total_stake IS NOT NULL;
