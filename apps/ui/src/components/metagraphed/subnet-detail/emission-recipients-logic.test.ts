import { describe, expect, it } from "vitest";
import { formatAbsoluteTime } from "@/lib/metagraphed/format";
import {
  burnedEmission,
  emissionRecipients,
  LARGEST,
} from "../../../../tests/e2e/fixtures/emission-recipients";
import {
  minersPaidNote,
  openingSlot,
  partLabel,
  per100,
  priceNote,
  recipientColumns,
  recipientRows,
  recipientSentence,
  SERIES_KEYS,
  slotSpan,
  SWATCH,
  treasuryNameNote,
  type EmissionRecipients,
} from "./emission-recipients-logic";

const data = emissionRecipients(25);
type Part = EmissionRecipients["parts"][number]["part"];

/** The answer with some parts' shares replaced. */
function withShares(
  shares: Partial<Record<Part, number>>,
  over: Partial<EmissionRecipients> = {},
): EmissionRecipients {
  return {
    ...data,
    parts: data.parts.map((row) => ({ ...row, share: shares[row.part] ?? row.share })),
    ...over,
  };
}
const burning = burnedEmission(66);

describe("the rows of the emission table", () => {
  it("puts each part under its slot, names the largest miners and keeps one order", () => {
    const rows = recipientRows(data);
    expect(rows.map((row) => row.key)).toEqual([
      "owner",
      "validators",
      "owner_validators",
      "other_validators",
      "miners",
      "treasury",
      ...LARGEST.map((coldkey) => `largest_miners:${coldkey}`),
      "other_miners",
      "same_owner",
      "paid_by_owner",
      "withheld",
      "miners_not_attributed",
    ]);
    const total = (of: string | null) =>
      rows.filter((row) => row.of === of).reduce((sum, row) => sum + row.share, 0);
    expect(total(null)).toBeCloseTo(1);
    expect(total("miners")).toBeCloseTo(0.41);
    expect(total("validators")).toBeCloseTo(0.41);
    expect(rows.find((row) => row.account)?.label).toBe("Miner 5CBHb3…vkAK1o");
  });

  it("values a day's alpha at the prices held, and compares the ends of the period", () => {
    const treasury = recipientRows(data).find((row) => row.part === "treasury")!;
    expect(treasury.alphaDay).toBeCloseTo(1440);
    expect(treasury.taoDay).toBeCloseTo(14.4);
    expect(treasury.usdDay).toBeCloseTo(2880);
    expect(treasury.change).toBeCloseTo(0.05);
    // A named miner was not followed day by day, nor were those left over.
    for (const row of recipientRows(data).filter(
      ({ part }) => part === "largest_miners" || part === "other_miners",
    ))
      expect(row.change).toBeNull();
    const oneDay = recipientRows({ ...data, points: data.points.slice(0, 1) });
    expect(oneDay.every((row) => row.change === null)).toBe(true);
    const absent = recipientRows({
      ...data,
      points: data.points.map((point) => ({ ...point, parts: [] })),
    });
    expect(absent[0]!.change).toBe(0);
  });

  it("leaves an amount out where the rate or a price is not held", () => {
    const [unpriced] = recipientRows({ ...data, price: null });
    expect([unpriced!.taoDay, unpriced!.usdDay]).toEqual([null, null]);
    const [taoOnly] = recipientRows({ ...data, price: { ...data.price!, tao_usd: null } });
    expect(taoOnly!.taoDay).toBeCloseTo(12.96);
    expect(taoOnly!.usdDay).toBeNull();
    const [unrated] = recipientRows({
      ...data,
      parts: data.parts.map((row) => ({ ...row, alpha_day: null })),
    });
    expect(unrated!.taoDay).toBeNull();
  });

  it("keeps an empty miner slot and a published treasury that is paid nothing", () => {
    expect(recipientRows(burning).map((row) => [row.part, row.share])).toEqual([
      ["validators", 0.056],
      ["other_validators", 0.056],
      ["miners", 0],
      ["treasury", 0],
      ["burned", 0.944],
    ]);
    expect(
      recipientRows({ ...burning, treasury_label: null }).some((row) => row.part === "treasury"),
    ).toBe(false);
  });

  it("names a treasury by its source's word and counts the owner's validators", () => {
    expect(partLabel("treasury", { ...data, treasury_label: "partner pool" })).toBe("Partner pool");
    expect(partLabel("treasury", { ...data, treasury_label: null })).toBe("Treasury");
    expect(partLabel("owner_validators", data)).toBe("The owner's validator and its stakers");
    const two = data.accounts.map((row) => ({ ...row, hotkeys: ["a", "b"] }));
    expect(partLabel("owner_validators", { ...data, accounts: two })).toBe(
      "The owner's validators and their stakers",
    );
    // What a transfer shows is all it says.
    expect(partLabel("paid_by_owner", data)).toBe("Received TAO or stake from the owner");
  });
});

