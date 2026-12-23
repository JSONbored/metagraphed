// How each registration of a netuid entered the chain: the event that added
// it, the extrinsic that asked for it, and the account that call ran as,
// checked against the owner the state schema held at the block.
//
// WHO REGISTERED IS NOT WHO SIGNED. A multisig's registration is signed by
// its last approver, and a proxy's by the delegate; the owner is the account
// the inner call ran as. The call tree is walked for it: a proxy runs as the
// account it names, a batch as its caller, a multisig as the account its
// MultisigExecuted event names. Any other wrapper changes the origin in a way
// that is not read here, and the answer says so instead of naming the signer.
//
// A FAILED CALL LEAVES NO EVENT. The runtime rolls back a failed dispatch
// with its events, so a held NetworkAdded is a registration that succeeded,
// even inside a batch or a multisig that reported other failures.
//
// A REGISTRATION CAN WAIT. At the subnet limit the request prunes a subnet
// and queues; NetworkAdded follows some blocks later, outside any extrinsic.
// The request is then the NetworkRegistrationQueued event, which carries the
// account the runtime accepted as the origin.
import { decodeChainEventArgs } from "../chain-event-args.ts";
import { CHAIN_CORE_EXTRINSIC_ROW } from "../chain-core-read.ts";
import { formatExtrinsic } from "../extrinsics.ts";
import type {
  SubnetOpening,
  SubnetOpeningRequest,
  SubnetTimelineRead,
  SubnetTimelineSubnetRow,
} from "../subnet-state-store.ts";
import { armReads, armsOf } from "./block-arms.ts";

type Row = Record<string, unknown>;

interface Query {
  query<T>(text: string, values: unknown[]): Promise<T[]>;
}

/** How long before its NetworkAdded a queued request is looked for: a week
 * of blocks. A cleanup queue takes minutes. */
const QUEUE_BLOCKS = 7 * 7_200;

const ADDED_ARM =
  "SELECT block_number, event_index, extrinsic_index, kind, args FROM events " +
  "WHERE network_id = 'finney' AND block_number = ? AND kind = ANY(ARRAY(" +
  "SELECT kind FROM event_kinds WHERE (pallet, name) IN " +
  "(('SubtensorModule', 'NetworkAdded'), ('Multisig', 'MultisigExecuted'))))";

/** (a block an arm) */
const addedSql = (read: readonly number[]) =>
  "SELECT b.block_number::text AS block, '0x' || encode(b.block_hash, 'hex') AS hash, " +
  "e.event_index, e.extrinsic_index, k.name AS method, e.args " +
  `FROM (${armsOf(read, ADDED_ARM)}) e ` +
  "JOIN blocks b ON b.network_id = 'finney' AND b.block_number = e.block_number " +
  "JOIN event_kinds k ON k.kind = e.kind " +
  "ORDER BY e.block_number, e.event_index";

const QUEUED_SQL =
  "SELECT e.block_number::text AS block, e.event_index, e.extrinsic_index, e.args " +
  "FROM events e WHERE e.network_id = 'finney' AND e.kind = " +
  "(SELECT kind FROM event_kinds WHERE pallet = 'SubtensorModule' AND name = 'NetworkRegistrationQueued') " +
  "AND e.block_number BETWEEN ? AND ? ORDER BY e.block_number DESC, e.event_index DESC LIMIT 256";

const EXTRINSIC_SQL =
  CHAIN_CORE_EXTRINSIC_ROW +
  " WHERE x.network_id = 'finney' AND x.block_number = ? AND x.extrinsic_index = ?";

interface EventRow {
  block: string;
  hash: string;
  event_index: number;
  extrinsic_index: number | null;
  method: string;
  args: unknown;
}

/** One registration call found in an extrinsic. */
export interface RegistrationCall {
  hotkey: string | null;
  account: string | null;
  via: string[];
}

const text = (value: unknown) =>
  typeof value === "string" && value ? value : null;

const record = (value: unknown): Row | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : null;

/** A call's arguments by name: the top level lists `{name, value}` pairs, a
 * nested call holds an object. */
function argumentsOf(value: unknown): Row {
  if (!Array.isArray(value)) return record(value) ?? {};
  return Object.fromEntries(
    value.flatMap((entry) => {
      const field = record(entry);
      return text(field?.name) ? [[field!.name as string, field!.value]] : [];
    }),
  );
}

const REGISTER = new Set([
  "register_network",
  "register_network_with_identity",
]);
const SAME_ORIGIN = new Set([
  "batch",
  "batch_all",
  "force_batch",
  "with_weight",
]);

/** Every registration call in a decoded call tree, with the account each
 * runs as: null where a wrapper's effect on the origin is not read. */
export function registrationCalls(
  call: Row,
  account: string | null,
  multisig: string | null,
  via: string[] = [],
): RegistrationCall[] {
  const pallet = String(call.call_module);
  const name = String(call.call_function);
  const args = argumentsOf(call.call_args);
  if (pallet === "SubtensorModule")
    return REGISTER.has(name)
      ? [{ hotkey: text(args.hotkey), account, via }]
      : [];
  const inner =
    pallet === "Proxy"
      ? text(args.real)
      : pallet === "Multisig"
        ? multisig
        : pallet === "Utility" && SAME_ORIGIN.has(name)
          ? account
          : null;
  const calls = Array.isArray(args.calls) ? args.calls : [args.call];
  return calls.flatMap((entry) => {
    const next = record(entry);
    return next
      ? registrationCalls(next, inner, multisig, [...via, `${pallet}.${name}`])
      : [];
  });
}

