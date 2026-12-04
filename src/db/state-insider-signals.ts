// A subnet's insider-signal inputs from the state schema and the chain core,
// behind src/insider-signals-store.ts.
//
// Two sources, each the schema's search_path:
//
// - `state`: each UTC day's last epoch over the window
//   (state.metagraph_epochs, the (netuid, block_time DESC) index), the UID
//   holders at each of those blocks (state.neuron_registrations, the rows
//   valid there), the current weights (state.weights, mechanism 0's index is
//   the netuid), the recent registrations and the subnet's own registration
//   block (state.subnets).
// - `chain`: for every current UID coldkey and recent registrant, the first
//   account the transfer spans hold it receiving TAO from
//   (chain.transfer_pair_spans by recipient, oldest span first), and that
//   funder's distinct recipients over its newest spans in the hub window (by
//   sender, newest first, capped), with the account-event window
//   (chain.coverage).
//
// Null until the producer has observed the subnets and metagraph families,
// and for a subnet with no epoch, so an unfilled table is the decline and
// never "no insiders".

import {
  INSIDER_DAYS,
  INSIDER_FUNDER_CAP,
  INSIDER_HUB_WINDOW_BLOCKS,
  INSIDER_REGISTRANT_CAP,
  INSIDER_REGISTRANT_WINDOW_BLOCKS,
  type InsiderDay,
  type InsiderFunder,
  type InsiderSignalsStore,
} from "../insider-signals-store.ts";
import { ss58FromKeyHex } from "../state-account-keys.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The only network the chain core's transfer spans are read for. */
const NETWORK = "finney";

/** A transfer span is 1,000 blocks (migration 0105). */
const SPAN_BLOCKS = 1000;

/** The most of a funder's newest spans its recipients are counted over. */
const HUB_SPAN_SCAN = 5000;

const ms = (column: string) =>
  `(extract(epoch FROM ${column}) * 1000)::bigint::text`;

const utcDay = "to_char(block_time AT TIME ZONE 'UTC', 'YYYY-MM-DD')";

function checkNetuid(netuid: number) {
  if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
    throw new TypeError("Invalid native insider signals subnet");
}

/** The families every read rests on. */
const REQUIRED = ["subnets", "metagraph"] as const;

/** (netuid, netuid): each UTC day's last epoch over the window, newest day
 * first, anchored to the subnet's newest epoch. */
const DAYS_SQL =
  "SELECT day, block::text AS block, captured, validator_permit, dividends, incentive, stake FROM (" +
  `SELECT DISTINCT ON (${utcDay}) ${utcDay} AS day, block_number AS block, ` +
  `${ms("block_time")} AS captured, validator_permit, dividends, incentive, ` +
  "total_stake::text[] AS stake FROM metagraph_epochs WHERE netuid = ? " +
  "AND block_time > (SELECT max(block_time) FROM metagraph_epochs WHERE netuid = ?) " +
  `- interval '${INSIDER_DAYS} days' ORDER BY ${utcDay} DESC, block_time DESC) d ORDER BY day DESC`;

/** (blocks, netuid): who held each UID at each day's block. */
const HOLDERS_SQL =
  "SELECT d.block::text AS block, r.uid, encode(r.hotkey, 'hex') AS hotkey, " +
  "encode(r.coldkey, 'hex') AS coldkey FROM unnest(?::bigint[]) AS d(block) " +
  "JOIN neuron_registrations r ON r.netuid = ? AND r.valid_from <= d.block " +
  "AND (r.valid_to IS NULL OR r.valid_to > d.block)";

/** (netuid): the current weights, mechanism 0. */
const WEIGHTS_SQL =
  "SELECT uid, targets, weights FROM weights WHERE netuid_index = ? AND valid_to IS NULL ORDER BY uid";

