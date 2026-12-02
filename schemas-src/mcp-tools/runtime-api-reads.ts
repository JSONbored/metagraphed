// MCP tools `get_swap_quote`, `get_stake_fee`, `get_account_baskets` and
// `get_validator_basket_live`. Mirror GET /api/v1/subnets/{netuid}/swap-quote,
// GET /api/v1/chain/stake-fee, GET /api/v1/accounts/{ss58}/baskets and
// GET /api/v1/validators/{hotkey}/basket/live.
//
// DERIVED FROM THE ROUTE, NOT COPIED (#9796): each output schema IS the
// route's own ArtifactSchema, and each query input is the route's own query
// schema field.
import { z } from "zod";
import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { accountKeySchema, netuidSchema, ss58Schema } from "./shared.ts";
import {
  AccountBasketsArtifactSchema,
  StakeFeeArtifactSchema,
  SwapQuoteArtifactSchema,
  ValidatorBasketLiveArtifactSchema,
} from "../routes/runtime-api-reads.ts";

const RouteQuery_swap_quote =
  ROUTE_QUERY_SCHEMAS["/api/v1/subnets/{netuid}/swap-quote"];
const RouteQuery_stake_fee = ROUTE_QUERY_SCHEMAS["/api/v1/chain/stake-fee"];

export const GetSwapQuoteInputSchema = z
  .object({
    netuid: netuidSchema(),
    direction: RouteQuery_swap_quote.shape.direction,
    amount: RouteQuery_swap_quote.shape.amount,
  })
  .strict();
export const GetSwapQuoteOutputSchema = SwapQuoteArtifactSchema;

export const GetStakeFeeInputSchema = z
  .object({
    amount: RouteQuery_stake_fee.shape.amount,
    origin_coldkey: RouteQuery_stake_fee.shape.origin_coldkey,
    origin_hotkey: RouteQuery_stake_fee.shape.origin_hotkey,
    origin_netuid: RouteQuery_stake_fee.shape.origin_netuid,
    destination_coldkey: RouteQuery_stake_fee.shape.destination_coldkey,
    destination_hotkey: RouteQuery_stake_fee.shape.destination_hotkey,
    destination_netuid: RouteQuery_stake_fee.shape.destination_netuid,
  })
  .strict();
export const GetStakeFeeOutputSchema = StakeFeeArtifactSchema;

export const GetAccountBasketsInputSchema = z
  .object({ ss58: ss58Schema() })
  .strict();
export const GetAccountBasketsOutputSchema = AccountBasketsArtifactSchema;

export const GetValidatorBasketLiveInputSchema = z
  .object({ hotkey: accountKeySchema("hotkey") })
  .strict();
export const GetValidatorBasketLiveOutputSchema =
  ValidatorBasketLiveArtifactSchema;
