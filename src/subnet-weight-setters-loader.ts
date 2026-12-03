// Shared subnet weight-setters loader for REST + MCP + GraphQL parity.
//
// The per-subnet counterpart to chain-weight-setters-loader.ts (#9249). That
// one fixed the chain-wide leaderboard; this route is a separate set of call
// sites and kept answering the zeroed card from the same WeightsSet stream --
// the exact "one surface wired, its sibling not" shape both loaders exist to
// close.
//
// IDENTITY IS uid, NOT hotkey, for the same reason spelled out there:
// account_events.hotkey is NULL on every WeightsSet row because the chain event
// emits [netuid, uid]. buildSubnetWeightSetters reads `hotkey` and `uid`
// independently and is null-safe on the first, so the published row carries the
// identity the event actually recorded and nothing invents a hotkey.
import { readStore } from "./read-store.ts";
import { selectedSubnetStateStore } from "./subnet-state-store.ts";
import { SUBNET_HYPERPARAMS_TEMPO_TABLES } from "./read-store-tables.ts";
import { buildSubnetWeightSetters } from "./subnet-weight-setters.ts";
import {
  CHAIN_WEIGHTS_ROLLUP,
  loadChainEventIdentityRollup,
} from "./chain-event-rollup-cold-tier.ts";
import { DEGRADED_UNAVAILABLE } from "./uncurated-event-streams.ts";
import { loadSubnetWeightSettersFromArtifact } from "./subnet-weight-setters-artifact.ts";
import type { HistoricalQueryReader } from "./history-readers.ts";

/**
 * One subnet's window of weight-setting activity per setter, already built into
 * the response shape — or null when the lakehouse cannot answer.
 *
 * Declines rather than returning the zeroed card so each caller keeps its own
 * fallback: GraphQL answers with a schema-stable card rather than an error, and
 * that decision belongs at the call site.
 */
export async function loadSubnetWeightSettersColdTier(
  env: Parameters<HistoricalQueryReader>[0],
  netuid: number,
  {
    windowLabel,
    windowDays,
    limit,
    query,
  }: {
    windowLabel?: string;
    windowDays: number;
    limit?: number;
    /** Injectable for tests; forwarded to the rollup reader. */
    query?: HistoricalQueryReader;
  },
): Promise<ReturnType<typeof buildSubnetWeightSetters> | null> {
  const rollup = await loadChainEventIdentityRollup(env, CHAIN_WEIGHTS_ROLLUP, {
    windowDays,
    limit,
    netuid,
    query,
  });
  // A configured lakehouse that could not answer. The builder still shapes the
  // card so its key set is unchanged, and `degraded` is what says the zeros in
  // it are not a measurement. `empty` and `miss` keep the plain zeros.
  if (rollup.kind === "gap") {
    return {
      ...buildSubnetWeightSetters(null, null, netuid, {
        window: windowLabel,
        tempo: await loadSubnetTempo(env, netuid),
      }),
      degraded: { reason: DEGRADED_UNAVAILABLE },
    };
  }
  if (rollup.kind !== "answer") return null;
  // Totals ride separately from the rows: the page is capped by `limit`, so a
  // share computed against a summed page would grow as the page shrank.
  return buildSubnetWeightSetters(
    rollup.rollup.rows,
    rollup.rollup.totals,
    netuid,
    {
      window: windowLabel,
      tempo: await loadSubnetTempo(env, netuid),
    },
  );
}

/**
 * The per-subnet weight-setter leaderboard every surface serves (REST, MCP,
 * GraphQL), so they cannot drift: the chain-weight-setters projection first,
 * then the lakehouse, and when neither can answer the empty leaderboard MARKED
 * as a decline. An unmarked empty here read as "nobody set weights" on every
 * subnet while the lakehouse read timed out (2026-12-03).
 */
export async function loadSubnetWeightSetters(
  env: Env | null | undefined,
  netuid: number,
  {
    windowLabel,
    windowDays,
    limit,
    query,
  }: {
    windowLabel: string;
    windowDays: number;
    limit: number;
    /** Injectable for tests; forwarded to the cold tier. */
    query?: HistoricalQueryReader;
  },
): Promise<ReturnType<typeof buildSubnetWeightSetters>> {
  const slice = await loadSubnetWeightSettersFromArtifact(env, netuid, {
    window: windowLabel,
    limit,
  });
  if (slice) {
    return buildSubnetWeightSetters(slice.rows, slice.totals, netuid, {
      window: slice.window,
      tempo: await loadSubnetTempo(env, netuid),
    });
  }
  return (
    (await loadSubnetWeightSettersColdTier(env, netuid, {
      windowLabel,
      windowDays,
      limit,
      query,
    })) ?? {
      // No leaderboard to judge overdue against, so no tempo read either:
      // the handler's answer when no tier can speak touches no store.
      ...buildSubnetWeightSetters(null, null, netuid, { window: windowLabel }),
      degraded: { reason: DEGRADED_UNAVAILABLE },
    }
  );
}

/**
 * This subnet's tempo, for the overdue verdicts (#9389).
 *
 * THIS LOADER IS THE ONE PRODUCTION USES. #9389 wired tempo into the sibling D1
 * loader in src/subnet-weight-setters.ts, which no call site reaches -- REST, MCP and
 * GraphQL all come through here. The result was a shipped feature that was inert:
 * every published card carried `tempo: null` and `overdue: null`, so the alarm existed
 * and could never fire. Verified against production immediately after the deploy, which
 * is the only reason it was caught.
 *
 * Never fatal, for the same reason as the sibling: if the hyperparams row is missing or
 * the read throws, the leaderboard still serves with the verdicts null. Losing the card
 * because a cadence was unknown would trade a useful answer for no answer.
 */
async function loadSubnetTempo(
  env: Parameters<HistoricalQueryReader>[0],
  netuid: number,
): Promise<unknown> {
  // readStore, NOT observationsReadDb (#10179). Two reasons, either fatal:
  //
  //   observationsReadDb needs an ExecutionContext to reach Neon, and this
  //   function's only caller is `loadSubnetTempo(env, netuid)` -- there is no
  //   ctx anywhere in the chain, so it declined on every call.
  //
  //   Its Neon handle offers only `all()`, and the read below is `.first?.()`.
  //   Threading a ctx would therefore have swapped a decline for a throw.
  //
  // A null tempo here is not visibly wrong -- it publishes `tempo: null` /
  // `overdue: null` on every subnet's weight-setters card, which is exactly the
  // #9389 regression #9396 fixed.
  const db = readStore(env, SUBNET_HYPERPARAMS_TEMPO_TABLES);
  try {
    // The state schema's tempo once the producer has observed the
    // hyperparameters (ADR 0029 phase 2); the app table's until then.
    const held = await selectedSubnetStateStore(env)?.hyperparams(netuid);
    if (held) return held.row?.tempo ?? null;
    if (!db?.first) return null;
    const res = await db.first(
      "SELECT tempo FROM subnet_hyperparams WHERE netuid = ?",
      [netuid],
    );
    return (res as { tempo?: unknown } | null)?.tempo ?? null;
  } catch {
    return null;
  }
}
