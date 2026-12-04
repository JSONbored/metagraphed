// GET /api/v1/subnets/{netuid}/swap (#13165; #13161, epic #13142). One
// subnet's v490 balancer-based Swap state, served live from the newest
// market.pool_samples capture (migration 0074, with app.swap_balancer of
// migration 0049 behind it) through the native store seam. Until a store is
// bound and filled this route serves the schema-stable decline below, never
// a fabricated empty pool.
//
// The reservoirs read "0" on every subnet sampled, and that is the chain's
// own value, not a missed decode: Swap.BalancerTaoReservoir and
// Swap.BalancerAlphaReservoir hold only the protocol liquidity an emission
// could not inject without pushing the balancer's quote weight out of its
// bounds, and the pallet removes the key once that liquidity is injected
// (pallets/swap adjust_protocol_liquidity). Both maps held no key at all on
// mainnet at block 9,645,482 (spec 498), so every subnet reads the
// ValueQuery default of 0.
import { z } from "zod";

export const SubnetSwapStateSchema = z
  .object({
    tao_reservoir: z
      .string()
      .nullable()
      .describe(
        "The subnet pool's TAO reservoir (Swap.BalancerTaoReservoir) -- u64 atomic units (rao) as a decimal string. It holds only protocol TAO an emission could not inject without moving the balancer's quote weight out of its bounds, and the chain removes the key once that TAO is injected, so 0 is the chain's own value and the usual one. Null when not captured.",
      ),
    alpha_reservoir: z
      .string()
      .nullable()
      .describe(
        "The subnet pool's alpha reservoir (Swap.BalancerAlphaReservoir) -- u64 alpha atomic units as a decimal string. It holds only protocol alpha an emission could not inject without moving the balancer's quote weight out of its bounds, and the chain removes the key once that alpha is injected, so 0 is the chain's own value and the usual one. Null when not captured.",
      ),
    fee_rate: z
      .int()
      .min(0)
      .max(65535)
      .nullable()
      .describe(
        "The pool's swap fee rate (Swap.FeeRate) -- the chain's raw u16 as stored, served verbatim because the engine's decode owns the scaling. Null when the capture did not carry it -- never coalesced to 0, which would claim a measured fee-free pool.",
      ),
    balancer_quote: z
      .string()
      .nullable()
      .describe(
        "The balancer's quote weight (Swap.SwapBalancer) -- a Perquintill, in parts of 10^18 as a decimal string; 500000000000000000 is the even weight the chain defaults to. Null when the capture did not carry it.",
      ),
    captured_at: z.string().nullable(),
  })
  .strict()
  .describe(
    "One captured balancer state of a subnet's Swap pool: the TAO and alpha reservoirs, the raw fee rate and the quote weight with their capture stamp.",
  );

export const SubnetSwapArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    /**
     * NULL IS THE DECLINE. An absent state is never a measured empty pool --
     * it is what an unbound or unfilled store looks like (the engine
     * dependency #13165 defers), and publishing a zeroed state would be the
     * confident-zero failure the sibling subnet surfaces' own comments are
     * about.
     */
    swap: SubnetSwapStateSchema.nullable().describe(
      "The subnet's newest captured balancer state. NULL when the store holds no capture for this subnet (store unbound, or the balancer capture has not run): an absent state is never served as a zeroed one.",
    ),
    captured_at: z.string().nullable(),
  })
  .strict()
  .describe(
    "One subnet's current balancer-based Swap state (#13165). Null `swap` until the engine's balancer capture lands. Mirrors GET /api/v1/subnets/{netuid}/swap.",
  );