/** (netuid, from block): each registration since the block, oldest first. */
const REGISTRANTS_SQL =
  "SELECT DISTINCT ON (registered_at_block, uid) uid, registered_at_block::text AS block, " +
  "encode(hotkey, 'hex') AS hotkey, encode(coldkey, 'hex') AS coldkey " +
  "FROM neuron_registrations WHERE netuid = ? AND registered_at_block >= ? " +
  `ORDER BY registered_at_block, uid, valid_from LIMIT ${INSIDER_REGISTRANT_CAP}`;

/** (netuid): the current registration's block. */
const SUBNET_SQL =
  "SELECT registered_at_block::text AS block FROM subnets WHERE netuid = ? AND valid_to IS NULL";

/** (network): the account-event window the spans fold. */
const COVERAGE_SQL =
  "SELECT complete_from::text AS floor, complete_through::text AS head FROM chain.coverage " +
  "WHERE network_id = ? AND family = 'account_events'";

/** (coldkey hexes as JSON, network, network, hub span floor): each
 * coldkey's oldest inbound span's sender, and that sender's distinct
 * recipients over its newest spans since the floor. */
const FUNDERS_SQL =
  "SELECT encode(k.pk, 'hex') AS coldkey, encode(fa.public_key, 'hex') AS funder, " +
  "f.first_block::text AS first_block, h.recipients::text AS recipients " +
  "FROM (SELECT decode(value, 'hex') AS pk FROM jsonb_array_elements_text(?::jsonb)) k " +
  "LEFT JOIN chain.accounts a ON a.public_key = k.pk " +
  "LEFT JOIN LATERAL (SELECT s.sender, s.first_block FROM chain.transfer_pair_spans s " +
  "WHERE s.network_id = ? AND s.recipient = a.account AND s.sender IS NOT NULL " +
  "AND s.sender <> a.account ORDER BY s.span, s.first_block LIMIT 1) f ON a.account IS NOT NULL " +
  "LEFT JOIN chain.accounts fa ON fa.account = f.sender " +
  "LEFT JOIN LATERAL (SELECT count(DISTINCT x.recipient) AS recipients FROM (" +
  "SELECT y.recipient FROM chain.transfer_pair_spans y WHERE y.network_id = ? " +
  "AND y.sender = f.sender AND y.span >= ? AND y.recipient IS NOT NULL " +
  `ORDER BY y.span DESC LIMIT ${HUB_SPAN_SCAN}) x) h ON f.sender IS NOT NULL`;

type DayRow = {
  day: string;
  block: string;
  captured: string;
  validator_permit: boolean[];
  dividends: number[];
  incentive: number[];
  stake: string[];
};
type HolderRow = {
  block: string;
  uid: number;
  hotkey: string;
  coldkey: string;
};
type WeightRow = { uid: number; targets: number[]; weights: number[] };
type RegistrantRow = {
  uid: number;
  block: string;
  hotkey: string;
  coldkey: string;
};
type FunderRow = {
  coldkey: string;
  funder: string | null;
  first_block: string | null;
  recipients: string | null;
};

const whole = (value: unknown): number | null =>
  value == null ? null : Number(value);

async function observedFamilies(state: Query, families: readonly string[]) {
  const rows = await state.query<{ family: string }>(
    "SELECT family FROM observations WHERE family = ANY(?::text[])",
    [[...families]],
  );
  return new Set(rows.map((row) => row.family));
}

