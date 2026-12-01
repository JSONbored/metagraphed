import { NATIVE_CRON_DEFINITIONS } from "../../src/native-cron-definitions.ts";
import type { NativeCronOwner } from "../../src/pg-cron.ts";

/**
 * The schedules the native application registers for one owner.
 *
 * The Worker configs' `triggers.crons` were the declaration until those
 * Workers retired; the native scheduler registers exactly this inventory, so a
 * lane constant absent from it never fires.
 */
export function scheduledCrons(
  owner: NativeCronOwner = "api",
): readonly string[] {
  return NATIVE_CRON_DEFINITIONS.filter(
    (definition) => definition.owner === owner,
  ).map((definition) => definition.cron);
}
