// The composition behind `/api/v1/accounts/{ss58}` -- and the reason it is a
// module rather than three copies of the same six lines (#9263).
//
// THE DEFECT. Measured 2026-08-03 against the chain's top extrinsic signer:
// `/accounts/{ss58}/events` returned 100 events and `/accounts/{ss58}/subnets`
// returned a registration on netuid 46 with 54,085 TAO staked, while
// `/accounts/{ss58}` -- the FIRST page anyone opens for an address -- answered
// `recent_events: 0`, `event_kinds: 0`, `registrations: 0`, and reported
// `meta.source: "chain-events"` while doing it. Not a degraded answer, a wrong
// one: the data was right there, and this route's own siblings were serving it.
//
// REST, MCP and GraphQL share the same composition. Event history comes from
// the indexed account feed, registrations from the native neuron view, and
// signing activity from the same signer index that serves /extrinsics.
//
// A FAILED READ DECLINES. If a tier that EXISTS cannot answer, this returns
// `gap` and the caller emits a typed 503 -- never a zeroed card. A zeroed card
// is the failure shape this whole issue is about: it says "this account has no
// history" in the same words it would use if that were true.

import { hasRetainedHistoryStore } from "./retained-history-store.ts";
import {
  buildAccountSummary,
  type AccountSummaryResult,
} from "./account-events.ts";
import { loadAccountSummaryColdTier } from "./account-feeds-cold-tier.ts";
import {
  selectedNeuronViewStore,
  ACCOUNT_REGISTRATION_COLUMNS,
} from "./neuron-view-store.ts";
import type { Neurons } from "../generated/db/types.ts";
import { ArtifactReadTimeoutError } from "./artifact-read-budget.ts";
import { loadAccountSigningActivity } from "./chain-core-signing-activity.ts";

/**
 * The registration read, character-for-character the one DATA_API's D1 leg
 * runs for `/api/v1/accounts/{ss58}/subnets` (workers/data-api.ts's
 * matchNeuronsStoreRoute). Same columns, same predicate, same order -- so the
 * summary's `registrations` and the /subnets route's `subnets` are the same
 * rows through the same formatRegistration, and cannot come to disagree about
 * where one hotkey is registered.
 */
/** Exactly the columns the native neuron view returns for the card, from the
 * generated table type -- so a renamed or retyped column is a compile error
 * here rather than a silently-missing field in the card. */
export type AccountRegistrationRow = Pick<
  Neurons,
  (typeof ACCOUNT_REGISTRATION_COLUMNS)[number]
>;

/**
 * This hotkey's current registrations, from the native neuron view.
 *
 * `[]` when there is NO view bound, `null` when a bound read fails, and the
 * difference matters: a deployment without the view has no neuron snapshot to
 * be missing, so an empty list is the honest answer there, while a store that
 * is present and erroring is a fault the card must not paper over. The Neon
 * `neurons` table this once fell back to is not in the native schema, so a read
 * store asked for it could only ever have answered nothing.
 */
export async function loadAccountRegistrationsFromStore(
  env: Env | null | undefined,
  ss58: string,
): Promise<AccountRegistrationRow[] | null> {
  const native = selectedNeuronViewStore(env);
  if (!native) return [];
  try {
    return (await native.rows({
      columns: ACCOUNT_REGISTRATION_COLUMNS,
      hotkey: ss58,
      order: [{ column: "netuid" }],
    })) as AccountRegistrationRow[];
  } catch {
    return null;
  }
}

export type AccountSummaryAnswer =
  /** The configured reads answered and `data` is the assembled card. */
  | { kind: "answer"; data: AccountSummaryResult }
  /**
   * A tier that exists could not answer -- decline, do not zero the card.
   *
   * `reasons` carries one entry per leg that failed, each with the engine's own
   * explanation (#9386). It can be empty and still be a genuine decline: a leg may
   * return no usable row without raising.
   */
  | { kind: "gap"; reasons: string[] }
  /** No tier to ask. The caller keeps its schema-stable empty. */
  | { kind: "miss" };

/** The one message every declining surface emits for this route, so REST, MCP
 * and GraphQL diagnose identically rather than in three dialects. */
export function accountSummaryGapMessage(
  ss58: string,
  reasons: readonly string[] = [],
): string {
  const base =
    `The account summary for ${ss58} is temporarily unavailable. Retry shortly ` +
    `or read /api/v1/accounts/${ss58}/events and /api/v1/accounts/${ss58}/extrinsics ` +
    `for the individual records.`;
  // #9386: the cause rides in the message so MCP -- which has no status codes and no
  // structured error meta -- diagnoses as precisely as REST and GraphQL do. That is
  // the same reason this message is shared at all rather than written three times.
  return reasons.length ? `${base} Cause: ${reasons.join("; ")}.` : base;
}

/** The typed code that decline carries on every surface. */
export const ACCOUNT_SUMMARY_GAP_CODE = "account_summary_unavailable";

/**
 * Assemble one account's summary card from the tiers that are actually there.
 *
 * `miss` is reserved for a deployment with NO lakehouse configured (a
 * self-hoster, CI): there is no chain history to read, so the caller's
 * schema-stable zero card is the correct answer and always was. Every other
 * failure -- a configured lakehouse that could not answer, a bound D1 that
 * threw -- is a `gap`, because in those deployments the rows exist and a zero
 * card is a lie about them.
 *
 * Read the three sources concurrently and require an answer from each
 * configured source.
 */
export async function answerAccountSummary(
  env: Env | null | undefined,
  ss58: string,
): Promise<AccountSummaryAnswer> {
  try {
    const [cold, registrations, signing] = await Promise.all([
      loadAccountSummaryColdTier(env, ss58),
      loadAccountRegistrationsFromStore(env, ss58),
      loadAccountSigningActivity(env, ss58),
    ]);
    if (!cold.declined && registrations && signing !== null) {
      const data = buildAccountSummary(ss58, { ...cold, registrations });
      return {
        kind: "answer",
        data: signing === undefined ? data : { ...data, activity: signing },
      };
    }
    if (
      registrations === null ||
      signing !== undefined ||
      hasRetainedHistoryStore(env)
    ) {
      // #9386: carry WHY. This decline used to be a bare `{ kind: "gap" }`, so a route
      // failing half its requests produced a typed 503 that named no cause and left the
      // mechanism -- timeout, scan budget, HTTP error -- to be guessed at from outside.
      const reasons = [
        ...(cold.declined ?? []),
        ...(registrations === null ? ["registrations: store read failed"] : []),
        ...(signing === null ? ["signing activity: indexed read failed"] : []),
      ];
      return { kind: "gap", reasons };
    }
    return { kind: "miss" };
  } catch (error) {
    if (error instanceof ArtifactReadTimeoutError) {
      // A configured archive was attempted. Its timeout is an unavailable
      // summary even when no indexed-history owner is configured.
      return { kind: "gap", reasons: [error.message] };
    }
    throw error;
  }
}
