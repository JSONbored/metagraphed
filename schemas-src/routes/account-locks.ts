// GET /api/v1/accounts/{ss58}/locks (#13163; #13161, epic #13142). One
// coldkey's conviction-lock state, served from state.stake_locks (migration
// 0073) through the native store seam once the producer has observed it.
// Until a store is bound this route serves the schema-stable decline below,
// never a fabricated lock-free account.
import { z } from "zod";

export const StakeLockSchema = z
  .object({
    hotkey: z.string().describe("The hotkey this lock binds."),
    netuid: z.int().min(0).max(65535),
    kind: z
      .string()
      .describe(
        "The lock variant, spelled as the chain's storage item spells it (Lock / HotkeyLock / DecayingLock / OwnerLock and their decaying variants) -- not pinned to an enum the runtime still extends.",
      ),
    amount: z
      .string()
      .describe("The locked quantity -- u64 atomic units as a decimal string."),
    maturity_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The block at which this lock matures. Null for a lock without a maturity (perpetual, or a variant that does not carry one) -- never fabricated as 0, which would claim maturity at genesis. Spec 498 carries none: the Lock value holds the locked mass, conviction and last update, and no lock event states a maturity.",
      ),
    captured_at: z.string().nullable(),
  })
  .strict()
  .describe(
    "One conviction lock of an account: the hotkey and subnet it binds, its variant, the locked amount, its maturity and the capture stamp.",
  );

export const AccountLocksArtifactSchema = z
  .object({
    schema_version: z.int(),
    ss58: z.string(),
    /**
     * NULL IS THE DECLINE: an unbound store, or a census that has not run.
     * 0 is published only with the census read that measured it (its stamp
     * in captured_at), so an empty list never passes for a measurement.
     */
    lock_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "How many locks this account holds -- `locks.length`. 0 when the lock census has read the chain's locks whole and this account holds none (captured_at dates that read). NULL when no store is bound or the census has not run, so an empty list is not a measurement.",
      ),
    captured_at: z.string().nullable(),
    locks: z
      .array(StakeLockSchema)
      .describe("The account's locks, ordered by (netuid, hotkey, kind)."),
  })
  .strict()
  .describe(
    "One account's conviction-lock state (#13163), from the lock census's whole reads of the chain. An account it read and found no locks for answers lock_count 0, dated by that read; a null lock_count means no census has run. Mirrors GET /api/v1/accounts/{ss58}/locks.",
  );
