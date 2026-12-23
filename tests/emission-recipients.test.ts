// Where a subnet's emission goes: the parts and their names, the state and
// market reads behind them, and the one answer REST, GraphQL and MCP share.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, test, vi } from "vitest";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { SubnetEmissionRecipientsArtifactSchema } from "../schemas-src/routes/subnet-emission-recipients.ts";
import {
  buildEmissionRecipients,
  emissionRecipients,
} from "../src/emission-recipients.ts";
import {
  selectedEmissionRecipientsStore,
  type EmissionRecipientsRead,
  type RecipientPart,
  type RecipientsPaid,
  type SplitSlots,
} from "../src/emission-recipients-store.ts";
import { createStateEmissionRecipientsStore } from "../src/db/state-emission-recipients.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import type {
  OwnerLinkedAccount,
  OwnerLinkEvent,
  OwnerLinksRead,
} from "../src/owner-links-store.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import type { ReviewedTreasurySource } from "../src/treasury-reviewed-sources.ts";
import { handleRequest } from "../workers/api.ts";
import type { Row } from "./row-type.ts";

const key = (n: number) =>
  encodeAccountId32(new Uint8Array(32).fill(n)) as string;
const hex = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const near = (actual: number | null | undefined, expected: number) =>
  assert.ok(
    Math.abs(actual! - expected) < 1e-8,
    `${String(actual)} != ${expected}`,
  );

const SLOTS: SplitSlots = {
  owner: 0.18,
  validators: 0.41,
  miners: 0.41,
  burned: 0,
  recycled: 0,
  gamma: 0,
};
const times = (slots: SplitSlots, epochs: number) =>
  Object.fromEntries(
    Object.entries(slots).map(([slot, share]) => [slot, share * epochs]),
  ) as unknown as SplitSlots;

const DAY = "2026-12-23";
const paid = (
  side: RecipientsPaid["side"],
  uid: number,
  coldkey: number,
  part: number,
  over: Partial<RecipientsPaid> = {},
): RecipientsPaid => ({
  day: DAY,
  side,
  uid,
  hotkey: key(100 + uid),
  coldkey: key(coldkey),
  owner_held: false,
  part,
  ...over,
});

const OWNER = 1;
const read = (
  over: Partial<EmissionRecipientsRead> = {},
): EmissionRecipientsRead => ({
  registered_at_block: 50,
  block_number: 9_784_033,
  captured_ms: Date.parse("2026-12-23T08:01:24Z"),
  days: [
    {
      day: DAY,
      epochs: 10,
      first_block: 9_780_562,
      last_block: 9_783_802,
      slots: times(SLOTS, 10),
    },
  ],
  paid: [],
  splits: [{ valid_from: 9_604_739, ...SLOTS }],
  alpha: [{ day: DAY, alpha_day: 7200 }],
  price: {
    block_number: 9_784_030,
    observed_ms: Date.parse("2026-12-23T08:00:00Z"),
    alpha_price_tao: 0.0028,
    tao_usd: 163.6,
  },
  owner_validators: [],
  ...over,
});

const transfer = (over: Partial<OwnerLinkEvent> = {}): OwnerLinkEvent => ({
  relation: "funded-by-owner",
  method: "Transfer",
  block_number: 900,
  event_index: 4,
  produced_ms: Date.parse("2026-12-01T00:00:00Z"),
  last_block: 1000,
  amount_rao: "9000000000",
  transfers: 2,
  ...over,
});
const swap = transfer({
  relation: "predecessor",
  method: "ColdkeySwapped",
  event_index: null,
  produced_ms: null,
  last_block: null,
  amount_rao: null,
  transfers: null,
});
const linked = (
  coldkey: number,
  links: OwnerLinkEvent[],
  payees: number | null,
): OwnerLinkedAccount => ({
  coldkey: key(coldkey),
  hotkeys: [],
  holds_uid: true,
  holds_stake: false,
  payees,
  links,
});
const owner = (accounts: OwnerLinkedAccount[]): OwnerLinksRead => ({
  block_number: 9_784_049,
  captured_ms: Date.parse("2026-12-23T08:04:00Z"),
  owner_coldkey: key(OWNER),
  owner_hotkey: key(2),
  owner_hotkeys: [],
  accounts,
  child_keys: [],
  coverage: {
    relations_from: 0,
    relations_through: 9_784_062,
    relations_derived: true,
    stake_transfers_derived: true,
    transfers_from: 0,
    transfers_through: 9_784_062,
    transfers_folded: true,
  },
  transfers_capped: false,
  stake_transfers_capped: false,
});

