// Which registration a state.subnets row belongs to (migration 0148).
//
// NetworkRegisteredAt is the block a netuid was registered at, but it is
// storage, not an event: a runtime upgrade can rewrite it under a subnet that
// never left (blocks 1,404,224 and 1,404,225 did, for netuids 11 and 1, one of
// them to a block thirteen days ahead). A new value alone is therefore no
// registration. One is:
//
//   - a netuid that was absent and is now present, or
//   - a NetworkAdded event of the netuid at the very block the value names.
//
// Any other new value is a rewrite. The row stays in the registration it
// continues: `registered_at_block` keeps the block that registration began at,
// which every reader takes for the start of the subnet's life, and
// `chain_registered_at` holds the value the chain now answers with, which is
// what the chain itself ranks and compares by. It is NULL wherever the two are
// the same.
//
// A removal needs no rule here. A netuid is removed when a pass no longer
// holds it, whether or not the runtime said so in an event.
import type { z } from "zod";
import type {
  StateSync,
  SubnetsSyncSchema,
} from "../../schemas-src/state-sync.ts";
import { STATE_SYNC_BUSY, type StateSyncQuery } from "../state-sync-store.ts";
import { fail, netuidScope } from "./state-sync-sql.ts";

type SubnetsPass = z.infer<typeof SubnetsSyncSchema>;

export interface SettledRegistration {
  registered_at_block: number;
  chain_registered_at: number | null;
}

/** A row as a producer read it: `registered_at_block` is the chain's value. */
interface ReadRow {
  netuid: number;
  registered_at_block: number;
  valid_from: number;
  valid_to: number | null;
}

/** What the netuid held before a row. */
interface Prior extends SettledRegistration {
  valid_from: number;
  valid_to: number | null;
}

const chainValue = (row: SettledRegistration) =>
  row.chain_registered_at ?? row.registered_at_block;

/** Whether `row` carries straight on from `prior`: the netuid never left. */
const continues = (prior: Prior | undefined, from: number): prior is Prior =>
  prior !== undefined && (prior.valid_to === null || prior.valid_to === from);

/** The NetworkAdded events of the blocks a chunk's new values name. */
export interface RegistrationEvidence {
  /** The blocks whose events were read. */
  read: ReadonlySet<number>;
  /** `netuid:block` of each event. */
  added: ReadonlySet<string>;
}

/** Event blocks read at once. */
const EVIDENCE_BLOCKS = 32;

/** The blocks that would be a registration's if the chain announced it there:
 * each new value of a netuid that never left, that is later than what the
 * netuid held and that the chain had reached. */
function candidateBlocks(
  rows: readonly ReadRow[],
  held: ReadonlyMap<number, Prior>,
): number[] {
  const candidates = new Set<number>();
  const last = new Map(held);
  for (const row of rows) {
    const { netuid, registered_at_block: value, valid_from } = row;
    const prior = last.get(netuid);
    if (
      continues(prior, valid_from) &&
      value !== chainValue(prior) &&
      value > prior.valid_from &&
      value <= valid_from
    )
      candidates.add(value);
    last.set(netuid, { ...row, chain_registered_at: null });
  }
  return [...candidates].sort((a, b) => a - b);
}

async function readEvidence(
  chain: StateSyncQuery,
  blocks: readonly number[],
): Promise<RegistrationEvidence> {
  const added = new Set<string>();
  const evidence = { read: new Set(blocks), added };
  if (blocks.length === 0) return evidence;
  const range = [blocks[0], blocks[blocks.length - 1]];
  const [covered] = await chain.query(
    "SELECT 1 AS covered FROM coverage WHERE network_id = 'finney' AND family = 'events' " +
      "AND complete_from <= ? AND complete_through >= ?",
    range,
  );
  // Without the block's events a rewrite and a registration look the same.
  // The producer posts the chunk again later.
  if (!covered)
    fail(
      STATE_SYNC_BUSY,
      `the chain core does not hold the events of blocks ${range.join(" to ")} yet`,
    );
  for (let i = 0; i < blocks.length; i += EVIDENCE_BLOCKS) {
    const rows = await chain.query<{ block: string; args: unknown }>(
      "SELECT e.block_number::text AS block, e.args FROM unnest(?::bigint[]) AS w(block) " +
        "JOIN event_kinds k ON k.pallet = 'SubtensorModule' AND k.name = 'NetworkAdded' " +
        "JOIN LATERAL (SELECT block_number, args FROM events WHERE network_id = 'finney' " +
        "AND kind = k.kind AND block_number = w.block) e ON true",
      [blocks.slice(i, i + EVIDENCE_BLOCKS).map(String)],
    );
    for (const { block, args } of rows) {
      // NetworkAdded carries [NetUid, mechanism]. NetUid may be wrapped.
      const id = Array.isArray(args) ? args[0] : null;
      added.add(`${Array.isArray(id) ? id[0] : id}:${block}`);
    }
  }
  return evidence;
}