/** The first number of a `[netuid]`-wrapped or bare event argument. */
function netuidOf(args: unknown): unknown {
  const value = Array.isArray(args) ? args[0] : null;
  return Array.isArray(value) ? value[0] : value;
}

/** Each registration's first state row: the owner it opened with. */
function openingRows(read: SubnetTimelineRead): SubnetTimelineSubnetRow[] {
  return read.subnets.filter(
    (row, index) =>
      row.registered_at_block !== read.subnets[index - 1]?.registered_at_block,
  );
}

export async function readSubnetOpenings(
  chain: Query,
  netuid: number,
  read: SubnetTimelineRead,
): Promise<SubnetOpening[]> {
  const rows = openingRows(read);
  const events: EventRow[] = [];
  for (const blocks of armReads(rows.map((row) => row.registered_at_block)))
    events.push(...(await chain.query<EventRow>(addedSql(blocks), blocks)));

  /** The extrinsic's signer and the registration calls it holds. */
  async function extrinsic(
    block: number,
    index: number,
    multisig: string | null,
  ) {
    const [held] = await chain.query<Row>(EXTRINSIC_SQL, [block, index]);
    const call = formatExtrinsic(held) as Row | null;
    const signer = text(call?.signer);
    return {
      signer,
      calls: call ? registrationCalls(call, signer, multisig) : [],
    };
  }

  async function open(row: SubnetTimelineSubnetRow): Promise<SubnetOpening> {
    const block = row.registered_at_block;
    const here = events.filter((event) => Number(event.block) === block);
    const added = here.find(
      (event) =>
        event.method === "NetworkAdded" && netuidOf(event.args) === netuid,
    );
    const at = read.times[block];
    const opening = (
      status: SubnetOpening["status"],
      reason: string | null,
      request: SubnetOpeningRequest | null = null,
    ): SubnetOpening => ({
      registered_at_block: block,
      block_hash: added?.hash ?? null,
      observed_at: at === undefined ? null : new Date(at).toISOString(),
      owner_coldkey: row.owner_coldkey,
      owner_hotkey: row.owner_hotkey,
      status,
      reason,
      added_event_index: added?.event_index ?? null,
      request,
    });
    if (!added)
      return opening(
        "not-held",
        "No NetworkAdded event is held for this registration.",
      );

    if (added.extrinsic_index === null) {
      const queued = await chain.query<Omit<EventRow, "hash" | "method">>(
        QUEUED_SQL,
        [Math.max(0, block - QUEUE_BLOCKS), block],
      );
      const event = queued.find((candidate) => {
        const args = decodeChainEventArgs(candidate.args) as Row | null;
        return (
          args?.coldkey === row.owner_coldkey &&
          args.hotkey === row.owner_hotkey
        );
      });
      if (!event || event.extrinsic_index === null)
        return opening(
          "unresolved",
          "The chain added this subnet outside any extrinsic, and no queued request for its owner is held.",
        );
      const height = Number(event.block);
      const { signer, calls } = await extrinsic(
        height,
        event.extrinsic_index,
        null,
      );
      return opening("confirmed", null, {
        block_number: height,
        extrinsic_index: event.extrinsic_index,
        event_index: event.event_index,
        signer,
        via: calls[0]?.via ?? [],
        // The event carries the origin the runtime accepted.
        effective_coldkey: row.owner_coldkey,
      });
    }

    const executed = here.filter(
      (event) =>
        event.method === "MultisigExecuted" &&
        event.extrinsic_index === added.extrinsic_index,
    );
    // Two multisig calls in one extrinsic: which one ran this is not read.
    const multisig =
      executed.length === 1
        ? text(
            (decodeChainEventArgs(executed[0]!.args) as Row | null)?.multisig,
          )
        : null;
    const { signer, calls } = await extrinsic(
      block,
      added.extrinsic_index,
      multisig,
    );
    const matching = calls.filter(
      (call) => row.owner_hotkey === null || call.hotkey === row.owner_hotkey,
    );
    const accounts = new Set(matching.map((call) => call.account));
    const [account] = accounts;
    const known = accounts.size === 1 ? account! : null;
    const request: SubnetOpeningRequest = {
      block_number: block,
      extrinsic_index: added.extrinsic_index,
      event_index: null,
      signer,
      via: known === null ? [] : matching[0]!.via,
      effective_coldkey: known,
    };
    if (known === row.owner_coldkey) return opening("confirmed", null, request);
    return opening(
      "unresolved",
      known === null
        ? "The account the registration call ran as could not be read from its extrinsic."
        : "The account the registration call ran as is not the first owner the chain state held for this registration.",
      request,
    );
  }

  const openings: SubnetOpening[] = [];
  for (const row of rows) openings.push(await open(row));
  return openings;
}