/** A reviewed record naming the hotkeys, as the registry file holds one. */
const record = (
  hotkeys: number[],
  over: Partial<ReviewedTreasurySource> = {},
) =>
  ({
    netuid: 25,
    registered_at_block: 50,
    treasury_address: null,
    recipients: hotkeys.map((n) => ({ uid: n, hotkey: key(n) })),
    source_label: "treasury",
    ...over,
  }) as unknown as ReviewedTreasurySource;

const build = (
  over: Partial<EmissionRecipientsRead>,
  accounts: OwnerLinkedAccount[] | null = [],
  sources: ReviewedTreasurySource[] = [],
) => {
  const data = buildEmissionRecipients(
    25,
    "7d",
    read(over),
    accounts && owner(accounts),
    sources,
  );
  SubnetEmissionRecipientsArtifactSchema.parse(data);
  const share = (part: RecipientPart) =>
    data.parts.find((row) => row.part === part)!.share;
  return { data, share };
};

describe("the parts of an emission", () => {
  test("SN25: the treasury is named by its record's hotkeys, and every part adds up", () => {
    const { data, share } = build(
      {
        paid: [
          paid("miner", 70, 9, 4.1 * 0.45),
          paid("miner", 71, 9, 4.1 * 0.45),
          ...[0.07, 0.01, 0.01, 0.01].map((part, i) =>
            paid("miner", i, 20 + i, 4.1 * part),
          ),
          paid("validator", 1, OWNER, 4.1 * 0.5, { owner_held: true }),
          paid("validator", 4, 30, 4.1 * 0.5),
        ],
        owner_validators: [{ hotkey: key(101), take: 0.18, own_stake: 0.25 }],
      },
      [],
      [
        record([170, 171]),
        // Another registration's record names nobody here.
        record([100], { registered_at_block: 49 }),
      ],
    );
    assert.equal(data.treasury_label, "treasury");
    near(share("treasury"), 0.41 * 0.9);
    near(share("largest_miners"), 0.41 * 0.09);
    near(share("other_miners"), 0.41 * 0.01);
    near(share("owner_validators"), 0.205);
    near(share("other_validators"), 0.205);
    assert.equal(share("miners_not_attributed"), 0);
    assert.equal(share("validators_not_attributed"), 0);
    for (const of of [null, "miners", "validators"] as const)
      near(
        data.parts
          .filter((row) => row.of === of)
          .reduce((sum, row) => sum + row.share, 0),
        of === null ? 1 : share(of),
      );
    // One account, both of its UIDs.
    const [treasury] = data.accounts.filter((row) => row.part === "treasury");
    assert.deepEqual(treasury!.uids, [70, 71]);
    assert.equal(treasury!.coldkey, key(9));
    assert.deepEqual(treasury!.links, []);
    near(treasury!.alpha_day, 7200 * 0.41 * 0.9);
    assert.equal(
      data.accounts.filter((row) => row.part === "largest_miners").length,
      3,
    );
    assert.equal(
      data.accounts.some((row) => row.part === "other_miners"),
      false,
    );
    assert.equal(data.miners_paid, 5);
    // Its take, the owner's quarter of the rest, and everybody else's stake.
    near(data.owner_validator_split!.take, 0.205 * 0.18);
    near(data.owner_validator_split!.own_stake, 0.205 * 0.82 * 0.25);
    near(data.owner_validator_split!.stakers, 0.205 * 0.82 * 0.75);
    const [point] = data.points;
    near(point!.parts.find((row) => row.part === "treasury")!.share, 0.369);
    near(point!.parts.find((row) => row.part === "other_miners")!.share, 0.041);
    assert.equal(
      point!.parts.some((row) => row.part === "largest_miners"),
      false,
    );
  });

  test("SN66: a miner slot of zero pays the published treasury nothing, and its record still stands", () => {
    const slots = {
      ...SLOTS,
      owner: 0,
      validators: 0.056,
      miners: 0,
      burned: 0.944,
    };
    const { data, share } = build(
      {
        days: [{ ...read().days[0]!, slots: times(slots, 10) }],
        paid: [paid("validator", 4, 30, 0.56)],
        splits: [
          { valid_from: 9_730_643, ...slots },
          { valid_from: 9_604_739, ...SLOTS },
        ],
      },
      [],
      [record([121], { source_label: undefined, recipients: undefined })],
    );
    assert.equal(data.treasury_label, "treasury");
    assert.equal(share("treasury"), 0);
    near(share("burned"), 0.944);
    assert.equal(data.miners_paid, 0);
    assert.equal(data.accounts.length, 0);
    assert.equal(data.owner_validator_split, null);
    assert.equal(data.splits[0]!.miners, 0);
  });

  test("a single recipient's address names it, and a source's own word is kept", () => {
    const { data, share } = build(
      { paid: [paid("miner", 14, 9, 4.1)] },
      [],
      [
        record([], {
          treasury_address: key(114),
          source_label: "partner pool",
          recipients: undefined,
        }),
      ],
    );
    near(share("treasury"), 0.41);
    assert.equal(data.treasury_label, "partner pool");
  });

  test("without a reviewed record no recipient is a treasury", () => {
    const { data, share } = build({ paid: [paid("miner", 14, 9, 4.1)] });
    assert.equal(share("treasury"), 0);
    assert.equal(data.treasury_label, null);
    near(share("largest_miners"), 0.41);
  });

  test("the owner's UIDs are paid nothing as miners, and what nobody holds is not attributed", () => {
    const { data, share } = build({
      paid: [
        paid("miner", 48, OWNER, 2, { owner_held: true }),
        paid("miner", 5, 20, 1),
        paid("validator", 4, 30, 4),
      ],
    });
    near(share("withheld"), 0.2);
    near(share("largest_miners"), 0.1);
    near(share("miners_not_attributed"), 0.11);
    near(share("validators_not_attributed"), 0.01);
    assert.equal(data.miners_paid, 1);
    const [point] = data.points;
    near(
      point!.parts.find((row) => row.part === "miners_not_attributed")!.share,
      0.11,
    );
  });
});

