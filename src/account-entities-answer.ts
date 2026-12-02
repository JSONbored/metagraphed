// The ONE composer for /api/v1/accounts/{ss58}/entities. REST, MCP and GraphQL
// all reach the ownership half of the payload through this module and none of
// them decides the tier order itself.
//
// WHY A COMPOSER AND NOT THREE CASCADES. The lakehouse leg was wired into the
// REST handler alone. METAGRAPH_SUBNET_OWNERSHIP_SOURCE is retired, so
// tryDataApiTier declines unconditionally, and MCP and GraphQL fell straight
// to `buildAccountEntities(coldkey, { entities: [] })`: for a coldkey that HAS
// won or lost a subnet they published `ownership_ties: []`, which
// get_account_entities' own description reads as "this coldkey has never
// transferred a subnet". The community-label half is identical on all three
// surfaces, so the response looked fully populated while the on-chain half was
// silently missing.
//
// This is the same shape src/subnet-ownership-answer.ts and
// src/rpc-usage-answer.ts already fixed for their routes, and
// tests/subnet-ownership-surface-parity.test.ts enforces the rule those
// established: a surface may not import a tier reader directly, because
// "which store answers, and what an absence means" is one decision, not three.
//
// THE TIER PROBE STAYS WITH THE SURFACE, deliberately. tryDataApiTier needs a
// Request, and each surface has a different one -- REST forwards the caller's,
// MCP and GraphQL synthesize theirs. So the surface performs its own probe and
// hands the RESULT here; this module owns everything after it, which is the
// part that drifted.
//
// A DECLINE IS NOT AN EMPTY. A cold-tier null means the lakehouse could not be
// read; only after it declines does the schema-stable empty apply. Callers must
// not turn a decline into `[]` themselves -- that is the bug this module exists
// to make unrepresentable.

import { hasRetainedHistoryStore } from "./retained-history-store.ts";
import { loadAccountEntitiesColdTier } from "./subnet-ownership-cold-tier.ts";
import {
  buildAccountEntities,
  subnetOwnersFromEconomics,
  type SubnetOwnerSnapshot,
} from "./entity-labels.ts";
import { readArtifact } from "../workers/storage.ts";
import { readStore } from "./read-store.ts";
import { selectedSubnetStateStore } from "./subnet-state-store.ts";
import type { SubnetOwnership } from "../generated/db/types.ts";
import type { HistoryReadEnv } from "./history-readers.ts";
import { DEGRADED_UNAVAILABLE } from "./uncurated-event-streams.ts";
import type { StoreEnv } from "./read-store.ts";
import type { ArtifactEnv } from "../workers/storage.ts";
import {
  AccountEntitiesReadSchema,
  type AccountEntitiesRead,
} from "../schemas-src/routes/account-entities.ts";

/** One env, forwarded to both legs: the Neon store and the lakehouse. */
type ComposerEnv = HistoryReadEnv & StoreEnv & ArtifactEnv;

type Row = Record<string, unknown>;

/** The economics blob, which carries `owner_coldkey` per subnet (#9313). */
const ECONOMICS_ARTIFACT = "/metagraph/economics.json";

export interface AnswerAccountEntitiesOptions {
  coldTier?: typeof loadAccountEntitiesColdTier;
  /** Injected in tests; production reads the economics artifact. */
  owners?: () => Promise<SubnetOwnerSnapshot | null>;
}

/**
 * One coldkey's entity payload, with the ownership ties resolved from whichever
 * store can answer.
 *
 * `tierResult` is the surface's own tryDataApiTier outcome: a payload when the
 * tier answered, null when it declined or is retired.
 *
 * Never returns null -- the empty payload is the documented floor once every
 * store has declined, and it is applied HERE so all three surfaces reach it by
 * the same route.
 */
export async function answerAccountEntities(
  env: ComposerEnv | null | undefined,
  coldkey: string,
  tierResult: Row | null | undefined,
  {
    coldTier = loadAccountEntitiesColdTier,
    owners = () => readSubnetOwners(env),
  }: AnswerAccountEntitiesOptions = {},
): Promise<AccountEntitiesRead> {
  // CURRENT OWNERSHIP IS RESOLVED HERE, not per tier (#9313).
  //
  // The transfer stream can only answer who has TRADED a subnet, and exactly
  // one such event exists chain-wide -- so every store above answered
  // `ownership_ties: []` for coldkeys that plainly own one. The economics blob
  // carries `owner_coldkey` per subnet and is readable whether or not the
  // lakehouse is, which is why the read sits in the composer: the ownership
  // half must not disappear just because the transfer half declined.
  const ownerSnapshot = await owners();

  // PARSED at the tier, not just at the fallback (#11339). Read-tolerantly, so
  // a sparse answer -- the frozen export carries what it carries -- is still an
  // answer, and only a wrong-TYPED field is a refusal that falls through.
  const answered =
    entities(tierResult) ?? entities(await coldTier(env, coldkey));

  // A tier that answered already shaped its payload from the transfer stream.
  // Its ties are merged with the owned ones rather than rebuilt, so the tier
  // keeps owning what it is authoritative for and this only adds what it never
  // had access to.
  if (answered) return withOwnedTies(answered, coldkey, ownerSnapshot);

  // The empty payload, spelled out rather than parsed back out of the builder.
  // Routing it through `entities()` added a `??` arm that cannot fire -- the
  // builder's own output always parses -- and an unreachable fallback is a
  // branch no test can honestly cover (#11339).
  const floor = withOwnedTies(
    {
      schema_version: 1,
      ss58: coldkey,
      labels: [],
      ownership_tie_count: 0,
      ownership_ties: [],
      owners_observed_at: null,
    },
    coldkey,
    ownerSnapshot,
  );

  // A PARTIAL decline, and the only one on this route (#11430).
  //
  // This card is composed from two independent sources and only one of them is
  // the lakehouse: the ownership ties come from the economics artifact, which
  // is readable whether or not the transfer stream is. So reaching here on a
  // CONFIGURED deployment means the transfer half declined -- measured at
  // 15,182ms, i.e. AT `QUERY_TIMEOUT_MS`, on 2026-08-16 -- while the ownership
  // half above may have answered perfectly.
  //
  // The marker therefore rides a payload whose counts STAY REAL.
  // `withOwnedTies` recomputes `ownership_tie_count` from the ties it merged,
  // so it is a FLOOR -- every tie in it was measured, there are simply more
  // that could not be read. Nulling it would throw away correct data and
  // assert that nothing is known, which is false and worse than the confident
  // zero it replaces. Same relationship `candle_count` has to
  // `window_truncated` in #11414.
  //
  // Unconfigured (a self-hoster, CI) is not a fault: there is no transfer
  // stream to have failed, so the floor stands unmarked.
  return hasRetainedHistoryStore(env)
    ? { ...floor, degraded: { reason: DEGRADED_UNAVAILABLE } }
    : floor;
}

