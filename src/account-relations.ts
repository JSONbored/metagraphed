// The relation serving builders (ADR 0029 phase 5) -- shared by the REST
// handlers, the GraphQL resolvers and the MCP tools, so the surfaces cannot
// drift. Pure + exported for tests; the loaders resolve the store (the native
// seam in relations-store.ts) and hand the rows in.
//
// A RELATION IS THE CHAIN'S EVENT. Each row is one event the chain core holds
// (migration 0095 derives it as the event lands), served with the keys it
// names, its arguments decoded as the chain-event routes decode them, and
// what its extrinsic adds: the identity a ChainIdentitySet set, and the
// signatories and threshold of a multisig, kept only where their Blake2 hash
// is the event's multisig account.
//
// THE DECLINE IS NULL. With no store bound, `coverage` and the counts are
// null and there are no rows: an empty list would claim the account has no
// relations. `coverage` says which blocks the answer is complete over.
import { blake2b } from "@noble/hashes/blake2.js";
import { decodeChainEventArgs } from "./chain-event-args.ts";
import { decodeDispatchedCallArgs } from "./extrinsics.ts";
import {
  type AdminActionRow,
  IDENTITY_FIELDS,
  RELATION_FAMILIES,
  type RelationCoverage,
  type RelationEventRow,
  type RelationFamily,
  type RelationsCursor,
  type RelationsPage,
  selectedRelationsStore,
} from "./relations-store.ts";
import { RELATIONS_PAGE_DEFAULT, RELATIONS_PAGE_MAX } from "./route-limits.ts";
import { decodeSs58, encodeAccountId32 } from "./ss58.ts";

type Row = Record<string, unknown>;

export { RELATIONS_PAGE_DEFAULT, RELATIONS_PAGE_MAX };

export const isRelationFamily = (value: unknown): value is RelationFamily =>
  typeof value === "string" &&
  (RELATION_FAMILIES as readonly string[]).includes(value);

/** A keyset cursor as the routes spell it: `<block>.<index>`. */
export function parseRelationsCursor(
  value: string | null,
): RelationsCursor | null {
  if (value === null) return null;
  const match = /^(\d{1,15})\.(\d{1,9})$/.exec(value);
  if (!match) throw new TypeError("cursor must be <block>.<index>");
  return { block: Number(match[1]), index: Number(match[2]) };
}

const bytesOf = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));

function ss58(hex: string | null): string | null {
  if (hex === null || !/^[0-9a-f]{64}$/.test(hex)) return null;
  return encodeAccountId32(bytesOf(hex));
}

function blockOf(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function isoOf(ms: unknown): string | null {
  const n = Number(ms);
  return typeof ms === "string" && Number.isSafeInteger(n)
    ? new Date(n).toISOString()
    : null;
}

function coverageOf(value: RelationCoverage | null): Row | null {
  if (value === null) return null;
  const from = blockOf(value.complete_from);
  const through = blockOf(value.complete_through);
  if (from === null || through === null) return null;
  return {
    complete_from: from,
    complete_through: through,
    derived: value.derived === true,
  };
}

const SCALE_LENGTH = (n: number): number[] =>
  n < 64 ? [n << 2] : [((n << 2) | 1) & 0xff, (n << 2) >> 8];

/** pallet_multisig's multi_account_id: blake2_256 of b"modlpy/utilisuba",
 * the sorted signatories as a SCALE Vec<AccountId32> and the threshold as a
 * u16, read as an AccountId32. */
export function multisigAccount(
  signatories: readonly Uint8Array[],
  threshold: number,
): Uint8Array {
  const sorted = [...signatories].sort((a, b) => {
    for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
    return 0;
  });
  const parts = [
    ...new TextEncoder().encode("modlpy/utilisuba"),
    ...SCALE_LENGTH(sorted.length),
    ...sorted.flatMap((key) => [...key]),
    threshold & 0xff,
    (threshold >> 8) & 0xff,
  ];
  return blake2b(Uint8Array.from(parts), { dkLen: 32 });
}

/** The composition among a multisig event's candidates (its `detail.multisig`,
 * migration 0095's multisig_detail) whose hash is the multisig account, the
 * approving account counted among the signatories: the threshold and the
 * signatories' keys as hex, sorted. Null when no candidate hashes to it. */
export function verifiedMultisig(
  candidates: unknown,
  multisig: string | null,
  approving: string | null,
): { threshold: number; signatories: string[] } | null {
  if (!Array.isArray(candidates) || multisig === null) return null;
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const { threshold, other_signatories } = candidate as Row;
    if (
      !Number.isInteger(threshold) ||
      (threshold as number) < 1 ||
      (threshold as number) > 65535 ||
      !Array.isArray(other_signatories) ||
      other_signatories.some(
        (s) => typeof s !== "string" || !/^[0-9a-f]{64}$/.test(s),
      )
    )
      continue;
    const keys = new Set(other_signatories as string[]);
    if (approving !== null) keys.add(approving);
    const signatories = [...keys].sort();
    const hash = multisigAccount(signatories.map(bytesOf), threshold as number);
    if (Buffer.from(hash).toString("hex") === multisig)
      return { threshold: threshold as number, signatories };
  }
  return null;
}