describe("what an owner's link says", () => {
  test("a coldkey swap and a direct transfer are different parts, each with its events", () => {
    const { data, share } = build(
      {
        paid: [
          paid("miner", 1, 40, 1),
          paid("miner", 2, 41, 2),
          paid("miner", 3, 42, 1.1),
        ],
      },
      [
        linked(40, [transfer(), swap], 3),
        linked(41, [transfer()], 24),
        // Linked, and paid nothing.
        linked(43, [transfer()], null),
      ],
    );
    near(share("same_owner"), 0.1);
    near(share("paid_by_owner"), 0.2);
    near(share("largest_miners"), 0.11);
    const [same] = data.accounts.filter((row) => row.part === "same_owner");
    // The swap makes them one owner's; the transfer beside it adds nothing.
    assert.deepEqual(
      same!.links.map((link) => [link.relation, link.observed_at]),
      [["predecessor", null]],
    );
    assert.equal(same!.links[0]!.source_url, "https://metagraph.sh/blocks/900");
    const [direct] = data.accounts.filter(
      (row) => row.part === "paid_by_owner",
    );
    assert.deepEqual(direct!.links, [
      {
        relation: "funded-by-owner",
        method: "Transfer",
        block_number: 900,
        event_index: 4,
        last_block: 1000,
        transfers: 2,
        amount_rao: "9000000000",
        source_url: "https://metagraph.sh/events/900/4",
        observed_at: "2026-12-01T00:00:00.000Z",
      },
    ]);
    assert.equal(data.paid_beside_many, 0);
  });

  test("an owner that paid 25 accounts in 30 days groups none of them", () => {
    const { data, share } = build({ paid: [paid("miner", 2, 41, 4.1)] }, [
      linked(41, [transfer()], 25),
      linked(44, [transfer()], 90),
    ]);
    assert.equal(share("paid_by_owner"), 0);
    near(share("largest_miners"), 0.41);
    // Counted among the miners paid, not among every account the owner paid.
    assert.equal(data.paid_beside_many, 1);
  });

  test("the reviewed record and the owner's own keys come before a link", () => {
    const { share } = build(
      {
        paid: [
          paid("miner", 14, 41, 2),
          paid("miner", 15, 41, 2.1, { owner_held: true }),
        ],
      },
      [linked(41, [transfer()], 1)],
      [record([114])],
    );
    near(share("treasury"), 0.2);
    near(share("withheld"), 0.21);
    assert.equal(share("paid_by_owner"), 0);
  });

  test("unread links are said, and leave every miner unnamed", () => {
    const { data, share } = build({ paid: [paid("miner", 2, 41, 4.1)] }, null);
    assert.equal(data.owner_links_read, false);
    assert.equal(data.owner_coldkey, null);
    near(share("largest_miners"), 0.41);
  });
});