/** A tier's answer, parsed into the payload it claims to be -- or null. */
function entities(value: unknown): AccountEntitiesRead | null {
  const parsed = AccountEntitiesReadSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Fold current-ownership ties into a payload a tier already built.
 *
 * Rebuilt through buildAccountEntities so the ORDER and shape are decided in
 * one place -- a second assembly here would be the "subtly different decoder
 * for the same facts" the cold tier's own note warns against.
 */
function withOwnedTies(
  answered: Row,
  coldkey: string,
  owners: SubnetOwnerSnapshot | null,
): Row {
  if (!owners) return { ...answered, owners_observed_at: null };
  const owned = buildAccountEntities(coldkey, { owners });
  const existing = Array.isArray(answered.ownership_ties)
    ? answered.ownership_ties
    : [];
  const ties = [...owned.ownership_ties, ...existing];
  return {
    ...answered,
    ownership_ties: ties,
    ownership_tie_count: ties.length,
    owners_observed_at: owned.owners_observed_at,
  };
}

/** Every subnet's current owner as the poller last read it from storage
 * (`SubtensorModule.SubnetOwner`, its subnet-ownership lane). */
const STORED_OWNERS_SQL =
  "SELECT netuid, owner_coldkey, captured_at FROM subnet_ownership";

/**
 * The owner snapshot from the application's own store, where the poller's
 * subnet-ownership lane writes it: undefined when no store holds it (or it
 * holds no rows yet), null when a bound store cannot answer.
 *
 * Stamped with the OLDEST row's capture, so no `owns` tie is fresher than
 * `owners_observed_at` says -- the lane rewrites every row each pass, so the
 * oldest is the pass that may lag.
 */
export async function readStoredSubnetOwners(
  env: unknown,
): Promise<SubnetOwnerSnapshot | null | undefined> {
  // The state schema's current owners once the producer has observed its
  // subnets (ADR 0029 phase 2), stamped with that pass: every current row
  // holds as of it.
  let db: ReturnType<typeof readStore>;
  try {
    const held = await selectedSubnetStateStore(env)?.owners();
    if (held) return held;
    db = readStore(env, ["subnet_ownership"]);
  } catch {
    return null;
  }
  if (!db) return undefined;
  let rows: Pick<SubnetOwnership, "netuid" | "owner_coldkey" | "captured_at">[];
  try {
    rows =
      await db.query<
        Pick<SubnetOwnership, "netuid" | "owner_coldkey" | "captured_at">
      >(STORED_OWNERS_SQL);
  } catch {
    return null;
  }
  if (rows.length === 0) return undefined;
  let oldest: number | null = null;
  for (const row of rows) {
    const at = Number(row.captured_at);
    if (!Number.isSafeInteger(at) || at <= 0) return null;
    oldest = oldest === null ? at : Math.min(oldest, at);
  }
  return {
    rows: rows.map(({ netuid, owner_coldkey }) => ({
      netuid: Number(netuid),
      owner_coldkey,
    })),
    captured_at: new Date(oldest!).toISOString(),
  };
}

/**
 * The owner snapshot, or null when it cannot be read.
 *
 * Storage first: the poller's subnet-ownership lane reads every owner from
 * chain state every five minutes. The economics artifact answers where no
 * store holds that table.
 *
 * Null rather than an empty snapshot, so "we could not read who owns what" and
 * "this coldkey owns nothing" stay different answers -- the distinction
 * `owners_observed_at` publishes.
 */
async function readSubnetOwners(
  env: ComposerEnv | null | undefined,
): Promise<SubnetOwnerSnapshot | null> {
  const stored = await readStoredSubnetOwners(env);
  if (stored !== undefined) return stored;
  // BOTH guards, because they catch different failures. readArtifact reports
  // `{ ok: false }` for a miss or a timeout -- but it THROWS when the binding
  // it reaches for is not there at all (`Cannot read properties of null`), and
  // this route has a documented schema-stable floor that a rejection would turn
  // into a 500. Every one of those outcomes means the same thing to a caller:
  // we could not read who owns what, which `owners_observed_at: null` says.
  try {
    const artifact = await readArtifact(env, ECONOMICS_ARTIFACT);
    return artifact.ok ? subnetOwnersFromEconomics(artifact.data) : null;
  } catch {
    return null;
  }
}
