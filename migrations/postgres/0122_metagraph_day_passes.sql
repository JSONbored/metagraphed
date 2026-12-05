-- A subnet's metagraph for a UTC day on which its epoch did not run.
--
-- state.metagraph_epochs keeps one row per subnet and epoch, so a subnet whose
-- epoch does not advance keeps the one row it was first observed with. Root
-- runs no Yuma epoch: its epoch block never moves, so every daily route that
-- reads the epoch rows ended at the day the typed tables were first filled,
-- while its metagraph went on changing.
--
-- So the sync also keeps the first pass of each UTC day for a subnet that has
-- had no epoch row in the 24 hours before that pass. That is root every day,
-- and any other subnet only while its epochs have stopped. A day pass is an
-- observation of the metagraph between epochs, never an epoch, which is why it
-- is a table of its own and the epoch rows keep meaning what they say.
--
-- state.metagraph_history is the series the daily routes read: every epoch row
-- and every day pass. A day pass's (netuid, block_number) is never an epoch
-- row's, because the pass that writes an epoch row finds it and writes no day
-- pass.
--
-- The table starts empty and the sync fills it from its next pass. The
-- application that writes it refuses to start until its login holds every
-- relation it declares (src/native-source-manifest.ts), so the grant comes
-- with the deployment's own grants and not from this file.
SET LOCAL lock_timeout = '10s';

CREATE TABLE state.metagraph_day_passes (
  LIKE state.metagraph_epochs INCLUDING CONSTRAINTS,
  day date GENERATED ALWAYS AS ((block_time AT TIME ZONE 'UTC')::date) STORED,
  PRIMARY KEY (netuid, block_number),
  UNIQUE (netuid, day)
);
-- A day's newest row per subnet, as the epoch rows' own index serves them.
CREATE INDEX metagraph_day_passes_time
  ON state.metagraph_day_passes (netuid, block_time DESC);

CREATE VIEW state.metagraph_history AS
SELECT netuid, block_number, block_time, epoch_block, uids, burn, moving_price,
  active, validator_permit, consensus, incentive, dividends, validator_trust,
  emission, alpha_stake, tao_stake, total_stake, last_update
FROM state.metagraph_epochs
UNION ALL
SELECT netuid, block_number, block_time, epoch_block, uids, burn, moving_price,
  active, validator_permit, consensus, incentive, dividends, validator_trust,
  emission, alpha_stake, tao_stake, total_stake, last_update
FROM state.metagraph_day_passes;