/** A live pass's rows, as rows that begin at its block. */
export const passRows = (body: SubnetsPass): ReadRow[] =>
  body.rows.map((row) => ({
    ...row,
    valid_from: body.block_number,
    valid_to: null,
  }));

/** What a chunk's transaction needs to know from the chain core, read before
 * it opens so that it never waits for another source while it holds a lock. */
export async function registrationEvidence(
  state: StateSyncQuery,
  chain: StateSyncQuery,
  body: StateSync,
): Promise<RegistrationEvidence> {
  if (body.family === "subnets")
    return readEvidence(
      chain,
      candidateBlocks(
        passRows(body),
        await newestRows(state, netuidScope(body.range).scopeValues),
      ),
    );
  return readEvidence(
    chain,
    body.family === "subnet-history"
      ? candidateBlocks(body.subnets, new Map())
      : [],
  );
}

/**
 * Each row's registration, in the rows' order. `rows` are oldest first within
 * a netuid; `held` is what each netuid held before its first row; `from` is
 * the first block the rows could begin at, so a first row past it says the
 * netuid was absent until then (null when the rows cannot say that).
 */
export function settleRegistrations(
  rows: readonly ReadRow[],
  held: ReadonlyMap<number, Prior>,
  from: number | null,
  evidence: RegistrationEvidence,
): SettledRegistration[] {
  if (candidateBlocks(rows, held).some((block) => !evidence.read.has(block)))
    fail(
      STATE_SYNC_BUSY,
      "another pass wrote the subnets while the chain core was read",
    );
  const newest = new Map(held);
  return rows.map((row) => {
    const { netuid, registered_at_block: value, valid_from, valid_to } = row;
    const prior = newest.get(netuid);
    const left = prior?.valid_to;
    // Present, and present before: a new value is a registration only where
    // the chain announced it. Absent, then present: the value dates it, unless
    // it names a block the netuid was not there at, and then it began where it
    // was first seen.
    let began: number;
    if (continues(prior, valid_from))
      began =
        value !== chainValue(prior) && evidence.added.has(`${netuid}:${value}`)
          ? value
          : prior.registered_at_block;
    else {
      const absent =
        left ?? (from !== null && valid_from > from ? Math.max(from, 1) : 0);
      began = value >= absent ? value : valid_from;
    }
    const settled = {
      registered_at_block: began,
      chain_registered_at: value === began ? null : value,
    };
    newest.set(netuid, { ...settled, valid_from, valid_to });
    return settled;
  });
}

/** Give each row that repeats a rewritten value the registration it belongs
 * to: the live rows after a history walk that saw the rewrite, and any row
 * written by an image that did not know the rule. */
export const joinRewritten = (
  tx: StateSyncQuery,
  scopeValues: readonly unknown[],
) =>
  tx.query(
    "UPDATE subnets t SET registered_at_block = p.registered_at_block, " +
      "chain_registered_at = t.registered_at_block FROM subnets p " +
      "WHERE t.netuid BETWEEN ? AND ? AND t.chain_registered_at IS NULL " +
      "AND p.netuid = t.netuid AND p.valid_from < t.valid_from " +
      "AND p.chain_registered_at = t.registered_at_block",
    [...scopeValues],
  );

/** The newest row of every netuid in the range. */
export async function newestRows(
  tx: StateSyncQuery,
  scopeValues: readonly unknown[],
): Promise<Map<number, Prior>> {
  const rows = await tx.query<
    Record<"valid_from" | "registered", string> &
      Record<"valid_to" | "chain", string | null> & { netuid: number }
  >(
    "SELECT DISTINCT ON (netuid) netuid, valid_from::text AS valid_from, valid_to::text AS valid_to, " +
      "registered_at_block::text AS registered, chain_registered_at::text AS chain " +
      // Qualified, so the sort is by the block and not by its text.
      "FROM subnets s WHERE netuid BETWEEN ? AND ? ORDER BY s.netuid, s.valid_from DESC",
    [...scopeValues],
  );
  const block = (value: string | null) =>
    value === null ? null : Number(value);
  return new Map(
    rows.map((row) => [
      row.netuid,
      {
        valid_from: Number(row.valid_from),
        valid_to: block(row.valid_to),
        registered_at_block: Number(row.registered),
        chain_registered_at: block(row.chain),
      },
    ]),
  );
}
