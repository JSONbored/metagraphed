-- ADR 0029 phase 4: what registering a subnet costs, on the chain-wide
-- economics sample (market.chain_samples, migration 0078), all in rao or
-- blocks at the sampled block:
--
--   network_registration_cost        SubnetRegistrationRuntimeApi
--                                    get_network_registration_cost: the lock
--                                    a registration at that block would take
--   network_min_lock_cost            NetworkMinLockCost, the floor it decays to
--   network_last_lock_cost           NetworkLastLockCost, the last
--                                    registration's lock
--   network_lock_reduction_interval  NetworkLockReductionInterval, the blocks
--                                    over which the last lock decays
--
-- NULL where the block's runtime does not answer, as for every other column.
SET LOCAL lock_timeout = '10s';
ALTER TABLE market.chain_samples
    ADD COLUMN network_registration_cost bigint
        CHECK (network_registration_cost >= 0),
    ADD COLUMN network_min_lock_cost bigint CHECK (network_min_lock_cost >= 0),
    ADD COLUMN network_last_lock_cost bigint CHECK (network_last_lock_cost >= 0),
    ADD COLUMN network_lock_reduction_interval bigint
        CHECK (network_lock_reduction_interval >= 0);