describe("the sentence", () => {
  it("says every part of a hundred once, the largest first", () => {
    expect(recipientSentence(data)).toBe(
      "Of every 100 alpha this subnet emits, 41 go to validators and their stakers, " +
        "20 to its treasury, 18 to the owner, 10 to other miners, 4 to miners that received TAO " +
        "or stake from the owner, 4 are burned or recycled, 2 go to miners a coldkey swap links " +
        "to the owner and 1 is not attributed to any account.",
    );
  });

  it("says what is burned, and names no miner where none was paid", () => {
    expect(recipientSentence(burning)).toBe(
      "Of every 100 alpha this subnet emits, 94 are burned or recycled and 6 go to validators " +
        "and their stakers.",
    );
  });

  it("calls miners just miners when nothing sets one apart", () => {
    const plain = withShares({
      treasury: 0,
      same_owner: 0,
      paid_by_owner: 0,
      withheld: 0,
      miners_not_attributed: 0,
      largest_miners: 0.4,
    });
    expect(recipientSentence(plain)).toContain("41 to miners");
    const alone = withShares({
      owner: 0.99,
      gamma: 0.01,
      validators: 0,
      miners: 0,
      owner_validators: 0,
      other_validators: 0,
      treasury: 0,
      same_owner: 0,
      paid_by_owner: 0,
      withheld: 0,
      miners_not_attributed: 0,
      largest_miners: 0,
      other_miners: 0,
    });
    expect(recipientSentence(alone)).toBe(
      "Of every 100 alpha this subnet emits, 99 go to the owner and 1 to other subnets' gamma.",
    );
  });

  it("uses the source's word for a treasury and says nothing when nothing was read", () => {
    expect(recipientSentence({ ...data, treasury_label: null })).toContain("20 to its treasury");
    expect(recipientSentence({ ...data, treasury_label: "partner pool" })).toContain(
      "20 to its partner pool",
    );
    expect(recipientSentence({ ...data, parts: [] })).toBeNull();
  });

  it("rounds to whole numbers that still sum to a hundred", () => {
    expect(per100([1 / 3, 1 / 3, 1 / 3])).toEqual([34, 33, 33]);
    expect(per100([0.18, 0.41, 0.41])).toEqual([18, 41, 41]);
    expect(per100([0.005, 0.995])).toEqual([1, 99]);
  });
});

describe("the daily columns", () => {
  it("stacks each day's parts in alpha, oldest first", () => {
    const { unit, columns } = recipientColumns(data);
    expect(unit).toBe("alpha");
    expect(columns.map((column) => [column.key, column.axisLabel])).toEqual([
      ["2026-12-22", "12-22"],
      ["2026-12-23", "12-23"],
    ]);
    for (const column of columns) expect(column.total).toBeCloseTo(7200);
    expect(columns[1]!.segments.map((segment) => segment.key)).toEqual([
      "owner",
      "treasury",
      "validators",
      "same_owner",
      "largest_miners",
      "paid_by_owner",
      "burned",
      "Other",
    ]);
    expect(columns[1]!.segments[1]).toMatchObject({ label: "Treasury", value: 1440 });
  });

  it("draws shares when a day's rate is not recorded", () => {
    const { unit, columns } = recipientColumns({
      ...data,
      points: [data.points[0]!, { ...data.points[1]!, alpha_day: null }],
    });
    expect(unit).toBe("percent");
    for (const column of columns) expect(column.total).toBeCloseTo(100);
  });

  it("gives every series its part's colour", () => {
    for (const key of SERIES_KEYS) expect(SWATCH).toHaveProperty(key);
    expect(SERIES_KEYS).not.toContain("Other");
    // What is burned on the owner's UIDs is burned, and what nobody was seen to
    // be paid is one thing on both sides. Every other part has its own mark.
    const { withheld, miners_not_attributed, ...own } = SWATCH;
    expect(withheld).toBe(SWATCH.burned);
    expect(miners_not_attributed).toBe(SWATCH.validators_not_attributed);
    expect(new Set(Object.values(own)).size).toBe(Object.keys(own).length);
  });
});

describe("the slot the second bar opens", () => {
  it("lies under its own segment", () => {
    const rows = recipientRows(data);
    const miners = slotSpan(rows, "miners");
    expect(miners.from).toBeCloseTo(59);
    expect(miners.to).toBeCloseTo(100);
    expect(slotSpan(rows, "validators").from).toBeCloseTo(18);
    expect(slotSpan([], "miners")).toEqual({ from: 0, to: 0 });
  });

  it("is the miners', unless the split pays them nothing", () => {
    expect(openingSlot(data)).toBe("miners");
    expect(openingSlot(burning)).toBe("validators");
    expect(openingSlot({ ...data, parts: [] })).toBe("validators");
  });
});

describe("what the evidence claims", () => {
  it("counts who was paid, never who holds incentive", () => {
    // Subnet 66: its treasury holds most of the incentive and is paid nothing.
    expect(minersPaidNote(burning)).toBe(
      "No account was paid in this period. Incentive on the owner's own UIDs is burned or " +
        "recycled, so it is not counted.",
    );
    // Subnet 25.
    expect(minersPaidNote({ miners_paid: 30 })).toContain("30 accounts were paid in this period.");
    expect(minersPaidNote({ miners_paid: 1 })).toContain("1 account was paid in this period.");
    expect(minersPaidNote({ miners_paid: null })).toContain("is not known");
    for (const miners_paid of [null, 0, 1, 30])
      expect(minersPaidNote({ miners_paid })).not.toMatch(/holds? incentive/);
  });

  it("gives the source a word only where the reviewed record holds it", () => {
    expect(treasuryNameNote("treasury")).toBe("The source calls this recipient “treasury”.");
    for (const none of [undefined, null, ""])
      expect(treasuryNameNote(none)).toBe(
        "The record holds no name from the source for this recipient. “Treasury” is this site's word.",
      );
  });

  it("dates the alpha price alone", () => {
    const alpha = `An alpha is valued at 0.01τ, its pool's price at ${formatAbsoluteTime(data.price!.observed_at)}.`;
    expect(priceNote(data.price!)).toBe(
      `${alpha} A TAO is valued at $200, the newest USD price held when this was read.`,
    );
    expect(priceNote({ ...data.price!, tao_usd: null })).toBe(
      `${alpha} No current USD price is held.`,
    );
  });
});
