// Where one subnet's emission goes, for the component's tests and for the
// browser sweep, whose recordings predate the route. The slots sum to one and
// the parts of the miner and validator slots sum to theirs. The addresses are
// repeated bytes, so they belong to nobody.
import type { ApiSchema, SubnetTreasury } from "../../../src/lib/metagraphed/types";

type Answer = ApiSchema<"SubnetEmissionRecipientsArtifact">;
type Part = Answer["parts"][number]["part"];

const ALPHA_DAY = 7200;
const OWNER = "5C62Ck4UrFPiBtoCmeSrgF7x9yv9mn38446dhCpsi2mLHiFT";
const TREASURY = "5C7LYpP2ZH3tpKbvVvwiVe54AapxErdPBbvkYhe6y9ZBkqWt";
const SWAPPED = "5C8etthaGJi5SkQeEDSaK32ABBjkhwDeK9ksQCTLEGM3EH14";
const PAID = "5C9yEy27yLNG5BDMxVwS8RyGBneZB1ouShazFhGZVP8thK5z";
export const LARGEST = [
  "5CBHb3LfgN2Shc25gnSHwpvNCPZMe6QAaFR77C5nkVvkAK1o",
  "5CCbw7fDPPgdL2poR4w9mDsUCzUA7AzRhoFDxgu21cibdUmW",
  "5CDvHBym6RLoxTdX9MS1acpaDbNxaFagqM5LpBiFGjWT6o1n",
];

const part = (id: Part, of: Answer["parts"][number]["of"], share: number) => ({
  part: id,
  of,
  share,
  alpha_day: share * ALPHA_DAY,
});
const account = (
  id: Part,
  coldkey: string,
  uids: number[],
  share: number,
  links: Answer["accounts"][number]["links"] = [],
): Answer["accounts"][number] => ({
  part: id,
  coldkey,
  uids,
  hotkeys: uids.map(() => coldkey),
  share,
  alpha_day: share * ALPHA_DAY,
  links,
});
/** A day on which the treasury took `treasury` of the emission and the other
 * miners the rest of what the two share. */
const day = (date: string, treasury: number): Answer["points"][number] => ({
  day: date,
  epochs: 20,
  alpha_day: ALPHA_DAY,
  parts: (
    [
      ["owner", 0.18],
      ["validators", 0.41],
      ["miners", 0.41],
      ["burned", 0],
      ["recycled", 0],
      ["gamma", 0],
      ["owner_validators", 0.205],
      ["other_validators", 0.205],
      ["validators_not_attributed", 0],
      ["treasury", treasury],
      ["other_miners", 0.3 - treasury],
      ["same_owner", 0.02],
      ["paid_by_owner", 0.04],
      ["withheld", 0.04],
      ["miners_not_attributed", 0.01],
    ] as const
  ).map(([id, share]) => ({ part: id, share })),
});
const split = (valid_from: number, miners: number): Answer["splits"][number] => ({
  valid_from,
  owner: 0.18,
  validators: 0.41,
  miners,
  burned: 0.41 - miners,
  recycled: 0,
  gamma: 0,
});

export const emissionRecipients = (netuid: number): Answer => ({
  schema_version: 1,
  netuid,
  window: "7d",
  window_days: 7,
  observed_block: 9_784_100,
  captured_at: "2026-12-23T08:00:00.000Z",
  epochs: { count: 40, first_block: 9_770_000, last_block: 9_784_099 },
  owner_coldkey: OWNER,
  treasury_label: "treasury",
  owner_links_read: true,
  miners_paid: 60,
  paid_beside_many: 0,
  alpha_day: ALPHA_DAY,
  price: {
    block_number: 9_784_100,
    observed_at: "2026-12-23T08:00:00.000Z",
    alpha_price_tao: 0.01,
    tao_usd: 200,
  },
  splits: [split(9_700_000, 0.41)],
  parts: [
    part("owner", null, 0.18),
    part("validators", null, 0.41),
    part("miners", null, 0.41),
    part("burned", null, 0),
    part("recycled", null, 0),
    part("gamma", null, 0),
    part("owner_validators", "validators", 0.205),
    part("other_validators", "validators", 0.205),
    part("validators_not_attributed", "validators", 0),
    part("treasury", "miners", 0.2),
    part("largest_miners", "miners", 0.09),
    part("other_miners", "miners", 0.01),
    part("same_owner", "miners", 0.02),
    part("paid_by_owner", "miners", 0.04),
    part("withheld", "miners", 0.04),
    part("miners_not_attributed", "miners", 0.01),
  ],
  accounts: [
    account("owner_validators", OWNER, [1], 0.205),
    account("treasury", TREASURY, [70, 71], 0.2),
    account("largest_miners", LARGEST[0]!, [2], 0.05),
    account("largest_miners", LARGEST[1]!, [3], 0.03),
    account("largest_miners", LARGEST[2]!, [4], 0.01),
    account("same_owner", SWAPPED, [5], 0.02, [
      {
        relation: "predecessor",
        method: "ColdkeySwapped",
        block_number: 9_000_000,
        event_index: 3,
        last_block: null,
        transfers: null,
        amount_rao: null,
        source_url: "https://metagraph.sh/events/9000000/3",
        observed_at: null,
      },
    ]),
    account("paid_by_owner", PAID, [6], 0.04, [
      {
        relation: "funded-by-owner",
        method: "Transfer",
        block_number: 9_100_000,
        event_index: 4,
        last_block: 9_200_000,
        transfers: 2,
        amount_rao: "9000000000",
        source_url: "https://metagraph.sh/events/9100000/4",
        observed_at: "2026-12-01T00:00:00.000Z",
      },
      {
        relation: "stake-from-owner",
        method: "StakeTransferred",
        block_number: 9_150_000,
        event_index: 7,
        last_block: 9_150_000,
        transfers: 1,
        amount_rao: null,
        source_url: "https://metagraph.sh/events/9150000/7",
        observed_at: "2026-12-05T00:00:00.000Z",
      },
    ]),
    account("withheld", OWNER, [9], 0.04),
  ],
  owner_validator_split: { take: 0.0369, own_stake: 0.0681, stakers: 0.1 },
  points: [day("2026-12-23", 0.2), day("2026-12-22", 0.15)],
});

