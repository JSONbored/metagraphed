// PostgreSQL implementation of the account-multisigs store (#13166): an
// account's multisigs from the Multisig events the chain core holds
// (ADR 0029 phase 5, migration 0095), each with its composition -- the
// signatories and threshold a Multisig call in the event's extrinsic named,
// kept only where their hash is the multisig account (src/account-
// relations.ts verifiedMultisig, the rule the relations route serves).
// Handed the read-only `state_views` source, whose search_path is the schema.
//
// Membership is any side of an event: the multisig account itself, the
// signatory that approved or cancelled, or a signatory a composition names
// (the GIN-indexed containment probe, relation_events_signatories), so a
// signatory that never approved anything still finds its multisigs. The
// read groups each multisig's events by (approver, candidate compositions):
// an approver's events repeat one composition, so a group is a handful of
// rows however busy the multisig. The membership bind crosses as JSON TEXT
// with an explicit ::jsonb cast (#10179, validate:pg-json-binds).
//
// The database bounds the read: the groups come ordered by multisig and at
// most ACCOUNT_MULTISIG_GROUPS_CAP of them plus one, so a member of more
// groups than that costs the cap, never every group it is in. When the bound
// is passed, the multisig the row past it names may be missing groups, so it
// is left out rather than served from part of its events.
import { verifiedMultisig } from "./account-relations.ts";
import type { AccountMultisigsStore } from "./account-multisigs-store.ts";
import { finneyKeyHex, ss58FromKeyHex } from "./state-account-keys.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The hard row bound: an account belongs to a handful of multisigs, so one
 * read is capped well above any plausible membership. */
export const ACCOUNT_MULTISIGS_ROW_CAP = 256;

/** The groups one read may return: a multisig's groups are its approvers'
 * (approver, compositions) pairs, a handful each, so sixteen a multisig over
 * the served cap. */
export const ACCOUNT_MULTISIG_GROUPS_CAP = ACCOUNT_MULTISIGS_ROW_CAP * 16;

/** The only network the state schema's relations are derived for. */
const NETWORK = "finney";

/** One (multisig, approver, candidates) group of the SELECT below. */
type MultisigGroupRow = {
  multisig: string;
  approving: string | null;
  candidates: unknown;
  /** The group's newest event's block time, epoch-ms as text. */
  newest_ms: string | null;
};

const MULTISIG_GROUPS_SQL =
  "SELECT encode(account, 'hex') AS multisig, encode(counterparty, 'hex') AS approving, " +
  "detail -> 'multisig' AS candidates, " +
  "(extract(epoch FROM max(produced_at)) * 1000)::bigint::text AS newest_ms " +
  "FROM relation_event_rows " +
  "WHERE network_id = ? AND family = 'multisig' AND account IS NOT NULL " +
  "AND (account = decode(?, 'hex') OR counterparty = decode(?, 'hex') " +
  "OR (detail -> 'multisig') @> ?::jsonb) " +
  "GROUP BY account, counterparty, detail -> 'multisig' " +
  "ORDER BY account, counterparty NULLS FIRST, detail -> 'multisig' LIMIT ?";

export function createPgAccountMultisigsStore(
  database: { read: Query },
  { groupCap = ACCOUNT_MULTISIG_GROUPS_CAP }: { groupCap?: number } = {},
): AccountMultisigsStore {
  if (!Number.isSafeInteger(groupCap) || groupCap < 1)
    throw new TypeError("Invalid native account multisigs group cap");
  return {
    async byMember(ss58: string) {
      // Same identity bound the routes enforce; a store must not widen a
      // malformed address into a scan nothing can have asked for.
      const key = finneyKeyHex(ss58);
      if (key === null)
        throw new TypeError("Invalid native account multisigs identity");
      let groups = await database.read.query<MultisigGroupRow>(
        MULTISIG_GROUPS_SQL,
        [
          NETWORK,
          key,
          key,
          JSON.stringify([{ other_signatories: [key] }]),
          groupCap + 1,
        ],
      );
      if (groups.length > groupCap) {
        // Past the bound: the multisig of the row past it may have more
        // groups than were read, so none of its groups is served.
        const partial = groups[groupCap]!.multisig;
        groups = groups
          .slice(0, groupCap)
          .filter((group) => group.multisig !== partial);
      }
      const multisigs = new Map<
        string,
        {
          composition: { threshold: number; signatories: string[] } | null;
          newest: number | null;
        }
      >();
      for (const group of groups) {
        const entry = multisigs.get(group.multisig) ?? {
          composition: null,
          newest: null,
        };
        entry.composition ??= verifiedMultisig(
          group.candidates,
          group.multisig,
          group.approving,
        );
        const ms = Number(group.newest_ms);
        if (
          group.newest_ms !== null &&
          Number.isSafeInteger(ms) &&
          (entry.newest === null || ms > entry.newest)
        )
          entry.newest = ms;
        multisigs.set(group.multisig, entry);
      }
      // A multisig is served with the composition its hash proves, and only
      // to an account that is the multisig or one of its signatories: a decoy
      // composition beside the real one in a batch names nobody's multisig.
      return (
        [...multisigs]
          .filter(
            ([multisig, { composition }]) =>
              composition !== null &&
              (multisig === key || composition.signatories.includes(key)),
          )
          // Map keys: never equal.
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .slice(0, ACCOUNT_MULTISIGS_ROW_CAP)
          .map(([multisig, { composition, newest }]) => ({
            // Its hash was proven above, so it is a 32-byte key's hex.
            multisig: ss58FromKeyHex(multisig)!,
            threshold: String(composition!.threshold),
            signatories: composition!.signatories.map((s) => ss58FromKeyHex(s)),
            captured_at: newest === null ? null : String(newest),
          }))
      );
    },
  };
}
