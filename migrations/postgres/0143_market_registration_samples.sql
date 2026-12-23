-- What registering and mining on each subnet depends on, read at the pool
-- sample's own block, so one block states all of it (#14377). Until now the
-- registration price and the mechanisms were held only as rounded numbers
-- with a capture time and no block.
--
--   burn              Burn: the registration price, in rao
--   slots             SubnetworkN: the UIDs the subnet holds
--   network_added     NetworksAdded: whether the subnet is active
--   mechanism_count   MechanismCountCurrent
--   mechanism_split   MechanismEmissionSplit: one part of 65,535 for each
--                     mechanism, as stored
--   absent_items      which of burn, alpha_out_emission, mechanism_count and
--                     mechanism_split the block held no key for. The chain
--                     then applies its own default, which is not the same as
--                     holding 0. A NULL value not named here did not decode.
--                     NULL on a sample taken before this migration.
--
-- total_networks is TotalNetworks, root included: the number of samples of the
-- block with network_added, when every active subnet was sampled.
SET LOCAL lock_timeout = '10s';
ALTER TABLE market.pool_samples
    ADD COLUMN burn bigint CHECK (burn >= 0),
    ADD COLUMN slots integer CHECK (slots BETWEEN 0 AND 65535),
    ADD COLUMN network_added boolean,
    ADD COLUMN mechanism_count integer CHECK (mechanism_count BETWEEN 0 AND 255),
    ADD COLUMN mechanism_split integer[]
        CHECK (0 <= ALL (mechanism_split) AND 65535 >= ALL (mechanism_split)),
    ADD COLUMN absent_items text[]
        CHECK (absent_items <@ ARRAY['burn', 'alpha_out_emission',
            'mechanism_count', 'mechanism_split']);
ALTER TABLE market.chain_samples
    ADD COLUMN total_networks integer CHECK (total_networks BETWEEN 0 AND 65535);
