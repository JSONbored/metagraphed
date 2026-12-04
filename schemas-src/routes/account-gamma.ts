// GET /api/v1/accounts/{ss58}/gamma. One account's gamma: the deposits it
// owns or is the hotkey of (SubtensorModule.GammaDeposits) and the spend
// totals it made as a hotkey or received as a service (GammaSpent), as the
// gamma capture last observed each map whole. The individual GammaMinted,
// GammaMoved, GammaSpent and GammaDepositClosed events are the account's
// events route's (?kind=). Before a map has been observed its list is empty
// and its totals null; after it, an empty list is a measurement.
import { z } from "zod";

export const AccountGammaDepositSchema = z
  .object({
    netuid: z.int().min(0).max(65535),
    hotkey: z.string().describe("The hotkey (ss58) the deposit is keyed by."),
    coldkey: z.string().describe("The deposit's owning account (ss58)."),
    balance: z
      .string()
      .describe(
        "The deposit's balance -- gamma in u64 atomic units (10^9 to the US dollar) as a decimal string.",
      ),
    daily_cap: z
      .string()
      .nullable()
      .describe(
        "The deposit's daily spend cap in the same units. Null when the deposit sets none.",
      ),
    since_block: z
      .int()
      .min(0)
      .describe("The capture block this state was first observed at."),
    is_owner: z.boolean().describe("This account owns the deposit."),
    is_hotkey: z.boolean().describe("This account is the deposit's hotkey."),
  })
  .strict()
  .describe("One gamma deposit this account owns or is the hotkey of.");

export const AccountGammaSpendSchema = z
  .object({
    netuid: z.int().min(0).max(65535),
    service: z.string().describe("The service's hotkey (ss58)."),
    hotkey: z.string().describe("The spending hotkey (ss58)."),
    amount: z
      .string()
      .describe(
        "The total spent by this hotkey at this service -- gamma in u64 atomic units as a decimal string.",
      ),
    since_block: z
      .int()
      .min(0)
      .describe("The capture block this total was first observed at."),
    is_spender: z.boolean().describe("This account is the spending hotkey."),
    is_service: z.boolean().describe("This account is the service."),
  })
  .strict()
  .describe(
    "One spend total this account made as the hotkey or received as the service.",
  );

export const AccountGammaBalanceSchema = z
  .object({
    netuid: z.int().min(0).max(65535),
    balance: z
      .string()
      .describe(
        "The account's gamma on the subnet held at no hotkey (SubtensorModule.GammaBalances) -- u64 atomic units as a decimal string.",
      ),
    observed_block: z
      .int()
      .min(0)
      .describe("The census block the subnet's balances were read at."),
  })
  .strict()
  .describe("This account's gamma balance on one subnet.");

const total = (what: string) =>
  z
    .string()
    .nullable()
    .describe(
      `${what}, exact, as a decimal string. Null before the gamma capture has observed the map.`,
    );

export const AccountGammaArtifactSchema = z
  .object({
    schema_version: z.int(),
    ss58: z.string(),
    deposits_observed_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The block GammaDeposits was last read whole at. Null before its first capture.",
      ),
    spends_observed_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The block GammaSpent was last read whole at. Null before its first capture.",
      ),
    balances_observed_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The block the census last read a subnet's accounts at, GammaBalances among them. Null before its first pass.",
      ),
    captured_at: z.string().nullable(),
    deposited: total("The balance of every deposit this account owns"),
    spent: total("Every total this account spent as a hotkey"),
    received: total("Every total spent at this account as a service"),
    balance: total(
      "The gamma this account holds at no hotkey on every current subnet",
    ),
    deposits: z
      .array(AccountGammaDepositSchema)
      .describe("Largest balance first, at most 1,024."),
    spends: z
      .array(AccountGammaSpendSchema)
      .describe("Largest total first, at most 1,024."),
    balances: z
      .array(AccountGammaBalanceSchema)
      .describe(
        "Each current subnet it holds a nonzero balance on, largest first, at most 1,024.",
      ),
  })
  .strict()
  .describe(
    "One account's gamma: the deposits it owns or is the hotkey of, the spend totals it made or received, and its balances held at no hotkey. Mirrors GET /api/v1/accounts/{ss58}/gamma.",
  );
