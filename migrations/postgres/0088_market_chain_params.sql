-- ADR 0029 phase 4: the flow, emission-gate, basket-trading and lease
-- parameters (runtime spec 497), on the chain-wide economics sample
-- (market.chain_samples, migration 0078), each as SubtensorModule holds it at
-- the sampled block:
--
--   tao_flow_cutoff                     TaoFlowCutoff (I64F64), exact
--   flow_norm_exponent                  FlowNormExponent (U64F64), exact
--   flow_ema_smoothing_factor           FlowEmaSmoothingFactor (u64)
--   emission_bar_rank                   EmissionBarRank (u16)
--   subnet_emission_weights_rate_limit  SubnetEmissionWeightsRateLimit, blocks
--   tao_in_refund_deployment_block      TaoInRefundDeploymentBlock
--   basket_trade_max_slippage_bps       BasketTradeMaxSlippageBps (u16)
--   basket_trade_refill_blocks          BasketTradeRefillBlocks
--   basket_trade_price_reference_mode   BasketTradePriceReferenceMode, the
--                                       variant's name
--   next_subnet_lease_id                NextSubnetLeaseId (u32): the leases
--                                       ever opened
--
-- NULL where the block holds none, as for every other StorageValue column:
-- their defaults are runtime configuration, never measured here.
SET LOCAL lock_timeout = '10s';
ALTER TABLE market.chain_samples
    ADD COLUMN tao_flow_cutoff numeric,
    ADD COLUMN flow_norm_exponent numeric CHECK (flow_norm_exponent >= 0),
    ADD COLUMN flow_ema_smoothing_factor numeric
        CHECK (flow_ema_smoothing_factor >= 0),
    ADD COLUMN emission_bar_rank integer
        CHECK (emission_bar_rank BETWEEN 0 AND 65535),
    ADD COLUMN subnet_emission_weights_rate_limit bigint
        CHECK (subnet_emission_weights_rate_limit >= 0),
    ADD COLUMN tao_in_refund_deployment_block bigint
        CHECK (tao_in_refund_deployment_block >= 0),
    ADD COLUMN basket_trade_max_slippage_bps integer
        CHECK (basket_trade_max_slippage_bps BETWEEN 0 AND 65535),
    ADD COLUMN basket_trade_refill_blocks bigint
        CHECK (basket_trade_refill_blocks >= 0),
    ADD COLUMN basket_trade_price_reference_mode text
        CHECK (basket_trade_price_reference_mode IN
            ('SpotOnly', 'StrictestEmaAndSpot')),
    ADD COLUMN next_subnet_lease_id bigint
        CHECK (next_subnet_lease_id BETWEEN 0 AND 4294967295);
