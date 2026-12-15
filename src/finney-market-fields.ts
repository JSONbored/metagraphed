// Finney 506 metadata. Each item is an Identity map on a u16 netuid.
export const MARKET_FIELDS = {
  cumulative_tao_emission_rao: "SubtensorModule.SubnetCumulativeTaoEmission",
  basket_live_alpha_rao: "SubtensorModule.SubnetBasketLiveAlpha",
  basket_sell_rate_u64f64: "SubtensorModule.SubnetBasketSellRate",
  historical_auto_burn_parts: "SubtensorModule.MinerBurnedAutoBurn",
  historical_auto_recycle_parts: "SubtensorModule.MinerBurnedAutoRecycle",
  short_outstanding_alpha_rao: "Lending.SyntheticOutstanding",
  residual_alpha_rao: "Lending.ResidualAlpha",
  short_proceeds_rao: "Lending.ShortProceedsTotal",
  short_cap_principal_rao: "Lending.ShortCapPrincipalTotal",
  short_lift_rao: "Lending.ShortLiftTotal",
  long_lift_rao: "Lending.LongLiftTotal",
  long_collateral_alpha_rao: "Lending.LongCollateralTotal",
} as const;