describe("a window of days", () => {
  const days = [
    { ...read().days[0]!, day: "2026-12-23", epochs: 5 },
    { ...read().days[0]!, day: "2026-12-22", epochs: 20, first_block: 9 },
  ].map((day) => ({ ...day, slots: times(SLOTS, day.epochs) }));

  test("each epoch weighs what a day at its rate emits", () => {
    const { data, share } = build({
      days,
      paid: [
        paid("miner", 1, 20, 0.41 * 5, { day: "2026-12-23" }),
        paid("miner", 2, 21, 0.41 * 20, { day: "2026-12-22" }),
      ],
      // A halving at midnight; the newest day has its own record.
      alpha: [
        { day: "2026-12-23", alpha_day: 3600 },
        { day: "2026-12-21", alpha_day: 7200 },
      ],
    });
    near(data.alpha_day, (5 * 3600 + 20 * 7200) / 25);
    near(share("miners"), 0.41);
    const one = data.accounts.find((row) => row.coldkey === key(20))!;
    near(one.share, (0.41 * 5 * 3600) / (5 * 3600 + 20 * 7200));
    near(one.alpha_day, (0.41 * 5 * 3600) / 25);
    assert.deepEqual(data.epochs, {
      count: 25,
      first_block: 9,
      last_block: 9_783_802,
    });
    assert.deepEqual(
      data.points.map((point) => [point.day, point.alpha_day]),
      [
        ["2026-12-23", 3600],
        ["2026-12-22", 7200],
      ],
    );
  });

  test("an unrecorded rate leaves the shares and takes the amounts away", () => {
    const { data, share } = build({
      days,
      alpha: [{ day: "2026-12-23", alpha_day: 7200 }],
      price: null,
      paid: [paid("miner", 1, 20, 0.41 * 5)],
    });
    near(share("miners"), 0.41);
    near(share("largest_miners"), 0.41 / 5);
    assert.equal(data.alpha_day, null);
    assert.equal(data.parts[0]!.alpha_day, null);
    assert.equal(data.accounts[0]!.alpha_day, null);
    assert.equal(data.points[1]!.alpha_day, null);
    assert.equal(data.price, null);
  });

  test("what an owner's validator keeps is unknown without its take or stake", () => {
    const held = paid("validator", 1, OWNER, 4.1, { owner_held: true });
    for (const owner_validators of [
      [],
      [{ hotkey: key(101), take: null, own_stake: 0.5 }],
      [{ hotkey: key(101), take: 0.18, own_stake: null }],
    ])
      assert.equal(
        build({ paid: [held], owner_validators }).data.owner_validator_split,
        null,
      );
  });

  test("a part lists its twenty best paid accounts, ties by address", () => {
    const { data } = build(
      {
        paid: Array.from({ length: 22 }, (_, i) =>
          paid("miner", i, 50 + i, 0.1),
        ),
      },
      Array.from({ length: 22 }, (_, i) => linked(50 + i, [swap], null)),
    );
    const same = data.accounts.filter((row) => row.part === "same_owner");
    assert.equal(same.length, 20);
    assert.deepEqual(
      same.map((row) => row.coldkey),
      [...same.map((row) => row.coldkey)].sort(),
    );
  });
});

