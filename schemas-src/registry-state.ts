// How current a published registry document is against the chain
// (src/registry-currency.ts). Shared by the subnet list, detail and overview.
import { z } from "zod";
import { REGISTRY_STATUSES } from "../src/registry-currency.ts";

const block = z.int().min(0).nullable();
const netuids = z.array(z.int().min(0).max(65535));

export const RegistryStatusSchema = z
  .enum(REGISTRY_STATUSES)
  .describe(
    "The record against the chain. `current`: the chain holds the same registration and no newer identity. `identity-changed`: the same registration has a newer declared identity than this record. `pending`: registered since the registry was built, so only chain facts are served. `replaced`: the netuid was registered again since the build; the previous registration's record is not carried over. `removed`: in the build and no longer registered. `unknown`: the chain side was not read, or is older than the build.",
  );

const checked = {
  built_at_block: block.describe(
    "The block the registry read the chain at; null when no build holds the subnet.",
  ),
  checked_at_block: block.describe(
    "The block of the chain observation it was compared with; null when that was not read.",
  ),
  checked_at: z.iso.datetime().nullable(),
};

export const SubnetRegistryStateSchema = z
  .object({
    status: RegistryStatusSchema,
    registered_at_block: block.describe(
      "The registration the chain holds now, or the built one when the chain side is unknown or the subnet was removed.",
    ),
    identity_changed_at_block: block.describe(
      "Where a newer identity was declared or removed; null unless status is `identity-changed`.",
    ),
    ...checked,
  })
  .strict();

export const RegistryStateSchema = z
  .object({
    status: z
      .enum(["current", "stale", "unknown"])
      .describe(
        "`stale` when any list below holds a subnet. `unknown` is never `current`.",
      ),
    ...checked,
    pending: netuids,
    replaced: netuids,
    identity_changed: netuids,
    removed: netuids,
  })
  .strict()
  .describe(
    "The block this registry was built at, the block it was compared with, and the netuids that changed between them.",
  );
