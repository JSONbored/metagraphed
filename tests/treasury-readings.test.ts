// src/treasury-readings.ts — a disclosed business model, and the three states.
//
// Nearly every test here is about a distinction that a naive shape collapses.
// The arithmetic is trivial; what is not trivial is that "nobody read this
// repo", "read it and found nothing", and "found a cut" stay three answers,
// and that an unreviewed machine reading never publishes a finding.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildSubnetTreasury,
  declaredMatchesObserved,
  SUBNET_TREASURY_FIELD_SOURCES,
  TREASURY_MATCH_TOLERANCE,
} from "../src/treasury-readings.ts";
import { SubnetTreasuryArtifactSchema } from "../schemas-src/routes/treasury.ts";
import {
  parseReviewedTreasurySources,
  parseTreasuryCandidates,
  REVIEWED_TREASURY_SOURCES,
  TREASURY_CANDIDATES,
} from "../src/treasury-reviewed-sources.ts";

type Row = Record<string, unknown>;

const MS = 1_760_000_000_000;

function row(over: Row = {}): Row {
  return {
    netuid: 74,
    source_url: "https://github.com/example/subnet",
    read_at_sha: "abc1234def5678",
    observed_at: MS,
    first_seen: MS - 86_400_000,
    found: false,
    declared_share: null,
    treasury_address: null,
    applies_to: null,
    evidence_path: null,
    review_state: "reviewed",
    reviewed_at: MS,
    ...over,
  };
}

const pilot = {
  netuid: 74,
  registered_at_block: 1,
  source_url: "https://github.com/example/subnet",
  read_at_sha: "a".repeat(40),
  observed_at: "2026-12-10T12:00:00Z",
  reviewed_at: "2026-12-11T12:00:00Z",
  treasury_address: "5Example",
  declared_share: 0.8,
  weight_policy: {
    recipient_uid: 1,
    fallback_share: 1,
    unallocated_weight_returns_to_treasury: true,
    policy_path: "allocation.py#L18-L31",
    fallback_path: "vector.py#L77-L91",
  },
  miner_payouts: {
    recipient_uid: 1,
    recipient_alpha_raw: "3",
    total_miner_alpha_raw: "4",
    epochs: [
      { block_number: 1, block_hash: `0x${"a".repeat(64)}`, event_index: 41 },
      { block_number: 2, block_hash: `0x${"b".repeat(64)}`, event_index: 42 },
    ],
  },
};

describe("reviewed source evidence", () => {
  test("publishes the validator weight policy and the measured miner payouts separately", () => {
    const reviewedSources = parseReviewedTreasurySources([pilot]);
    const out = SubnetTreasuryArtifactSchema.parse(
      buildSubnetTreasury([], 74, { reviewedSources, registeredAtBlock: 1 }),
    );
    assert.equal(out.reviewed_count, 1);
    assert.equal(out.declared_share, null);
    assert.equal(out.observed_share, null);
    assert.equal(out.declared_matches_observed, null);
    assert.equal(out.readings[0].applies_to, "validator-weight");
    assert.equal(out.readings[0].declared_share, 0.8);
    assert.deepEqual(out.readings[0].weight_policy, pilot.weight_policy);
    assert.deepEqual(out.readings[0].miner_payouts, {
      ...pilot.miner_payouts,
      share: 0.75,
    });
  });

  test("only fills the same registration and leaves a stored review decision authoritative", () => {
    const reviewedSources = parseReviewedTreasurySources([pilot]);
    assert.deepEqual(
      buildSubnetTreasury([], 75, { reviewedSources, registeredAtBlock: 1 })
        .readings,
      [],
    );
    for (const registeredAtBlock of [2, null]) {
      assert.deepEqual(
        buildSubnetTreasury([], 74, { reviewedSources, registeredAtBlock })
          .readings,
        [],
      );
    }
    const out = SubnetTreasuryArtifactSchema.parse(
      buildSubnetTreasury([row({ review_state: "rejected" })], 74, {
        reviewedSources,
        registeredAtBlock: 1,
      }),
    );
    assert.equal(out.readings.length, 1);
    assert.equal(out.readings[0].review_state, "rejected");
    assert.equal(out.readings[0].miner_payouts, undefined);
  });

  test("candidate records with evidence cannot expose their policy or payouts", () => {
    const [review] = parseReviewedTreasurySources([pilot]);
    const out = SubnetTreasuryArtifactSchema.parse(
      buildSubnetTreasury([{ ...review, review_state: "candidate" }], 74),
    );
    assert.equal(out.readings[0].weight_policy, undefined);
    assert.equal(out.readings[0].miner_payouts, undefined);
  });

  test("rejects duplicate, incoherent, and unpinned review records", () => {
    assert.throws(() => parseReviewedTreasurySources([pilot, pilot]));
    const payout = pilot.miner_payouts;
    for (const invalid of [
      { ...pilot, read_at_sha: "main" },
      { ...pilot, registered_at_block: 2 },
      { ...pilot, reviewed_at: "2026-12-09T12:00:00Z" },
      {
        ...pilot,
        weight_policy: { ...pilot.weight_policy, fallback_share: 0.6 },
      },
      { ...pilot, miner_payouts: { ...payout, recipient_uid: 2 } },
      { ...pilot, miner_payouts: { ...payout, total_miner_alpha_raw: "0" } },
      { ...pilot, miner_payouts: { ...payout, recipient_alpha_raw: "5" } },
      {
        ...pilot,
        miner_payouts: { ...payout, epochs: [...payout.epochs].reverse() },
      },
    ]) {
      assert.throws(() => parseReviewedTreasurySources([invalid]));
    }
  });
});

