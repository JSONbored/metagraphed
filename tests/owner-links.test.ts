// The owner-links serving family: the pure builder and its decline, the
// native store seam, the state/chain store's reads, and the REST handler,
// router and MCP mirror.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildSubnetOwnerLinks,
  loadSubnetOwnerLinks,
  OWNER_LINKS_CANNOT_SEE,
  ownerLinkSourceUrl,
} from "../src/owner-links.ts";
import {
  OWNER_LINK_ACCOUNT_CAP,
  OWNER_LINK_STAKE_TRANSFER_CAP,
  OWNER_LINK_SWAP_METHODS,
  OWNER_LINK_TRANSFER_SPAN_CAP,
  selectedOwnerLinksStore,
  type OwnerLinkedAccount,
  type OwnerLinksRead,
  type OwnerLinksStore,
} from "../src/owner-links-store.ts";
import { createStateOwnerLinksStore } from "../src/db/state-owner-links.ts";
import { SubnetOwnerLinksArtifactSchema } from "../schemas-src/routes/subnet-owner-links.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { handleSubnetOwnerLinks } from "../workers/request-handlers/entities.ts";
import { handleRequest } from "../workers/api.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import type { Row } from "./row-type.ts";

const CAPTURED_MS = 1_764_633_600_000;
const CAPTURED_ISO = new Date(CAPTURED_MS).toISOString();
const EVENT_MS = CAPTURED_MS - 60_000;
const EVENT_ISO = new Date(EVENT_MS).toISOString();
const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;
const hex = (byte: string) => byte.repeat(32);

// Keys by role: the owner's coldkey and hotkey, a hotkey the owner
// registered, accounts linked by a swap or a transfer, and an outsider.
const OWNER = hex("0a");
const OWNER_HOTKEY = hex("0b");
const OWNER_UID_HOTKEY = hex("0c");
const FUNDED_HOTKEY = hex("0d");
const SUCCESSOR_HOTKEY = hex("0e");
const CHILD = hex("0f");
const FUNDED_UID = hex("1a"); // funded, holds a UID
const FUNDED_STAKE = hex("1b"); // funded, holds stake only
const SUCCESSOR = hex("1c");
const PREDECESSOR = hex("1d");
const PAID = hex("1e"); // funded, holds nothing on the subnet

const READ: OwnerLinksRead = {
  block_number: 7_200_100,
  captured_ms: CAPTURED_MS,
  owner_coldkey: ss58(OWNER),
  owner_hotkey: ss58(OWNER_HOTKEY),
  owner_hotkeys: [
    { hotkey: ss58(OWNER_UID_HOTKEY), uids: [0] },
    { hotkey: ss58(OWNER_HOTKEY), uids: [] },
  ],
  accounts: [
    {
      coldkey: ss58(FUNDED_UID),
      hotkeys: [{ hotkey: ss58(FUNDED_HOTKEY), uids: [1] }],
      holds_uid: true,
      holds_stake: false,
      payees: null,
      links: [
        {
          relation: "funded-by-owner",
          method: "Transfer",
          block_number: 1000,
          event_index: 7,
          produced_ms: EVENT_MS,
          last_block: 5000,
          amount_rao: "3000000000",
          transfers: 3,
        },
      ],
    },
    {
      coldkey: ss58(PREDECESSOR),
      hotkeys: [],
      holds_uid: false,
      holds_stake: false,
      payees: null,
      links: [
        {
          relation: "predecessor",
          method: "ColdkeySwapped",
          block_number: 800,
          event_index: null,
          produced_ms: null,
          last_block: null,
          amount_rao: null,
          transfers: null,
        },
      ],
    },
  ],
  child_keys: [
    {
      parent: ss58(OWNER_HOTKEY),
      child: ss58(CHILD),
      proportion: "1844674407370955161",
      since_block: 700,
    },
  ],
  coverage: {
    relations_from: 0,
    relations_through: 6000,
    relations_derived: true,
    stake_transfers_derived: false,
    transfers_from: 401,
    transfers_through: 6000,
    transfers_folded: false,
  },
  transfers_capped: true,
  stake_transfers_capped: false,
};