function multisigOf(row: RelationEventRow): Row | null {
  const found = verifiedMultisig(
    (row.detail as Row | null)?.multisig,
    row.account,
    row.counterparty,
  );
  return found === null
    ? null
    : {
        threshold: found.threshold,
        signatories: found.signatories.map((key) => ss58(key)),
      };
}

function identityOf(row: RelationEventRow): Row | null {
  const identity = (row.detail as Row | null)?.identity;
  if (!identity || typeof identity !== "object") return null;
  const out: Row = {};
  for (const field of IDENTITY_FIELDS) {
    const value = (identity as Row)[field];
    out[field] = typeof value === "string" ? value : null;
  }
  return out;
}

function itemOf(row: RelationEventRow): string | null {
  if (
    row.item_hash !== null &&
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(row.item_hash)
  )
    return `0x${row.item_hash}`;
  return row.item_id;
}

export function formatRelationEvent(row: RelationEventRow, publicKey: string) {
  return {
    block_number: blockOf(row.block_number),
    event_index: row.event_index,
    extrinsic_index: row.extrinsic_index,
    observed_at: isoOf(row.produced_at_ms),
    family: row.family,
    pallet: row.pallet,
    method: row.method,
    role: row.account === publicKey ? "account" : "counterparty",
    account: ss58(row.account),
    counterparty: ss58(row.counterparty),
    netuid: row.netuid,
    item: itemOf(row),
    amount: row.amount,
    args: decodeChainEventArgs(row.args, {
      pallet: row.pallet,
      method: row.method,
    }),
    identity: row.family === "identity" ? identityOf(row) : null,
    multisig: row.family === "multisig" ? multisigOf(row) : null,
  };
}

function nextCursor<R extends { block_number: string }>(
  rows: readonly R[],
  index: (row: R) => number,
  limit: number,
): string | null {
  if (rows.length < limit) return null;
  const last = rows[rows.length - 1]!;
  return `${last.block_number}.${index(last)}`;
}

export function buildAccountRelations(
  page: RelationsPage<RelationEventRow> | null,
  account: string,
  publicKey: string,
  options: { family: RelationFamily | null; limit: number },
) {
  return {
    schema_version: 1,
    account,
    family: options.family,
    coverage: page === null ? null : coverageOf(page.coverage),
    limit: options.limit,
    next_cursor:
      page === null
        ? null
        : nextCursor(
            page.rows,
            (r: RelationEventRow) => r.event_index,
            options.limit,
          ),
    event_count: page === null ? null : page.rows.length,
    events:
      page === null
        ? []
        : page.rows.map((row) => formatRelationEvent(row, publicKey)),
  };
}

export function formatAdminAction(row: AdminActionRow) {
  return {
    block_number: blockOf(row.block_number),
    extrinsic_index: row.extrinsic_index,
    observed_at: isoOf(row.produced_at_ms),
    signer: row.signer,
    via: row.via,
    pallet: row.pallet,
    call: row.call,
    netuid: row.netuid,
    success: row.success,
    args: decodeDispatchedCallArgs(row.pallet, row.call, row.args),
  };
}

export function buildAdminActions(
  page: RelationsPage<AdminActionRow> | null,
  options: { netuid: number | null; limit: number },
) {
  return {
    schema_version: 1,
    netuid: options.netuid,
    coverage: page === null ? null : coverageOf(page.coverage),
    limit: options.limit,
    next_cursor:
      page === null
        ? null
        : nextCursor(
            page.rows,
            (r: AdminActionRow) => r.extrinsic_index,
            options.limit,
          ),
    action_count: page === null ? null : page.rows.length,
    actions: page === null ? [] : page.rows.map(formatAdminAction),
  };
}

/** One page of an account's relations, or null when no store is bound or
 * the read failed (the decline). The address must already have been shaped
 * and checksummed by the route. */
export async function loadAccountRelations(
  env: unknown,
  account: string,
  options: {
    family: RelationFamily | null;
    before: RelationsCursor | null;
    limit: number;
  },
): Promise<{
  page: RelationsPage<RelationEventRow>;
  publicKey: string;
} | null> {
  const store = selectedRelationsStore(env);
  const decoded = decodeSs58(account);
  if (!store || !decoded) return null;
  const publicKey = Buffer.from(decoded.publicKey).toString("hex");
  try {
    return { page: await store.account(publicKey, options), publicKey };
  } catch {
    return null;
  }
}

export async function loadAdminActions(
  env: unknown,
  options: {
    netuid: number | null;
    before: RelationsCursor | null;
    limit: number;
  },
): Promise<RelationsPage<AdminActionRow> | null> {
  const store = selectedRelationsStore(env);
  if (!store) return null;
  try {
    return await store.adminActions(options);
  } catch {
    return null;
  }
}