/** A policy with two recipients, a condition and an observed history. */
const pair = {
  ...pilot,
  treasury_address: null,
  weight_policy: { ...pilot.weight_policy, recipient_uid: undefined },
  miner_payouts: { ...pilot.miner_payouts, recipient_uid: undefined },
  source_label: "reserve",
  recipients: [
    {
      uid: 1,
      hotkey: "5One",
      coldkey: "5Cold",
      uid_registered_at_block: 1,
      alpha_raw: "2",
    },
    {
      uid: 2,
      hotkey: "5Two",
      coldkey: "5Cold",
      uid_registered_at_block: 1,
      alpha_raw: "1",
    },
  ],
  scope_note: "At launch.",
  observed_changes: [
    { block_number: 1, share: 1 },
    { block_number: 2, share: 0.75 },
  ],
  comparable: true,
};
const single = {
  ...pilot,
  recipients: [
    { ...pair.recipients[0]!, hotkey: "5Example", alpha_raw: "3" },
  ],
};

describe("a record with several recipients", () => {
  const card = (record: unknown) =>
    SubnetTreasuryArtifactSchema.parse(
      buildSubnetTreasury([], 74, {
        reviewedSources: parseReviewedTreasurySources([record]),
        registeredAtBlock: 1,
      }),
    );

  test("names each recipient's part, the condition and where the share changed", () => {
    const [reading] = card(pair).readings;
    assert.deepEqual(
      reading!.recipients!.map((r) => [r.uid, r.share]),
      [
        [1, 0.5],
        [2, 0.25],
      ],
    );
    assert.equal(reading!.treasury_address, null);
    assert.equal(reading!.weight_policy!.recipient_uid, undefined);
    assert.equal(reading!.miner_payouts!.share, 0.75);
    assert.equal(reading!.source_label, "reserve");
    assert.equal(reading!.scope_note, "At launch.");
    assert.deepEqual(reading!.observed_changes, pair.observed_changes);
  });

  test("agreement is answered only where a reviewer found the two comparable", () => {
    const agreement = (record: unknown) =>
      card(record).readings[0]!.declared_matches_observed;
    // Declared 0.8 against an observed 0.75.
    assert.equal(agreement(pair), false);
    assert.equal(agreement({ ...pair, declared_share: 0.75 }), true);
    assert.equal(agreement({ ...pair, comparable: false }), null);
    assert.equal(agreement(pilot), undefined);
    assert.equal(card(single).readings[0]!.recipients![0]!.share, 0.75);
  });

  test("a recycled UID, a changed key or parts that do not add up are refused", () => {
    const [one, two] = pair.recipients;
    for (const recipients of [
      // Registered after the first epoch: another account earned that pay.
      [one, { ...two, uid_registered_at_block: 2 }],
      [one, { ...two, uid_registered_at_block: 0 }],
      [one, { ...two, uid: 1 }],
      [one, { ...two, alpha_raw: "9" }],
    ])
      assert.throws(() =>
        parseReviewedTreasurySources([{ ...pair, recipients }]),
      );
    for (const invalid of [
      // The UID is now held by another hotkey than the source names.
      {
        ...single,
        recipients: [{ ...single.recipients[0], hotkey: "5Other" }],
      },
      { ...single, recipients: [{ ...single.recipients[0], uid: 2 }] },
      { ...pair, treasury_address: "5One" },
      { ...pilot, treasury_address: null },
      { ...pair, recipients: undefined },
      { ...pair, observed_changes: [{ block_number: 0, share: 1 }] },
      { ...pair, observed_changes: [...pair.observed_changes].reverse() },
    ])
      assert.throws(() => parseReviewedTreasurySources([invalid]));
  });
});