/** The same subnet when one miner is all that its miner slot pays. */
export const fewRecipients = (netuid: number): Answer => {
  const full = emissionRecipients(netuid);
  const shares: Partial<Record<Part, number>> = {
    owner: 0.18,
    validators: 0.41,
    miners: 0.41,
    other_validators: 0.41,
    largest_miners: 0.41,
  };
  // By day, the largest miner is among the other miners.
  const daily: typeof shares = { ...shares, largest_miners: 0, other_miners: 0.41 };
  return {
    ...full,
    treasury_label: null,
    miners_paid: 1,
    parts: full.parts.map((row) => part(row.part, row.of, shares[row.part] ?? 0)),
    accounts: [account("largest_miners", LARGEST[0]!, [2], 0.41)],
    owner_validator_split: null,
    points: full.points.map((point) => ({
      ...point,
      parts: point.parts.map((row) => ({ ...row, share: daily[row.part] ?? 0 })),
    })),
  };
};

/** Subnet 66's shape: most of it burned, nothing for miners, and a published
 * treasury that is paid nothing although it still holds incentive. */
export const burnedEmission = (netuid: number): Answer => {
  const full = emissionRecipients(netuid);
  const shares: Partial<Record<Part, number>> = {
    validators: 0.056,
    burned: 0.944,
    other_validators: 0.056,
  };
  return {
    ...full,
    miners_paid: 0,
    parts: full.parts.map((row) => part(row.part, row.of, shares[row.part] ?? 0)),
    accounts: [],
    owner_validator_split: null,
    splits: [
      {
        valid_from: 9_730_643,
        owner: 0,
        validators: 0.056,
        miners: 0,
        burned: 0.944,
        recycled: 0,
        gamma: 0,
      },
    ],
    points: full.points.map((point) => ({
      ...point,
      parts: point.parts.map((row) => ({ ...row, share: shares[row.part] ?? 0 })),
    })),
  };
};

/** One reviewed policy. Subnet 25's record holds the source's word for its
 * recipient, and subnet 66's holds none. */
export const reviewedTreasury = (netuid: number, sourceLabel?: string): SubnetTreasury => ({
  netuid,
  repos_read: 1,
  reviewed_count: 1,
  pending_review_count: 0,
  readings: [
    {
      review_state: "reviewed",
      evidence: { source_url: "https://github.com/example/subnet", read_at_sha: "a".repeat(40) },
      declared_share: 0.8,
      ...(sourceLabel ? { source_label: sourceLabel } : {}),
      weight_policy: {
        recipient_uid: 121,
        fallback_share: 1,
        unallocated_weight_returns_to_treasury: true,
        policy_path: "policy.py",
        fallback_path: "fallback.py",
      },
      miner_payouts: {
        recipient_uid: 121,
        recipient_alpha_raw: "1",
        total_miner_alpha_raw: "1",
        share: 1,
        epochs: [
          { block_number: 9_713_921, block_hash: `0x${"a".repeat(64)}`, event_index: 1 },
          { block_number: 9_716_081, block_hash: `0x${"b".repeat(64)}`, event_index: 1 },
        ],
      },
    },
  ],
});