export function createStateInsiderSignalsStore(
  state: Query,
  chain: Query,
): InsiderSignalsStore {
  return Object.freeze({
    async inputs(netuid: number) {
      checkNetuid(netuid);
      const seen = await observedFamilies(state, [...REQUIRED, "weights"]);
      if (!REQUIRED.every((family) => seen.has(family))) return null;
      const dayRows = await state.query<DayRow>(DAYS_SQL, [netuid, netuid]);
      if (dayRows.length === 0) return null;
      const newest = dayRows[0]!;
      const head = Number(newest.block);

      // Every key is crossed once: a subnet's keys repeat across its days.
      const addresses = new Map<string, string>();
      const ss58 = (hex: string) => {
        let address = addresses.get(hex);
        if (address === undefined) {
          address = ss58FromKeyHex(hex) as string;
          addresses.set(hex, address);
        }
        return address;
      };

      const [holders, weightRows, registrantRows, [subnet]] = await Promise.all(
        [
          state.query<HolderRow>(HOLDERS_SQL, [
            dayRows.map((row) => row.block),
            netuid,
          ]),
          seen.has("weights")
            ? state.query<WeightRow>(WEIGHTS_SQL, [netuid])
            : Promise.resolve(null),
          state.query<RegistrantRow>(REGISTRANTS_SQL, [
            netuid,
            Math.max(0, head - INSIDER_REGISTRANT_WINDOW_BLOCKS),
          ]),
          state.query<{ block: string }>(SUBNET_SQL, [netuid]),
        ],
      );

      const byBlock = new Map<string, Map<number, HolderRow>>();
      for (const row of holders) {
        const uids = byBlock.get(row.block) ?? new Map<number, HolderRow>();
        uids.set(Number(row.uid), row);
        byBlock.set(row.block, uids);
      }
      const days: InsiderDay[] = dayRows.map((row) => {
        const uids = byBlock.get(row.block) ?? new Map<number, HolderRow>();
        return {
          day: row.day,
          block_number: Number(row.block),
          // A UID nobody held at the block (a pruned slot) carries no key, so
          // it is no one's share.
          neurons: row.stake.flatMap((stake, uid) => {
            const holder = uids.get(uid);
            return holder
              ? [
                  {
                    uid,
                    hotkey: ss58(holder.hotkey),
                    coldkey: ss58(holder.coldkey),
                    validator_permit: row.validator_permit[uid] === true,
                    stake: Number(stake),
                    dividends: Number(row.dividends[uid] ?? 0),
                    incentive: Number(row.incentive[uid] ?? 0),
                  },
                ]
              : [];
          }),
        };
      });

      const registrants = registrantRows.map((row) => ({
        uid: Number(row.uid),
        hotkey: ss58(row.hotkey),
        coldkey: ss58(row.coldkey),
        block_number: Number(row.block),
      }));

      // The funders of every current UID coldkey and recent registrant.
      const [coverage] = await chain.query<{
        floor: string | null;
        head: string | null;
      }>(COVERAGE_SQL, [NETWORK]);
      let funders: InsiderFunder[] | null = null;
      if (coverage && coverage.head !== null) {
        const coldkeys = [
          ...new Set([
            ...[...(byBlock.get(newest.block)?.values() ?? [])].map(
              (row) => row.coldkey,
            ),
            ...registrantRows.map((row) => row.coldkey),
          ]),
        ].slice(0, INSIDER_FUNDER_CAP);
        const hubFloor = Math.max(
          0,
          Math.floor(
            (Number(coverage.head) - INSIDER_HUB_WINDOW_BLOCKS) / SPAN_BLOCKS,
          ),
        );
        funders =
          coldkeys.length === 0
            ? []
            : (
                await chain.query<FunderRow>(FUNDERS_SQL, [
                  JSON.stringify(coldkeys),
                  NETWORK,
                  NETWORK,
                  hubFloor,
                ])
              ).map((row) => ({
                coldkey: ss58(row.coldkey),
                funder: row.funder === null ? null : ss58(row.funder),
                first_block: whole(row.first_block),
                funder_recipients: whole(row.recipients),
              }));
      }

      return {
        block_number: head,
        captured_ms: Number(newest.captured),
        registered_at_block: whole(subnet?.block),
        days,
        weights:
          weightRows === null
            ? null
            : weightRows.map((row) => ({
                uid: Number(row.uid),
                targets: row.targets.map(Number),
                weights: row.weights.map(Number),
              })),
        registrants,
        registrants_capped: registrantRows.length >= INSIDER_REGISTRANT_CAP,
        funders,
        funders_from: whole(coverage?.floor),
      };
    },
  });
}