describe("candidates", () => {
  const read = {
    netuid: 74,
    registered_at_block: 1,
    source_url: pilot.source_url,
    read_at_sha: pilot.read_at_sha,
    observed_at: pilot.observed_at,
    evidence_path: "allocation.py#L18-L31",
    note: "Only for the reviewer.",
  };
  const shared = new Set([...Object.keys(read), "reviewed_at"]);
  const finding = Object.fromEntries(
    Object.entries(pair).filter(([field]) => !shared.has(field)),
  ) as Omit<typeof pair, keyof typeof read | "reviewed_at">;
  const awaiting = { ...read, unsupported_reason: null, finding };
  const unknown = {
    ...read,
    unsupported_reason: "no-fixed-share",
    finding: null,
  };

  test("a finding waiting for its review never leaves the parser", () => {
    const candidates = parseTreasuryCandidates([awaiting]);
    assert.doesNotMatch(
      JSON.stringify(candidates),
      /5One|0\.8|reserve|reviewer/,
    );
    const out = SubnetTreasuryArtifactSchema.parse(
      buildSubnetTreasury([], 74, { candidates, registeredAtBlock: 1 }),
    );
    assert.equal(out.repos_read, 1);
    assert.equal(out.reviewed_count, 0);
    assert.equal(out.pending_review_count, 1);
    const [reading] = out.readings;
    assert.equal(reading!.review_state, "candidate");
    assert.equal(reading!.found, null);
    assert.equal(reading!.declared_share, null);
    assert.equal(reading!.recipients, undefined);
    assert.equal(reading!.unsupported_reason, undefined);
    assert.equal(reading!.evidence.read_at_sha, pilot.read_at_sha);
  });

  test("an unsupported source says why, and leaves the share unknown", () => {
    const candidates = parseTreasuryCandidates([unknown]);
    const out = SubnetTreasuryArtifactSchema.parse(
      buildSubnetTreasury([], 74, { candidates, registeredAtBlock: 1 }),
    );
    assert.equal(out.readings[0]!.unsupported_reason, "no-fixed-share");
    assert.equal(out.readings[0]!.found, null);
    assert.equal(out.declared_matches_observed, null);
    // Another registration of the netuid is another subnet.
    for (const registeredAtBlock of [2, null])
      assert.equal(
        buildSubnetTreasury([], 74, { candidates, registeredAtBlock })
          .repos_read,
        0,
      );
  });

  test("a stored decision comes before a reviewed record, and that before a candidate", () => {
    const reviewedSources = parseReviewedTreasurySources([pilot]);
    const candidates = parseTreasuryCandidates([unknown]);
    const states = (rows: Row[], reviewed = reviewedSources) =>
      (
        buildSubnetTreasury(rows, 74, {
          reviewedSources: reviewed,
          candidates,
          registeredAtBlock: 1,
        }).readings as Row[]
      ).map((reading) => reading.review_state);
    assert.deepEqual(states([row({ review_state: "rejected" })]), ["rejected"]);
    assert.deepEqual(states([]), ["reviewed"]);
    assert.deepEqual(states([], []), ["candidate"]);
  });

  test("contradictory, duplicate and incoherent candidates are refused", () => {
    const reviewed = parseReviewedTreasurySources([pilot]);
    assert.throws(() => parseTreasuryCandidates([unknown], reviewed));
    for (const rows of [
      [unknown, unknown],
      [{ ...unknown, finding }],
      [{ ...awaiting, finding: null }],
      [{ ...awaiting, finding: { ...finding, declared_share: 1 }, x: 1 }],
      [
        {
          ...awaiting,
          finding: {
            ...finding,
            weight_policy: { ...finding.weight_policy, fallback_share: 0.1 },
          },
        },
      ],
    ])
      assert.throws(() => parseTreasuryCandidates(rows));
    // The same source under an earlier registration is another record.
    assert.equal(
      parseTreasuryCandidates(
        [{ ...unknown, registered_at_block: 0 }],
        reviewed,
      ).length,
      1,
    );
  });

  test("the committed records hold: the pilot reviewed, every other source waiting or unknown", () => {
    assert.deepEqual(
      REVIEWED_TREASURY_SOURCES.map((source) => source.netuid),
      [66],
    );
    assert.deepEqual(
      TREASURY_CANDIDATES.filter((c) => c.unsupported_reason === null).map(
        (c) => c.netuid,
      ),
      [25, 54],
    );
    assert.ok(TREASURY_CANDIDATES.length > 2);
  });
});

