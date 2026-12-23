-- The metagraph's epoch rows from before live capture (0145). An older
-- runtime lacks some of the arrays, and a row says so by holding NULL, never a
-- zero. The length checks 0070 made still refuse an array of the wrong length:
-- a NULL one leaves its own comparison unknown, and a false one beside it is
-- false. Dropping NOT NULL changes the catalogue alone.
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
    relation text;
    field text;
BEGIN
    FOREACH relation IN ARRAY ARRAY['metagraph_epochs', 'metagraph_day_passes'] LOOP
        FOREACH field IN ARRAY ARRAY[
            'burn', 'moving_price', 'active', 'validator_permit', 'consensus',
            'incentive', 'dividends', 'validator_trust', 'emission', 'alpha_stake',
            'tao_stake', 'total_stake', 'last_update'
        ] LOOP
            EXECUTE format('ALTER TABLE state.%I ALTER COLUMN %I DROP NOT NULL', relation, field);
        END LOOP;
    END LOOP;
END $$;

-- From when the daily neuron reads may use history. A neuron's day joins five
-- families, so it is the highest of what they each hold whole, and the first
-- whole UTC day from there: a day whose earlier hours are missing would count
-- too few subnets. A family with no floor yet holds no history, and then the
-- live rows alone are served, from the metagraph's own floor.
CREATE VIEW state.neuron_history_start AS
SELECT CASE
    WHEN count(*) FILTER (WHERE family = 'metagraph') = 0 THEN '-infinity'::timestamptz
    ELSE LEAST(
        max(floor_time) FILTER (WHERE family = 'metagraph'),
        CASE WHEN count(complete_from_time) = 5 THEN date_trunc(
            'day',
            max(complete_from_time) + interval '1 day' - interval '1 microsecond',
            'UTC'
        ) END
    )
END AS served_time
FROM state.history_floors
WHERE scope = '' AND family IN (
    'metagraph', 'neuron-registrations', 'axons', 'takes', 'subnet-hyperparams'
);

-- The daily series, as 0122 made it, from that time on and without a row that
-- lacks an array a neuron is read from: an absent value is not served as one.
-- The bound is outside the UNION ALL, so both tables are still read through
-- their (netuid, block_time) indexes in order.
CREATE OR REPLACE VIEW state.metagraph_history AS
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