test("GraphQL returns owner evidence, exact rao, child keys and coverage", async () => {
  // Select the coverage separately to keep each request within the public
  // complexity budget. Together the selections cover the complete answer.
  const query = async (
    netuid: number,
    read: OwnerLinksRead | null,
    coverageOnly = false,
  ) => {
    const fields = coverageOnly
      ? `coverage {
          relations_from relations_through relations_derived
          stake_transfers_derived transfers_from transfers_through transfers_folded
        } transfers_capped stake_transfers_capped cannot_see`
      : `schema_version netuid observed_block captured_at owner_coldkey
         owner_hotkey owner_hotkeys { hotkey uids } account_count
         accounts {
           coldkey verdict evidence { kind source_url observed_at }
           hotkeys { hotkey uids } holds_uid holds_stake
           links { relation method block_number event_index last_block transfers amount_rao }
         }
         owner_child_keys { parent child proportion since_block }`;
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{ subnet_owner_links(netuid: ${netuid}) { ${fields} } }`,
        }),
      }),
      {
        ...createLocalArtifactEnv(),
        OWNER_LINKS_STORE: store({ links: async () => read }),
      } as unknown as Env,
    );
    return (await res.json()) as Row;
  };
  for (const read of [READ, { ...READ, accounts: [] }, null]) {
    const answer = await query(7, read);
    const coverage = await query(7, read, true);
    assert.equal(answer.errors, undefined);
    assert.equal(coverage.errors, undefined);
    assert.deepEqual(
      {
        ...((answer.data as Row).subnet_owner_links as Row),
        ...((coverage.data as Row).subnet_owner_links as Row),
      },
      buildSubnetOwnerLinks(read, 7),
    );
  }
  const [error] = (await query(-1, READ)).errors as Row[];
  assert.equal((error!.extensions as Row).code, "BAD_USER_INPUT");
});

function store(overrides: Partial<OwnerLinksStore> = {}): OwnerLinksStore {
  return { links: async () => READ, ...overrides };
}

describe("buildSubnetOwnerLinks", () => {
  test("no read is the decline: null count, empty lists, the blind spots still stated", () => {
    const data = buildSubnetOwnerLinks(null, 7);
    assert.equal(data.netuid, 7);
    assert.equal(data.observed_block, null);
    assert.equal(data.captured_at, null);
    assert.equal(data.owner_coldkey, null);
    assert.equal(data.owner_hotkey, null);
    assert.deepEqual(data.owner_hotkeys, []);
    assert.equal(data.account_count, null);
    assert.deepEqual(data.accounts, []);
    assert.equal(data.owner_child_keys, null);
    assert.equal(data.coverage, null);
    assert.equal(data.transfers_capped, null);
    assert.equal(data.stake_transfers_capped, null);
    assert.deepEqual(data.cannot_see, [...OWNER_LINKS_CANNOT_SEE]);
    SubnetOwnerLinksArtifactSchema.parse(data);
  });

  test("each linked account is affiliated with one cited evidence entry per link", () => {
    const data = buildSubnetOwnerLinks(READ, 7);
    assert.equal(data.observed_block, 7_200_100);
    assert.equal(data.captured_at, CAPTURED_ISO);
    assert.equal(data.account_count, 2);
    const [funded, predecessor] = data.accounts as Row[];
    assert.equal(funded!.verdict, "affiliated");
    assert.deepEqual(funded!.evidence, [
      {
        kind: "funding-path",
        source_url: "https://metagraph.sh/events/1000/7",
        observed_at: EVENT_ISO,
      },
    ]);
    assert.deepEqual((funded!.links as Row[])[0], {
      relation: "funded-by-owner",
      method: "Transfer",
      block_number: 1000,
      event_index: 7,
      last_block: 5000,
      transfers: 3,
      amount_rao: "3000000000",
    });
    // A swap is a key rotation; with no event index it cites the block, and
    // with no block time it is dated by the owner read.
    assert.deepEqual(predecessor!.evidence, [
      {
        kind: "key-rotation",
        source_url: "https://metagraph.sh/blocks/800",
        observed_at: CAPTURED_ISO,
      },
    ]);
    assert.deepEqual(data.owner_child_keys, READ.child_keys);
    assert.deepEqual(data.coverage, READ.coverage);
    assert.equal(data.transfers_capped, true);
    assert.equal(data.stake_transfers_capped, false);
    SubnetOwnerLinksArtifactSchema.parse(data);
  });

  test("stake the owner coldkey transferred is a funding path, with no summed amount", () => {
    const staked: OwnerLinkedAccount = {
      coldkey: ss58(FUNDED_STAKE),
      hotkeys: [],
      holds_uid: false,
      holds_stake: true,
      payees: null,
      links: [
        {
          relation: "stake-from-owner",
          method: "StakeTransferred",
          block_number: 1200,
          event_index: 4,
          produced_ms: EVENT_MS,
          last_block: 1300,
          amount_rao: null,
          transfers: 2,
        },
      ],
    };
    const data = buildSubnetOwnerLinks(
      { ...READ, accounts: [staked], stake_transfers_capped: true },
      7,
    );
    const [account] = data.accounts as Row[];
    assert.deepEqual(account!.evidence, [
      {
        kind: "funding-path",
        source_url: "https://metagraph.sh/events/1200/4",
        observed_at: EVENT_ISO,
      },
    ]);
    assert.deepEqual((account!.links as Row[])[0], {
      relation: "stake-from-owner",
      method: "StakeTransferred",
      block_number: 1200,
      event_index: 4,
      last_block: 1300,
      transfers: 2,
      amount_rao: null,
    });
    assert.equal(data.stake_transfers_capped, true);
    SubnetOwnerLinksArtifactSchema.parse(data);
  });

  test("the schema refuses an affiliated account with no evidence", () => {
    const data = buildSubnetOwnerLinks(READ, 7);
    const [funded] = data.accounts as Row[];
    funded!.evidence = [];
    assert.throws(() => SubnetOwnerLinksArtifactSchema.parse(data));
  });

  test("a read with no usable time dates nothing and leaves child keys unread", () => {
    const data = buildSubnetOwnerLinks(
      { ...READ, captured_ms: 0, child_keys: null },
      7,
    );
    assert.equal(data.captured_at, null);
    assert.equal(data.owner_child_keys, null);
    const [, predecessor] = data.accounts as Row[];
    assert.equal((predecessor!.evidence as Row[])[0]!.observed_at, "");
  });

  test("the list is capped and the count is not", () => {
    const account = READ.accounts[0]!;
    const accounts: OwnerLinkedAccount[] = Array.from(
      { length: OWNER_LINK_ACCOUNT_CAP + 1 },
      () => account,
    );
    const data = buildSubnetOwnerLinks({ ...READ, accounts }, 7);
    assert.equal(data.account_count, OWNER_LINK_ACCOUNT_CAP + 1);
    assert.equal((data.accounts as Row[]).length, OWNER_LINK_ACCOUNT_CAP);
  });

  test("an observed owner with no links is a measured zero", () => {
    const data = buildSubnetOwnerLinks({ ...READ, accounts: [] }, 7);
    assert.equal(data.account_count, 0);
  });

  test("the source url names the event, else its block", () => {
    const event = READ.accounts[0]!.links[0]!;
    assert.equal(
      ownerLinkSourceUrl(event),
      "https://metagraph.sh/events/1000/7",
    );
    assert.equal(
      ownerLinkSourceUrl({ ...event, event_index: null }),
      "https://metagraph.sh/blocks/1000",
    );
  });

  test("the blind spots use measured words only", () => {
    for (const line of OWNER_LINKS_CANNOT_SEE)
      assert.doesNotMatch(line, /scam|dump|rug|fraud|insider|suspicious/i);
  });
});

describe("selectedOwnerLinksStore and the loader", () => {
  test("an absent store is the decline", async () => {
    assert.equal(selectedOwnerLinksStore({}), null);
    assert.equal(selectedOwnerLinksStore(null), null);
    assert.equal(await loadSubnetOwnerLinks({}, 7), null);
  });

  test("a bound store answers through the loader", async () => {
    assert.deepEqual(
      await loadSubnetOwnerLinks({ OWNER_LINKS_STORE: store() }, 7),
      READ,
    );
  });

  test("a failed read is the decline, not a thrown request", async () => {
    const env = {
      OWNER_LINKS_STORE: store({
        links: async () => {
          throw new Error("pg down");
        },
      }),
    };
    assert.equal(await loadSubnetOwnerLinks(env, 7), null);
  });

  test("a misshapen store is a configuration error", () => {
    for (const bad of [null, {}, { links: 1 }]) {
      assert.throws(
        () => selectedOwnerLinksStore({ OWNER_LINKS_STORE: bad }),
        /Invalid native owner links store/,
      );
    }
  });
});

describe("createStateOwnerLinksStore", () => {
  type Call = { text: string; values?: unknown[] };
  /** One fake source: each query answered by the first matching rule. */
  function source(rules: Array<[RegExp, (values?: unknown[]) => Row[]]>) {
    const calls: Call[] = [];
    return {
      calls,
      query: async <T>(text: string, values?: unknown[]) => {
        calls.push({ text, values });
        const rule = rules.find(([match]) => match.test(text));
        return (rule ? rule[1](values) : []) as T[];
      },
    };
  }
  const families = (seen: string[]) =>
    [
      /FROM observations WHERE/,
      (values?: unknown[]) =>
        seen
          .filter((family) => (values![0] as string[]).includes(family))
          .map((family) => ({ family })),
    ] as [RegExp, (values?: unknown[]) => Row[]];
  const ALL = ["subnets", "metagraph", "stake_shares", "child_keys"];
  const OWNER_ROW = {
    hotkey: OWNER_HOTKEY,
    coldkey: OWNER,
    block: "7200100",
    captured: String(CAPTURED_MS),
  };

  test("a netuid outside u16 is refused before any read", async () => {
    const state = source([]);
    const links = createStateOwnerLinksStore(state, source([]), source([]));
    for (const bad of [-1, 65536, 1.5])
      await assert.rejects(links.links(bad), /Invalid native owner links/);
    assert.equal(state.calls.length, 0);
  });

  test("before the families are observed the read is null, and nothing else is read", async () => {
    const state = source([families(["subnets", "metagraph", "child_keys"])]);
    const views = source([]);
    const chain = source([]);
    const read = await createStateOwnerLinksStore(state, views, chain).links(7);
    assert.equal(read, null);
    assert.equal(state.calls.length, 1);
    assert.equal(views.calls.length + chain.calls.length, 0);
  });

  test("a subnet with no owner row is null", async () => {
    const state = source([families(ALL)]);
    const read = await createStateOwnerLinksStore(
      state,
      source([]),
      source([]),
    ).links(7);
    assert.equal(read, null);
  });

  test("links are one step from the owner coldkey, a payment counting only toward a participant", async () => {
    const state = source([
      families(ALL),
      [/FROM subnets s/, () => [OWNER_ROW]],
      [
        /FROM neuron_registrations/,
        () => [
          { uid: 0, hotkey: OWNER_UID_HOTKEY, coldkey: OWNER },
          { uid: 1, hotkey: FUNDED_HOTKEY, coldkey: FUNDED_UID },
          { uid: 2, hotkey: SUCCESSOR_HOTKEY, coldkey: SUCCESSOR },
          { uid: 3, hotkey: hex("2f"), coldkey: FUNDED_UID },
        ],
      ],
      [
        /FROM child_keys/,
        () => [
          {
            parent: OWNER_HOTKEY,
            child: CHILD,
            proportion: "1844674407370955161",
            since: "700",
          },
        ],
      ],
      [
        /FROM stake_shares/,
        () => [{ coldkey: FUNDED_STAKE }, { coldkey: SUCCESSOR }],
      ],
    ]);
    const views = source([
      [
        /family = 'stake'/,
        () => [
          // To an account holding stake here: listed beside its TAO path.
          {
            other: FUNDED_STAKE,
            transfers: "2",
            first_block: "1500",
            last_block: "1600",
            event_index: 4,
            produced: String(EVENT_MS),
            total: "3",
          },
          // To an account holding nothing here: not listed.
          {
            other: hex("2e"),
            transfers: "1",
            first_block: "1700",
            last_block: "1700",
            event_index: 0,
            produced: null,
            total: "3",
          },
        ],
      ],
      [
        /FROM relation_event_rows/,
        () => [
          {
            relation: "successor",
            method: "ColdkeySwapped",
            other: SUCCESSOR,
            block: "900",
            event_index: 3,
            produced: String(EVENT_MS),
          },
          {
            relation: "predecessor",
            method: "AllBalanceUnstakedAndTransferredToNewColdkey",
            other: PREDECESSOR,
            block: "800",
            event_index: 1,
            produced: null,
          },
        ],
      ],
      [
        /FROM relation_coverage/,
        () => [
          {
            complete_from: "0",
            complete_through: "6000",
            derived: true,
            refilling: ["stake"],
          },
        ],
      ],
    ]);
    const window = { floor: "100", head: "6000", pending: "400" };
    const span = (
      id: string,
      key: string,
      first: string,
      last: string,
      transfers: string,
      amount: string | null,
    ) => ({
      ...window,
      account: "10",
      recipient_id: id,
      recipient: key,
      transfers,
      amount_rao: amount,
      first_block: first,
      last_block: last,
      spans: String(OWNER_LINK_TRANSFER_SPAN_CAP),
    });
    const chain = source([
      [
        /chain\.transfer_pair_spans/,
        () => [
          span("11", FUNDED_UID, "1000", "5000", "3", "3000000000"),
          // The same newest block as the first: the tie goes to key order.
          span("12", FUNDED_STAKE, "2000", "5000", "1", null),
          span("13", PAID, "3000", "3000", "1", "5"),
          // A swap-linked account the owner also paid: one account, two
          // links; its citation is not found in its block.
          span("14", SUCCESSOR, "950", "950", "1", "7"),
        ],
      ],
      [
        /unnest\(/,
        () => [
          {
            recipient_id: "11",
            event_index: 7,
            produced: String(EVENT_MS),
          },
          { recipient_id: "12", event_index: null, produced: null },
        ],
      ],
    ]);
    const read = await createStateOwnerLinksStore(state, views, chain).links(7);

    assert.equal(read!.block_number, 7_200_100);
    assert.equal(read!.captured_ms, CAPTURED_MS);
    assert.equal(read!.owner_coldkey, ss58(OWNER));
    // SubnetOwnerHotkey holds no UID, so it sorts after the owner's
    // registered hotkey.
    assert.deepEqual(read!.owner_hotkeys, [
      { hotkey: ss58(OWNER_UID_HOTKEY), uids: [0] },
      { hotkey: ss58(OWNER_HOTKEY), uids: [] },
    ]);
    assert.deepEqual(read!.child_keys, [
      {
        parent: ss58(OWNER_HOTKEY),
        child: ss58(CHILD),
        proportion: "1844674407370955161",
        since_block: 700,
      },
    ]);
    // The recipient holding neither a UID nor stake is not listed; the rest
    // are newest link first.
    assert.deepEqual(
      read!.accounts.map((account) => account.coldkey),
      [FUNDED_UID, FUNDED_STAKE, SUCCESSOR, PREDECESSOR].map(ss58),
    );
    const [funded, staked, successor, predecessor] = read!.accounts;
    assert.deepEqual(funded!.hotkeys, [
      { hotkey: ss58(FUNDED_HOTKEY), uids: [1] },
      { hotkey: ss58(hex("2f")), uids: [3] },
    ]);
    assert.equal(funded!.holds_uid, true);
    assert.equal(funded!.holds_stake, false);
    assert.deepEqual(funded!.links, [
      {
        relation: "funded-by-owner",
        method: "Transfer",
        block_number: 1000,
        event_index: 7,
        produced_ms: EVENT_MS,
        last_block: 5000,
        amount_rao: "3000000000",
        transfers: 3,
      },
    ]);
    assert.equal(staked!.holds_uid, false);
    assert.equal(staked!.holds_stake, true);
    assert.equal(staked!.links[0]!.event_index, null);
    assert.equal(staked!.links[0]!.amount_rao, null);
    // Its stake path, older than its TAO path, cited to its first transfer
    // and carrying no summed amount.
    assert.deepEqual(staked!.links[1], {
      relation: "stake-from-owner",
      method: "StakeTransferred",
      block_number: 1500,
      event_index: 4,
      produced_ms: EVENT_MS,
      last_block: 1600,
      amount_rao: null,
      transfers: 2,
    });
    assert.equal(successor!.holds_uid, true);
    assert.equal(successor!.holds_stake, true);
    assert.deepEqual(
      successor!.links.map((link) => link.relation),
      ["funded-by-owner", "successor"],
    );
    assert.equal(successor!.links[0]!.event_index, null);
    assert.deepEqual(successor!.links[1], {
      relation: "successor",
      method: "ColdkeySwapped",
      block_number: 900,
      event_index: 3,
      produced_ms: EVENT_MS,
      last_block: null,
      amount_rao: null,
      transfers: null,
    });
    // A swap is listed whatever the account holds.
    assert.equal(predecessor!.holds_uid, false);
    // Five accounts were paid TAO or stake in the 30 days up to the newest
    // transfer to the first, participants or not, and one up to block 950.
    assert.equal(funded!.payees, 5);
    assert.equal(successor!.payees, 1);
    assert.equal(predecessor!.payees, null);
    assert.equal(predecessor!.holds_stake, false);
    assert.equal(predecessor!.links[0]!.produced_ms, null);

    // The stake family still refilling holds its paths' claim, not the
    // swaps'.
    assert.deepEqual(read!.coverage, {
      relations_from: 0,
      relations_through: 6000,
      relations_derived: true,
      stake_transfers_derived: false,
      transfers_from: 401,
      transfers_through: 6000,
      transfers_folded: false,
    });
    assert.equal(read!.transfers_capped, true);
    assert.equal(read!.stake_transfers_capped, false);

    // The swap read names only carried-out swaps, both sides, the owner key
    // bound; the stake probe names every candidate once; the citation read
    // names only the kept recipients, at their first blocks, from the owner.
    const swapCall = views.calls.find((c) => /'key_swap'/.test(c.text));
    assert.deepEqual(swapCall!.values, [
      "finney",
      [...OWNER_LINK_SWAP_METHODS],
      OWNER,
      "finney",
      [...OWNER_LINK_SWAP_METHODS],
      OWNER,
    ]);
    const stakeTransfers = views.calls.find((c) => /'stake'/.test(c.text));
    assert.deepEqual(stakeTransfers!.values, ["finney", OWNER]);
    assert.match(
      stakeTransfers!.text,
      /method = 'StakeTransferred' AND account = decode\(\?, 'hex'\)/,
    );
    const stakeCall = state.calls.find((c) => /FROM stake_shares/.test(c.text));
    assert.deepEqual(
      new Set(JSON.parse(stakeCall!.values![1] as string)),
      new Set([
        SUCCESSOR,
        PREDECESSOR,
        FUNDED_UID,
        FUNDED_STAKE,
        PAID,
        hex("2e"),
      ]),
    );
    const citeCall = chain.calls.find((c) => /unnest\(/.test(c.text));
    assert.deepEqual(citeCall!.values, [
      ["11", "12", "14"],
      ["1000", "2000", "950"],
      // Each first block is an arm of its own, with its own recipients.
      ...["finney", "1000", "10", ["11"]],
      ...["finney", "2000", "10", ["12"]],
      ...["finney", "950", "10", ["14"]],
      "finney",
    ]);
  });

  test("an owner with nothing linked reads no stake and cites nothing; unobserved child keys are null", async () => {
    const state = source([
      families(["subnets", "metagraph", "stake_shares"]),
      [/FROM subnets s/, () => [OWNER_ROW]],
      [
        // SubnetOwnerHotkey can hold a UID registered under another coldkey.
        /FROM neuron_registrations/,
        () => [{ uid: 5, hotkey: OWNER_HOTKEY, coldkey: hex("2a") }],
      ],
    ]);
    const views = source([]);
    const chain = source([]);
    const read = await createStateOwnerLinksStore(state, views, chain).links(7);
    assert.deepEqual(read!.owner_hotkeys, [
      { hotkey: ss58(OWNER_HOTKEY), uids: [5] },
    ]);
    assert.deepEqual(read!.accounts, []);
    assert.equal(read!.child_keys, null);
    // No chain coverage row: nothing is known complete.
    assert.deepEqual(read!.coverage, {
      relations_from: null,
      relations_through: null,
      relations_derived: false,
      stake_transfers_derived: false,
      transfers_from: null,
      transfers_through: null,
      transfers_folded: false,
    });
    assert.equal(read!.transfers_capped, false);
    assert.equal(read!.stake_transfers_capped, false);
    assert.ok(
      state.calls.every((c) => !/child_keys|stake_shares/.test(c.text)),
    );
    assert.ok(chain.calls.every((c) => !/unnest\(/.test(c.text)));
  });

  test("stake transfers read to the cap are capped, and derived once no refill is pending", async () => {
    const state = source([
      families(ALL),
      [/FROM subnets s/, () => [OWNER_ROW]],
      [
        /FROM neuron_registrations/,
        () => [{ uid: 0, hotkey: OWNER_HOTKEY, coldkey: OWNER }],
      ],
    ]);
    const views = source([
      [
        /family = 'stake'/,
        () => [
          {
            other: PAID,
            transfers: String(OWNER_LINK_STAKE_TRANSFER_CAP),
            first_block: "10",
            last_block: "20",
            event_index: 0,
            produced: null,
            total: String(OWNER_LINK_STAKE_TRANSFER_CAP),
          },
        ],
      ],
      [
        /FROM relation_coverage/,
        () => [
          {
            complete_from: "0",
            complete_through: "6000",
            derived: true,
            refilling: [],
          },
        ],
      ],
    ]);
    const read = await createStateOwnerLinksStore(
      state,
      views,
      source([]),
    ).links(7);
    assert.equal(read!.stake_transfers_capped, true);
    assert.equal(read!.coverage.stake_transfers_derived, true);
    // PAID holds nothing here, so its stake path is not listed.
    assert.deepEqual(read!.accounts, []);
  });

  test("an owner coldkey that never sent a transfer is a folded, empty window", async () => {
    const state = source([
      families(ALL),
      [/FROM subnets s/, () => [OWNER_ROW]],
      [
        /FROM neuron_registrations/,
        () => [{ uid: 0, hotkey: OWNER_HOTKEY, coldkey: OWNER }],
      ],
    ]);
    const chain = source([
      [
        /chain\.transfer_pair_spans/,
        () => [
          {
            floor: "100",
            head: "6000",
            pending: null,
            account: null,
            recipient_id: null,
            recipient: null,
            transfers: null,
            amount_rao: null,
            first_block: null,
            last_block: null,
            spans: null,
          },
        ],
      ],
    ]);
    const read = await createStateOwnerLinksStore(
      state,
      source([]),
      chain,
    ).links(7);
    assert.deepEqual(read!.owner_hotkeys, [
      { hotkey: ss58(OWNER_HOTKEY), uids: [0] },
    ]);
    assert.deepEqual(read!.child_keys, []);
    assert.equal(read!.coverage.transfers_from, 100);
    assert.equal(read!.coverage.transfers_folded, true);
    assert.equal(read!.transfers_capped, false);
    assert.deepEqual(read!.accounts, []);
  });
});

describe("the REST handler and router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  test("no bound store is the schema-stable decline", async () => {
    const res = await handleSubnetOwnerLinks(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/owner-links"),
      {} as unknown as Env,
      7,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    assert.equal((body.data as Row).account_count, null);
    assert.equal(
      (body.meta as Row).artifact_path,
      "/metagraph/subnets/7/owner-links.json",
    );
  });

  test("the router dispatches the path to a bound store", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/owner-links"),
      { OWNER_LINKS_STORE: store() } as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.account_count, 2);
    assert.equal(data.owner_coldkey, ss58(OWNER));
  });

  test("a spent data budget is a 429 before any read", async () => {
    let limited = 0;
    let reads = 0;
    const env = {
      OWNER_LINKS_STORE: store({
        links: async () => {
          reads += 1;
          return READ;
        },
      }),
      DATA_RATE_LIMITER: {
        limit() {
          limited += 1;
          return Promise.resolve({ success: false });
        },
      },
    } as unknown as Env;
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/owner-links"),
      env,
      ctx,
    );
    assert.equal(res.status, 429);
    assert.equal(limited, 1);
    assert.equal(reads, 0);
  });

  test("testnet has no variant (the owner state has no network column)", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/testnet/subnets/7/owner-links",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 404);
  });

  test("rejects a query parameter: the route takes none", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/subnets/7/owner-links?limit=5",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });
});

describe("the MCP mirror", () => {
  test("get_subnet_owner_links answers the same reading", async () => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_subnet_owner_links",
            arguments: { netuid: 7 },
          },
        }),
      }),
      { ...createLocalArtifactEnv(), OWNER_LINKS_STORE: store() } as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    const body = (await res.json()) as Row;
    const data = (body.result as Row).structuredContent as Row;
    assert.equal(data.account_count, 2);
    assert.equal(
      ((data.accounts as Row[])[0]!.evidence as Row[])[0]!.kind,
      "funding-path",
    );
  });
});