describe("the three states", () => {
  test("NOBODY LOOKED is an empty card that claims nothing", () => {
    const out = buildSubnetTreasury([], 74);
    assert.equal(out.repos_read, 0);
    assert.deepEqual(out.readings, []);
    assert.equal(out.declared_share, null);
    // The critical one: an unread subnet must NOT report a mismatch.
    assert.equal(out.declared_matches_observed, null);
  });

  test("READ AND FOUND NOTHING is a measurement, distinguishable from it", () => {
    const out = buildSubnetTreasury([row({ found: false })], 74);
    assert.equal(out.repos_read, 1, "we looked");
    const r = (out.readings as Row[])[0];
    assert.equal(r.found, false, "and found nothing — this is evidence");
    assert.equal((r.evidence as Row).read_at_sha, "abc1234def5678");
    // Still no declared share, but for a different reason than the empty card.
    assert.equal(out.declared_share, null);
  });

  test("a found allocation publishes its share", () => {
    const out = buildSubnetTreasury(
      [row({ found: true, declared_share: 0.1, applies_to: "miner-emission" })],
      74,
    );
    assert.equal(out.declared_share, 0.1);
    assert.equal((out.readings as Row[])[0].found, true);
  });
});

describe("the review gate", () => {
  test("A CANDIDATE PUBLISHES ITS READ STATUS AND NOT ITS FINDING", () => {
    // Rule 5: a machine's summary of source code is not evidence. The read
    // status is still public, because that is what keeps "have we looked at
    // this subnet" answerable.
    const out = buildSubnetTreasury(
      [
        row({
          review_state: "candidate",
          found: true,
          declared_share: 0.6,
          treasury_address: "5Treasury",
          applies_to: "miner-emission",
        }),
      ],
      74,
    );
    const r = (out.readings as Row[])[0];
    assert.equal(r.review_state, "candidate");
    // The read status survives.
    assert.equal((r.evidence as Row).read_at_sha, "abc1234def5678");
    assert.equal(out.repos_read, 1);
    // The finding does NOT.
    assert.equal(r.found, null, "an unreviewed finding must be withheld");
    assert.equal(r.declared_share, null);
    assert.equal(r.treasury_address, null);
    assert.equal(out.declared_share, null, "and never reaches the headline");
    assert.equal(out.pending_review_count, 1);
    assert.equal(out.reviewed_count, 0);
  });

  test("a rejected reading publishes nothing either", () => {
    const out = buildSubnetTreasury(
      [row({ review_state: "rejected", found: true, declared_share: 0.9 })],
      74,
    );
    assert.equal((out.readings as Row[])[0].found, null);
    assert.equal(out.declared_share, null);
  });

  test("an unknown review_state is treated as a candidate, not published", () => {
    // Fail closed: a state nobody defined must not be a publish path.
    const out = buildSubnetTreasury(
      [
        row({
          review_state: "approved-by-someone",
          found: true,
          declared_share: 0.5,
        }),
      ],
      74,
    );
    assert.equal((out.readings as Row[])[0].review_state, "candidate");
    assert.equal((out.readings as Row[])[0].declared_share, null);
  });
});

describe("declared vs observed", () => {
  test("agreement is a real answer and is published as one", () => {
    const out = buildSubnetTreasury(
      [row({ found: true, declared_share: 0.1, applies_to: "miner-emission" })],
      74,
      { observed_share: 0.104 },
    );
    assert.equal(out.declared_matches_observed, true);
  });

  test("divergence is reported without being dressed up", () => {
    const out = buildSubnetTreasury(
      [row({ found: true, declared_share: 0.1, applies_to: "miner-emission" })],
      74,
      { observed_share: 0.4 },
    );
    assert.equal(out.declared_matches_observed, false);
  });

  test("NULL IS NOT A MISMATCH", () => {
    // The single most dangerous coercion on this surface: rendering "we could
    // not compare" as "they are not doing what they said".
    assert.equal(declaredMatchesObserved(null, 0.4), null);
    assert.equal(declaredMatchesObserved(0.1, null), null);
    assert.equal(declaredMatchesObserved(null, null), null);
    // A declared cut with no observed side must not resolve to false.
    const out = buildSubnetTreasury(
      [row({ found: true, declared_share: 0.1, applies_to: "miner-emission" })],
      74,
    );
    assert.equal(out.declared_matches_observed, null);
  });

  test("the tolerance admits a rounded declaration, not a real gap", () => {
    assert.equal(
      declaredMatchesObserved(0.1, 0.1 + TREASURY_MATCH_TOLERANCE / 2),
      true,
    );
    assert.equal(
      declaredMatchesObserved(0.1, 0.1 + TREASURY_MATCH_TOLERANCE * 2),
      false,
    );
  });

  test("SHARES WITH DIFFERENT BASES ARE NEVER SUMMED", () => {
    // A payout fee and an emission cut are taken from different quantities.
    // Adding them would report a 15% emission cut where 10% was declared.
    const out = buildSubnetTreasury(
      [
        row({
          source_url: "a",
          found: true,
          declared_share: 0.1,
          applies_to: "miner-emission",
        }),
        row({
          source_url: "b",
          found: true,
          declared_share: 0.05,
          applies_to: "fee",
        }),
      ],
      74,
    );
    assert.equal(out.declared_share, 0.1, "only the emission cut");
  });
});