const answer = read({
  paid: [paid("miner", 1, 20, 4.1), paid("validator", 4, 30, 4.1)],
});
const env = (value: EmissionRecipientsRead | null | Error) => {
  const calls: [number, number][] = [];
  return {
    calls,
    env: {
      ...createLocalArtifactEnv(),
      EMISSION_RECIPIENTS_STORE: {
        recipients: async (netuid: number, days: number) => {
          calls.push([netuid, days]);
          if (value instanceof Error) throw value;
          return value;
        },
      },
      OWNER_LINKS_STORE: { links: async () => owner([]) },
    },
  };
};
const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
const get = (search: string, bound: object, init: RequestInit = {}) =>
  handleRequest(
    new Request(
      `https://api.metagraph.sh/api/v1/subnets/7/emission-recipients${search}`,
      { headers: { "cf-connecting-ip": "203.0.113.7" }, ...init },
    ),
    bound as never,
    ctx,
  );

describe("the three surfaces", () => {
  test("REST, GraphQL and MCP answer one read", async () => {
    const { env: bound, calls } = env(answer);
    const rest = await get("?window=30d", bound);
    assert.equal(rest.status, 200);
    const { data } = (await rest.json()) as Row;
    SubnetEmissionRecipientsArtifactSchema.parse(data);
    assert.equal(data.window_days, 30);
    const head = await get("?window=30d", bound, { method: "HEAD" });
    assert.equal(head.status, 200);

    const graphql = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{ subnet_emission_recipients(netuid: 7) {
            window epochs { count } parts { part share } } }`,
        }),
      }),
      bound as never,
    );
    const mirrored = ((await graphql.json()) as Row).data
      .subnet_emission_recipients;
    assert.equal(mirrored.window, "7d");
    assert.deepEqual(
      mirrored.parts,
      data.parts.map(({ part, share }: Row) => ({ part, share })),
    );

    const mcp = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_subnet_emission_recipients",
            arguments: { netuid: 7, window: "1d" },
          },
        }),
      }),
      bound as never,
    );
    const tool = ((await mcp.json()) as Row).result.structuredContent;
    assert.deepEqual(tool.parts, data.parts);
    assert.deepEqual(calls.at(-1), [7, 1]);
  });

  test("a failed read, no store and a refused budget claim no part", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failed = await get("", env(new Error("down")).env);
      assert.equal(failed.status, 200);
      const { data } = (await failed.json()) as Row;
      SubnetEmissionRecipientsArtifactSchema.parse(data);
      assert.deepEqual(data.parts, []);
      assert.equal(data.observed_block, null);
      assert.equal(logged.mock.calls.length, 1);
    } finally {
      logged.mockRestore();
    }
    const none = await emissionRecipients({}, 7, null);
    assert.equal(none.available, false);
    assert.equal(none.data.window, "7d");
    assert.equal(none.data.owner_links_read, false);

    assert.equal((await get("?window=90d", env(answer).env)).status, 400);
    const { env: bound, calls } = env(answer);
    const limited = await get("", {
      ...bound,
      DATA_RATE_LIMITER: { limit: async () => ({ success: false }) },
    });
    assert.equal(limited.status, 429);
    assert.deepEqual(calls, []);
  });

  test("each GraphQL selection is charged before the store is read", async () => {
    const debits: number[] = [];
    const { env: bound, calls } = env(answer);
    const response = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.7",
        },
        body: JSON.stringify({
          query: `{ a: subnet_emission_recipients(netuid: 7) { netuid }
            b: subnet_emission_recipients(netuid: 8, window: "30d") { netuid } }`,
        }),
      }),
      {
        ...bound,
        DATA_RATE_LIMITER: {
          limit: async ({ cost = 1 }: { cost?: number }) => {
            debits.push(cost);
            return { success: false };
          },
        },
      } as never,
    );
    assert.equal(response.status, 429);
    // The weight its REST route has, once an alias.
    assert.deepEqual(debits, [10]);
    assert.deepEqual(calls, []);
  });

  test("a store of the wrong shape is refused", () => {
    for (const value of [null, undefined, 1, {}])
      assert.equal(selectedEmissionRecipientsStore(value), null);
    for (const value of [null, 1, {}, { recipients: 1 }])
      assert.throws(
        () =>
          selectedEmissionRecipientsStore({ EMISSION_RECIPIENTS_STORE: value }),
        /Invalid native emission recipients store/,
      );
  });
});

test("the store reads every epoch by holder, mechanism and split", async () => {
  const db = new PGlite();
  try {
    for (const migration of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0074_market.sql",
      "0089_state_param_scopes.sql",
      "0117_mechanism_neurons.sql",
    ])
      await db.exec(
        readFileSync(
          new URL(`../migrations/postgres/${migration}`, import.meta.url),
          "utf8",
        ),
      );
    const k = (n: number) => `decode('${hex(n)}', 'hex')`;
    // Five equal parts of u64::MAX, which divides by five.
    const FIFTH = "3689348814741910323";
    await db.exec(`SET search_path TO state, market;
      CREATE TABLE market.pool_days (netuid integer, day date, alpha_out_emission bigint);
      INSERT INTO subnets (netuid, valid_from, valid_to, registered_at_block, owner_hotkey, owner_coldkey) VALUES
        (7, 100, 250, 100, ${k(2)}, ${k(1)}), (7, 250, NULL, 100, ${k(4)}, ${k(3)}), (9, 10, NULL, 10, ${k(2)}, ${k(1)});
      INSERT INTO subnet_emission_splits VALUES
        (7, 150, 260, 0, 0, ${FIFTH}, ${FIFTH}::numeric * 2, ${FIFTH}, '[{"target":3,"parts":"${FIFTH}"}]'),
        (7, 260, NULL, ${FIFTH}, 0, 0, ${FIFTH}::numeric * 2, ${FIFTH}::numeric * 2, '[]');
      INSERT INTO metagraph_epochs
        SELECT 7, b, timestamptz '2026-12-20 12:00Z' + d * interval '1 day', b - 1, 3, 0, 0,
          t, t, z, i, v, z, z, z, z, z, z
        FROM (SELECT ARRAY[true,true,true] AS t, ARRAY[0,0,0] AS z) c, (VALUES
          -- Before this registration's first captured split.
          (120, -1.0, ARRAY[1,0,0], ARRAY[1,0,0]),
          (200, 1.0, ARRAY[30,10,0], ARRAY[0,0,8]),
          (300, 2.0, ARRAY[0,65535,0], ARRAY[0,2,6]),
          (301, 2.1, ARRAY[0,0,0], ARRAY[0,0,5])) e(b, d, i, v);
      INSERT INTO mechanism_epochs VALUES
        (7, 1, 300, '2026-12-22 12:00Z', 299, ARRAY[5,0,5], ARRAY[0,0,0]),
        (7, 1, 301, '2026-12-22 14:24Z', 300, ARRAY[5], ARRAY[0]);
      INSERT INTO subnet_value_epochs VALUES
        (7, 290, now(), 290, '{"mechanism_count_current": 2, "mechanism_emission_split": [13107, 52428]}'),
        (7, 301, now(), 300, '{"mechanism_count_current": 2}');
      INSERT INTO neuron_registrations VALUES
        (7, 0, 100, 280, ${k(10)}, ${k(20)}, 100), (7, 0, 280, NULL, ${k(11)}, ${k(21)}, 280),
        (7, 1, 100, NULL, ${k(4)}, ${k(22)}, 100);
      INSERT INTO neuron_registrations VALUES (7, 2, 100, NULL, ${k(12)}, ${k(3)}, 100);
      INSERT INTO delegate_takes VALUES (${k(12)}, 10, NULL, 13107);
      INSERT INTO stake_shares VALUES (${k(3)}, ${k(12)}, 7, 10, NULL, 1), (${k(20)}, ${k(12)}, 7, 10, NULL, 3);
      INSERT INTO pool_days VALUES (7, '2026-12-20', 1000000000), (7, '2026-12-19', 5), (7, '2026-12-22', NULL);
      INSERT INTO pool_samples (netuid, block_number, observed_at, price) VALUES
        (7, 300, '2026-12-22 12:00Z', 2800000), (7, 301, '2026-12-22 14:00Z', NULL);
      INSERT INTO tao_usd (eth_block, observed_at, usd_per_tao, price_basis, pool_count, pools)
        VALUES (1, '2026-12-22 10:30Z', 210, 'wrapped_onchain_median', 3, '[]');`);
    const reader = {
      query: async <T>(text: string, values: unknown[] = []) =>
        (await db.query(toPositionalPlaceholders(text), values)).rows as T[],
    };
    const store = createStateEmissionRecipientsStore(reader, reader);
    const week = (await store.recipients(7, 7))!;
    assert.equal(week.registered_at_block, 100);
    assert.equal(week.block_number, 301);
    assert.equal(week.captured_ms, Date.parse("2026-12-22T14:24:00Z"));
    // Block 120 has no split in force, so its epoch is not read.
    assert.deepEqual(
      week.days.map(({ slots: _, ...day }) => day),
      [
        { day: "2026-12-22", epochs: 2, first_block: 299, last_block: 300 },
        { day: "2026-12-21", epochs: 1, first_block: 199, last_block: 199 },
      ],
    );
    const slots = week.days.map((day) => day.slots);
    near(slots[0]!.burned, 0.4);
    near(slots[0]!.miners, 0.8);
    near(slots[1]!.gamma, 0.2);
    near(slots[1]!.validators, 0.4);
    const part = (
      day: string,
      side: string,
      uid: number,
      coldkey: number,
      owner_held: boolean,
    ) =>
      week.paid.find(
        (row) =>
          row.day === day &&
          row.side === side &&
          row.uid === uid &&
          row.coldkey === key(coldkey) &&
          row.owner_held === owner_held,
      )?.part;
    // UID 0 changed hands at block 280, and is paid under each holder.
    near(part("2026-12-21", "miner", 0, 20, false), 0.2 * 0.75);
    near(part("2026-12-21", "miner", 1, 22, false), 0.2 * 0.25);
    // Block 300: a fifth of the slot is mechanism 0's and the rest
    // mechanism 1's. Block 301 has no stored split, so each takes half, and
    // the half no incentive was paid from is in nobody's part.
    near(
      part("2026-12-22", "miner", 0, 21, false),
      0.4 * 0.8 * 0.5 + 0.4 * 0.5,
    );
    // The owner's hotkey since block 250 is UID 1's; its coldkey holds UID 2.
    near(part("2026-12-22", "miner", 1, 22, true), 0.4 * 0.2);
    near(part("2026-12-22", "miner", 2, 3, true), 0.4 * 0.8 * 0.5);
    near(part("2026-12-22", "validator", 2, 3, true), 0.4 * 0.75 + 0.4);
    near(part("2026-12-21", "validator", 2, 3, false), 0.4);
    assert.equal(week.paid.length, 8);
    assert.deepEqual(
      week.splits.map((split) => split.valid_from),
      [260, 150],
    );
    assert.deepEqual(week.alpha, [{ day: "2026-12-20", alpha_day: 7200 }]);
    assert.deepEqual(week.price, {
      block_number: 300,
      observed_ms: Date.parse("2026-12-22T12:00:00Z"),
      alpha_price_tao: 0.0028,
      tao_usd: 210,
    });
    const kept = new Map(week.owner_validators.map((row) => [row.hotkey, row]));
    near(kept.get(key(12))!.take, 0.2);
    near(kept.get(key(12))!.own_stake, 0.25);
    // The owner hotkey is no delegate and holds no stake here.
    assert.deepEqual(kept.get(key(4)), {
      hotkey: key(4),
      take: null,
      own_stake: null,
    });
    SubnetEmissionRecipientsArtifactSchema.parse(
      buildEmissionRecipients(7, "7d", week, null, []),
    );

    // A shorter window ends at the same epoch, and reads the splits in it.
    await db.exec(`UPDATE tao_usd SET observed_at = '2026-12-22 09:00Z';
      DELETE FROM delegate_takes`);
    const one = (await store.recipients(7, 1))!;
    assert.deepEqual(
      one.days.map((day) => day.day),
      ["2026-12-22"],
    );
    assert.equal(one.splits.length, 1);
    assert.equal(one.price!.tao_usd, null);
    // One answer is shared for a minute.
    assert.equal(await store.recipients(7, 7), week);

    // No epoch, no price and no paid UID are each their own absence.
    assert.equal(await store.recipients(9, 7), null);
    assert.equal(await store.recipients(8, 7), null);
    await db.exec(`DELETE FROM neuron_registrations; DELETE FROM pool_samples`);
    const empty = (await store.recipients(7, 30))!;
    assert.deepEqual(empty.paid, []);
    assert.deepEqual(empty.owner_validators, []);
    assert.equal(empty.price, null);
    for (const [netuid, days] of [
      [-1, 7],
      [1.5, 7],
      [65536, 7],
      [7, 0],
      [7, 31],
      [7, 1.5],
    ] as const)
      await assert.rejects(store.recipients(netuid, days), /Invalid native/);
  } finally {
    await db.close();
  }
});
