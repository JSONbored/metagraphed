// GET /api/v1/subnets/{netuid}/baskets (#12021): the Root basket funds that
// HOLD a subnet and the funds that TARGET it, kept apart. Served from the
// market store's newest holdings capture (market.basket_holdings_latest) and
// the newest basket capture (market.basket_samples), whose blocks are named
// separately because they are separate generations.
import { z } from "zod";
import { BasketCaptureSchema } from "./validator-baskets.ts";

export const SubnetHeldBasketSchema = z
  .object({
    hotkey: z
      .string()
      .nullable()
      .describe(
        "The hotkey this fund belongs to, as a finney SS58 address. Null only when the stored account id could not be re-encoded.",
      ),
    account_id: z.string().describe("The hotkey as raw 0x account-id hex."),
    quantity_atomic: z
      .string()
      .nullable()
      .describe("The quantity held, as a u64 decimal string in quantity_unit."),
    quantity_unit: z
      .enum(["rao", "alpha_atomic"])
      .nullable()
      .describe(
        "rao on netuid 0 (the TAO slot); alpha_atomic on every subnet.",
      ),
    spot_value_rao: z
      .string()
      .nullable()
      .describe("The holding's value at spot, in rao."),
    realizable_value_rao: z
      .string()
      .nullable()
      .describe("What selling the holding would realize, in rao."),
    fund_spot_nav_rao: z
      .string()
      .nullable()
      .describe(
        "The whole fund's spot NAV at the basket capture's block, in rao; null when the capture holds no sample of the fund.",
      ),
  })
  .strict()
  .describe("One fund holding the subnet at the newest holdings capture.");

export const SubnetTargetingBasketSchema = z
  .object({
    hotkey: z.string().nullable(),
    account_id: z.string(),
    weight: z
      .int()
      .min(0)
      .max(65535)
      .describe("The fund's target weight for the subnet, out of 65,535."),
  })
  .strict()
  .describe("One fund whose target allocation names the subnet.");

export const SubnetBasketsArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535),
    capture: BasketCaptureSchema.nullable().describe(
      "The newest basket capture. NULL is the decline: no market store bound, or no capture yet.",
    ),
    holdings_block: z
      .string()
      .nullable()
      .describe(
        "The block of the newest holdings capture every held row comes from (u64 decimal string). Null while no holdings capture is held, with held_count null.",
      ),
    held_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "held.length. NULL with no capture or no holdings capture; 0 is a measurement that no fund holds the subnet.",
      ),
    held: z
      .array(SubnetHeldBasketSchema)
      .describe(
        "The funds holding the subnet, largest spot value first, then by account id; at most 2,048.",
      ),
    target_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "targeted.length. NULL with no capture. v497's funds hold no target weights, so 0 is the measurement today.",
      ),
    targeted: z
      .array(SubnetTargetingBasketSchema)
      .describe(
        "The funds whose target allocation names the subnet. Never inferred from holdings.",
      ),
  })
  .strict()
  .describe(
    "The Root basket funds holding one subnet and the funds targeting it, as two distinct lists (#12021). Mirrors GET /api/v1/subnets/{netuid}/baskets.",
  );