describe("shaping", () => {
  test("a cold store answers rather than throwing", () => {
    for (const input of [null, undefined, []]) {
      const out = buildSubnetTreasury(input, 74);
      assert.equal(out.repos_read, 0);
      assert.equal(out.declared_matches_observed, null);
    }
  });

  test("an unreadable timestamp nulls the date rather than inventing one", () => {
    // A citation with a fabricated date cannot be aged out.
    const out = buildSubnetTreasury(
      [row({ observed_at: null, first_seen: "nope" })],
      74,
    );
    const e = (out.readings as Row[])[0].evidence as Row;
    assert.equal(e.observed_at, null);
    assert.equal(e.first_seen, null);
  });

  test("a numerically finite but unrepresentable date nulls rather than throws", () => {
    // Postgres BIGINT can hold a value Date cannot represent. `new Date(1e18)`
    // is an Invalid Date, and formatting it would throw -- so the guard is a
    // real path, not defensive decoration.
    const out = buildSubnetTreasury([row({ observed_at: 1e18 })], 74);
    assert.equal(
      ((out.readings as Row[])[0].evidence as Row).observed_at,
      null,
    );
  });

  test("a reviewed finding with no share contributes nothing to the total", () => {
    // The DB CHECK allows `found: true` with only a treasury_address and no
    // share -- an allocation we can name but not quantify. It must not read
    // as a 0% cut in the headline.
    const out = buildSubnetTreasury(
      [
        row({
          found: true,
          declared_share: null,
          treasury_address: "5T",
          applies_to: "miner-emission",
        }),
      ],
      74,
    );
    assert.equal(out.declared_share, 0, "quantified as nothing, not omitted");
    assert.equal((out.readings as Row[])[0].treasury_address, "5T");
  });

  test("an unknown applies_to is dropped rather than passed through", () => {
    const out = buildSubnetTreasury(
      [row({ found: true, declared_share: 0.2, applies_to: "vibes" })],
      74,
    );
    assert.equal((out.readings as Row[])[0].applies_to, null);
    assert.equal(out.declared_share, null, "and cannot reach the headline");
  });

  test("field_sources rides with the payload from the builder", () => {
    const out = buildSubnetTreasury([row()], 74);
    assert.equal(out.field_sources, SUBNET_TREASURY_FIELD_SOURCES);
    assert.equal(
      SUBNET_TREASURY_FIELD_SOURCES["readings.found"].kind,
      "measured",
    );
    assert.equal(
      SUBNET_TREASURY_FIELD_SOURCES.declared_matches_observed.kind,
      "reconstructed",
    );
  });
});

describe("the contract", () => {
  // The schema is not self-enforcing over a Record<string, unknown>.
  test("a populated payload validates against the served schema", () => {
    const out = buildSubnetTreasury(
      [
        row({ found: true, declared_share: 0.1, applies_to: "miner-emission" }),
        row({ source_url: "b", review_state: "candidate", found: true }),
      ],
      74,
      { observed_share: 0.11 },
    );
    const parsed = SubnetTreasuryArtifactSchema.safeParse(out);
    assert.equal(
      parsed.success,
      true,
      JSON.stringify(parsed.error?.issues?.slice(0, 3)),
    );
  });

  test("the empty card validates too", () => {
    const parsed = SubnetTreasuryArtifactSchema.safeParse(
      buildSubnetTreasury([], 74),
    );
    assert.equal(
      parsed.success,
      true,
      JSON.stringify(parsed.error?.issues?.slice(0, 3)),
    );
  });
});
