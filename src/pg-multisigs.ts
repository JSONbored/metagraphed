// PostgreSQL implementation of the account-multisigs store (#13166): an
// account's multisigs from the Multisig events the chain core holds
// (ADR 0029 phase 5, migration 0094), each with its composition -- the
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
  "GROUP BY account, counterparty, detail -> 'multisig'";

export function createPgAccountMultisigsStore(database: {
  read: Query;
}): AccountMultisigsStore {
  return {
    async byMember(ss58: string) {
      // Same identity bound the routes enforce; a store must not widen a
      // malformed address into a scan nothing can have asked for.
      const key = finneyKeyHex(ss58);
      if (key === null)
        throw new TypeError("Invalid native account multisigs identity");
      const groups = await database.read.query<MultisigGroupRow>(
        MULTISIG_GROUPS_SQL,
        [NETWORK, key, key, JSON.stringify([{ other_signatories: [key] }])],
      );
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
      return [...multisigs]
        .filter(
          ([multisig, { composition }]) =>
            composition !== null &&
            (multisig === key || composition.signatories.includes(key)),
        )
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, ACCOUNT_MULTISIGS_ROW_CAP)
        .map(([multisig, { composition, newest }]) => ({
          multisig: ss58FromKeyHex(multisig) ?? "",
          threshold: String(composition!.threshold),
          signatories: composition!.signatories.map((s) => ss58FromKeyHex(s)),
          captured_at: newest === null ? null : String(newest),
        }));
    },
  };
}
