// One account's funding: the chain-core reads, the pure builder and its
// decline, and the REST handler, router and MCP mirror.
import assert from "node:assert/strict";
import { afterEach, describe, test } from "vitest";
import {
  ACCOUNT_FUNDING_CANNOT_SEE,
  buildAccountFunding,
  FUNDING_FIRST_FUNDER_CAP,
  FUNDING_HUB_RECIPIENTS,
  FUNDING_RECIPIENT_LIST_CAP,
  FUNDING_RECIPIENT_SPAN_CAP,
  FUNDING_TIED_BLOCKS_PER_READ,
  FUNDING_WINDOW_BLOCKS,
  loadAccountFunding,
  readAccountFunding,
  readFirstFunders,
  type AccountFundingRead,
} from "../src/chain-core-account-funding.ts";
import { AccountFundingArtifactSchema } from "../schemas-src/routes/account-funding.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { handleAccountFunding } from "../workers/request-handlers/entities.ts";
import { handleRequest } from "../workers/api.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import type { Row } from "./row-type.ts";

afterEach(() => resetModuleState());

const EVENT_MS = 1_764_633_600_000;
const hex = (byte: string) => byte.repeat(32);
const ss58 = (key: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(key, "hex"))) as string;
const ACCOUNT_HEX = hex("0a");
const ACCOUNT = ss58(ACCOUNT_HEX);

type Call = { text: string; values?: unknown[] };
/** A fake chain store: each query answered by the first matching rule. */
function chain(rules: Array<[RegExp, (values?: unknown[]) => Row[]]>) {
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
const WINDOW = /FROM chain\.coverage c/;
const FIRST_SPANS = /t\.recipient = \?::bigint/;
const RECIPIENTS = /s\.sender = \?::bigint/;
const CITES = /unnest\(/;

const windowRow = (overrides: Row = {}) => ({
  floor: "100",
  head: "1000000",
  pending: null,
  account: "10",
  first_seen: "5000",
  first_span: null,
  ...overrides,
});
const firstSpan = (id: string, key: string, first: string) => ({
  sender_id: id,
  sender: key,
  first_block: first,
  last_block: String(Number(first) + 10),
  transfers: "2",
  amount_rao: "1000000000",
});
const recipient = (key: string, last: string, spans = "3") => ({
  recipient: key,
  first_block: "900000",
  last_block: last,
  transfers: "1",
  amount_rao: "5",
  spans,
});

describe("readAccountFunding", () => {
  test("citations start while the outbound scan is pending", async () => {
    const store = chain([
      [WINDOW, () => [windowRow()]],
      [FIRST_SPANS, () => [firstSpan("11", hex("1a"), "5000")]],
      [CITES, () => [{ sender_id: "11", event_index: 0, produced: null }]],
    ]);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const result = readAccountFunding(
      {
        async query<T>(text: string, values?: unknown[]) {
          const rows = store.query<T>(text, values);
          if (RECIPIENTS.test(text)) await pending;
          return rows;
        },
      },
      ACCOUNT,
    );
    // Let the already resolved queries drain, without a latency threshold.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const invoked = store.calls.filter(({ text }) => CITES.test(text));
    release();
    assert.equal((await result)?.first_funders[0]?.event_index, 0);
    assert.equal(invoked.length, 1);
    assert.equal(store.calls.length, 4);
  });

  test("an earlier event narrows the lookup to one account span", async () => {
    for (const seen of [null, "9588685"]) {
      const store = chain([
        [WINDOW, () => [windowRow({ first_seen: seen, first_span: "95407" })]],
        [FIRST_SPANS, () => [firstSpan("11", hex("1a"), "9540738")]],
        [/AS first_event/, () => [{ first_event: "9540701" }]],
      ]);
      const read = await readAccountFunding(store, ACCOUNT);
      assert.equal(read?.first_seen_block, 9_540_701);
      assert.deepEqual(
        store.calls.find((c) => c.text.includes("AS first_event"))?.values,
        ["finney", 9_540_700, 9_540_799, "10", "10"],
      );
    }
  });

  test("transfer evidence and an unknown first block stay consistent", async () => {
    const from = (seen: string | null) => [
      windowRow({ first_seen: seen, first_span: "500" }),
    ];
    const read = await readAccountFunding(
      chain([
        [WINDOW, () => from("5000")],
        [FIRST_SPANS, () => [firstSpan("11", hex("1a"), "99")]],
      ]),
      ACCOUNT,
    );
    assert.equal(read?.first_seen_block, 99);
    assert.equal(buildAccountFunding(read, ACCOUNT).coverage_limited, true);
    const unknown = await readAccountFunding(
      chain([[WINDOW, () => from(null)]]),
      ACCOUNT,
    );
    assert.equal(unknown?.first_seen_block, null);
  });

  test("a malformed address is refused before any read", async () => {
    const store = chain([]);
    await assert.rejects(
      readAccountFunding(store, "not-an-address"),
      /Invalid native funding account/,
    );
    assert.equal(store.calls.length, 0);
  });

  test("no account-event coverage is null", async () => {
    assert.equal(await readAccountFunding(chain([]), ACCOUNT), null);
  });

  test("an account the core has never seen has no funders and no recipients, and reads nothing else", async () => {
    const store = chain([
      [WINDOW, () => [windowRow({ account: null, first_seen: null })]],
    ]);
    const read = await readAccountFunding(store, ACCOUNT);
    assert.deepEqual(read, {
      first_seen_block: null,
      coverage: {
        transfers_from: 100,
        transfers_through: 1_000_000,
        transfers_folded: true,
      },
      first_funders: [],
      window_from_block: 784_000,
      recipients: [],
      recipients_capped: false,
    });
    assert.equal(store.calls.length, 1);
    assert.deepEqual(store.calls[0]!.values, ["finney", ACCOUNT_HEX, "finney"]);
  });

  test("the first distinct funders, oldest first, each cited to its first transfer", async () => {
    const senders = ["11", "12", "13", "14", "15", "16"];
    const store = chain([
      [WINDOW, () => [windowRow({ pending: "399" })]],
      [
        FIRST_SPANS,
        () => [
          firstSpan("11", hex("1a"), "5000"),
          // A second span from a sender already read is not a new funder.
          firstSpan("11", hex("1a"), "6000"),
          ...senders
            .slice(1)
            .map((id, i) => firstSpan(id, hex(`2${i}`), String(7000 + i))),
        ],
      ],
      [
        RECIPIENTS,
        () => [
          recipient(hex("3a"), "999000", String(FUNDING_RECIPIENT_SPAN_CAP)),
          recipient(hex("3b"), "998000", String(FUNDING_RECIPIENT_SPAN_CAP)),
        ],
      ],
      [
        CITES,
        () => [
          { sender_id: "11", event_index: 4, produced: String(EVENT_MS) },
          { sender_id: "12", event_index: null, produced: null },
        ],
      ],
    ]);
    const read = (await readAccountFunding(store, ACCOUNT))!;
    assert.equal(read.first_seen_block, 5000);
    // The fill still holds blocks up to 399, so the spans start above it.
    assert.deepEqual(read.coverage, {
      transfers_from: 400,
      transfers_through: 1_000_000,
      transfers_folded: false,
    });
    assert.equal(read.first_funders.length, FUNDING_FIRST_FUNDER_CAP);
    assert.deepEqual(
      read.first_funders.map((row) => row.first_block),
      [5000, 7000, 7001, 7002, 7003],
    );
    assert.deepEqual(read.first_funders[0], {
      address: ss58(hex("1a")),
      first_block: 5000,
      last_block: 5010,
      transfers: 2,
      amount_rao: "1000000000",
      event_index: 4,
      produced_ms: EVENT_MS,
    });
    assert.equal(read.first_funders[1]!.event_index, null);
    assert.equal(read.first_funders[2]!.produced_ms, null);
    assert.deepEqual(
      read.recipients.map((row) => row.address),
      [ss58(hex("3a")), ss58(hex("3b"))],
    );
    assert.equal(read.recipients_capped, true);

    // The recipient walk starts at the window's first span; the citation
    // read names the five funders at their first blocks, to this account.
    const walk = store.calls.find((c) => RECIPIENTS.test(c.text));
    assert.deepEqual(walk!.values, [
      "finney",
      "10",
      Math.floor((1_000_000 - FUNDING_WINDOW_BLOCKS) / 1000),
    ]);
    const cite = store.calls.find((c) => CITES.test(c.text));
    assert.deepEqual(cite!.values, [
      ["11", "12", "13", "14", "15"],
      ["5000", "7000", "7001", "7002", "7003"],
      // Each block is an arm of its own: a constant the planner can bound the
      // account index by.
      ...["5000", "7000", "7001", "7002", "7003"].flatMap((block) => [
        "finney",
        block,
        "10",
      ]),
      "finney",
    ]);
  });

  test("senders that share a block are ordered by their first event before the cap", async () => {
    const ids = ["11", "12", "13", "14", "15", "16", "17"];
    const store = chain([
      [WINDOW, () => [windowRow()]],
      [
        FIRST_SPANS,
        () => [
          firstSpan("10", hex("1a"), "4000"),
          ...ids.map((id, i) => firstSpan(id, hex(`2${i}`), "5000")),
          // A later block is past the cap whatever its events say.
          firstSpan("18", hex("1b"), "5001"),
        ],
      ],
      [
        CITES,
        () => [
          { sender_id: "10", event_index: 90, produced: null },
          { sender_id: "11", event_index: null, produced: null },
          ...ids.slice(1).map((id, i) => ({
            sender_id: id,
            event_index: 60 - i,
            produced: null,
          })),
        ],
      ],
    ]);
    const read = (await readAccountFunding(store, ACCOUNT))!;
    assert.deepEqual(
      read.first_funders.map((row) => [row.first_block, row.event_index]),
      [
        [4000, 90],
        [5000, 55],
        [5000, 56],
        [5000, 57],
        [5000, 58],
      ],
    );
    // All seven of the shared block were cited, and nothing after it.
    const cite = store.calls.find((c) => CITES.test(c.text));
    assert.deepEqual(cite!.values![0], ["10", ...ids]);
    // Two blocks, two arms, whatever the number of senders.
    assert.deepEqual(cite!.values!.slice(2), [
      ...["finney", "4000", "10"],
      ...["finney", "5000", "10"],
      "finney",
    ]);
  });

  test("an account nobody funded cites nothing; a head inside the first window starts at genesis", async () => {
    const store = chain([[WINDOW, () => [windowRow({ head: "1000" })]]]);
    const read = (await readAccountFunding(store, ACCOUNT))!;
    assert.deepEqual(read.first_funders, []);
    assert.deepEqual(read.recipients, []);
    assert.equal(read.recipients_capped, false);
    assert.equal(read.window_from_block, 0);
    assert.ok(store.calls.every((c) => !CITES.test(c.text)));
  });
});

describe("readFirstFunders", () => {
  test("no keys read nothing", async () => {
    const store = chain([]);
    assert.deepEqual(await readFirstFunders(store, [], 1_000_000), []);
    assert.equal(store.calls.length, 0);
  });

  const SPANS_OF = /jsonb_array_elements_text/;
  const TIES = /DISTINCT ON \(e\.coldkey\)/;
  const COUNTS = /FROM unnest\(\?::bigint\[\]\) AS d\(sender\)/;
  const span = (key: string, overrides: Row = {}) => ({
    key,
    account: null,
    sender: null,
    first_block: null,
    tied: null,
    ...overrides,
  });

  test("each key's first funder and that funder's hub count over the window", async () => {
    const store = chain([
      [
        SPANS_OF,
        () => [
          span(hex("1a"), {
            account: "11",
            sender: "21",
            first_block: "4000",
            tied: false,
          }),
          span(hex("1b")),
        ],
      ],
      [
        COUNTS,
        () => [
          {
            sender: "21",
            funder: hex("2a"),
            recipients: String(FUNDING_HUB_RECIPIENTS),
          },
        ],
      ],
    ]);
    assert.deepEqual(
      await readFirstFunders(store, [hex("1a"), hex("1b")], 1_000_000),
      [
        {
          address: ss58(hex("1a")),
          funder: ss58(hex("2a")),
          first_block: 4000,
          funder_recipients: FUNDING_HUB_RECIPIENTS,
        },
        {
          address: ss58(hex("1b")),
          funder: null,
          first_block: null,
          funder_recipients: null,
        },
      ],
    );
    // No tie, so the account index is never read.
    const [spans, counts] = store.calls;
    assert.equal(store.calls.length, 2);
    assert.deepEqual(spans!.values, [
      JSON.stringify([hex("1a"), hex("1b")]),
      "finney",
    ]);
    assert.deepEqual(counts!.values, [
      ["21"],
      "finney",
      Math.floor((1_000_000 - FUNDING_WINDOW_BLOCKS) / 1000),
    ]);
    // The first funder is the oldest inbound span's sender, as
    // first_funders[0]; the hub count skips a self-transfer, as the
    // recipients read does, and is bounded by its span cap.
    assert.match(spans!.text, /ORDER BY s\.span, s\.first_block LIMIT 2\)/);
    assert.doesNotMatch(spans!.text, /account_events/);
    assert.match(counts!.text, /y\.recipient <> y\.sender AND y\.span >= \?/);
    assert.match(
      counts!.text,
      new RegExp(`LIMIT ${FUNDING_RECIPIENT_SPAN_CAP}\\) x`),
    );
  });

  test("a tie is read in its own block, a bounded number of blocks at a time", async () => {
    const blocks = Array.from(
      { length: FUNDING_TIED_BLOCKS_PER_READ + 1 },
      (_, i) => String(4000 + i),
    );
    const key = (i: number) => (i + 1).toString(16).padStart(64, "0");
    const store = chain([
      [
        SPANS_OF,
        () => [
          ...blocks.map((first_block, i) =>
            span(key(i), {
              account: String(100 + i),
              sender: "21",
              first_block,
              tied: true,
            }),
          ),
          // A second account first funded in the first of those blocks.
          span(key(90), {
            account: "190",
            sender: "21",
            first_block: blocks[0],
            tied: true,
          }),
        ],
      ],
      // The first account's transfer names another sender; the rest are not
      // found, and keep their span's.
      [TIES, () => [{ account: "100", sender: "22" }]],
      [
        COUNTS,
        () => [
          { sender: "21", funder: hex("2a"), recipients: "1" },
          { sender: "22", funder: hex("2b"), recipients: "2" },
        ],
      ],
    ]);
    const keys = [...blocks.map((_, i) => key(i)), key(90)];
    const read = await readFirstFunders(store, keys, 1_000_000);
    assert.deepEqual(
      read.map((row) => [row.funder, row.funder_recipients]),
      [
        [ss58(hex("2b")), 2],
        ...keys.slice(1).map(() => [ss58(hex("2a")), 1]),
      ],
    );
    const ties = store.calls.filter((call) => TIES.test(call.text));
    assert.deepEqual(
      ties.map((call) => call.values!.length / 3),
      [FUNDING_TIED_BLOCKS_PER_READ, 1],
    );
    assert.deepEqual(ties[0]!.values!.slice(0, 6), [
      ...["finney", blocks[0], ["100", "190"]],
      ...["finney", blocks[1], ["101"]],
    ]);
    // Each block is a constant of its own arm, never a joined column.
    for (const { text } of ties) {
      assert.match(text, /e\.block_number = \?/);
      assert.doesNotMatch(text, /unnest/);
    }
  });

  test("the hub scan runs once per distinct funder, never once per key", async () => {
    const funded = (key: string, account: string) =>
      span(key, { account, sender: "21", first_block: "4000", tied: false });
    const store = chain([
      [
        SPANS_OF,
        () => [
          funded(hex("1a"), "11"),
          funded(hex("1b"), "12"),
          funded(hex("1c"), "13"),
        ],
      ],
    ]);
    await readFirstFunders(store, [hex("1a"), hex("1b"), hex("1c")], 1_000_000);
    const counts = store.calls.filter((call) => COUNTS.test(call.text));
    assert.deepEqual(
      counts.map((call) => call.values![0]),
      [["21"]],
    );
  });

  test("keys nobody funded count no recipients", async () => {
    const store = chain([[SPANS_OF, () => [span(hex("1a"))]]]);
    const read = await readFirstFunders(store, [hex("1a")], 1_000_000);
    assert.equal(read[0]!.funder, null);
    assert.equal(store.calls.length, 1);
  });

  test("a head inside the first window counts from genesis", async () => {
    const store = chain([
      [
        SPANS_OF,
        () => [
          span(hex("1a"), {
            account: "11",
            sender: "21",
            first_block: "400",
            tied: false,
          }),
        ],
      ],
    ]);
    await readFirstFunders(store, [hex("1a")], 1000);
    assert.equal(store.calls[1]!.values![2], 0);
  });
});

describe("loadAccountFunding", () => {
  test("no chain store is the decline", async () => {
    assert.equal(await loadAccountFunding({}, ACCOUNT), null);
  });

  test("a failed read is the decline, not a thrown request", async () => {
    const store = {
      query: async () => {
        throw new Error("pg down");
      },
    };
    assert.equal(
      await loadAccountFunding({ NATIVE_CHAIN_READ_STORE: { store } }, ACCOUNT),
      null,
    );
  });
});

const READ: AccountFundingRead = {
  first_seen_block: 5000,
  coverage: {
    transfers_from: 100,
    transfers_through: 1_000_000,
    transfers_folded: true,
  },
  first_funders: [
    {
      address: ss58(hex("1a")),
      first_block: 5000,
      last_block: 5010,
      transfers: 2,
      amount_rao: "1000000000",
      event_index: 4,
      produced_ms: EVENT_MS,
    },
    {
      address: ss58(hex("1b")),
      first_block: 6000,
      last_block: 6000,
      transfers: 1,
      amount_rao: null,
      event_index: null,
      produced_ms: null,
    },
  ],
  window_from_block: 784_000,
  recipients: [
    {
      address: ss58(hex("3a")),
      first_block: 900_000,
      last_block: 999_000,
      transfers: 1,
      amount_rao: "5",
    },
  ],
  recipients_capped: false,
};

describe("buildAccountFunding", () => {
  test("no read is the decline: null counts and flags, empty lists", () => {
    const data = buildAccountFunding(null, ACCOUNT);
    assert.equal(data.address, ACCOUNT);
    assert.equal(data.first_seen_block, null);
    assert.equal(data.coverage, null);
    assert.equal(data.coverage_limited, null);
    assert.deepEqual(data.first_funders, []);
    assert.equal(data.window_blocks, FUNDING_WINDOW_BLOCKS);
    assert.equal(data.window_from_block, null);
    assert.equal(data.recipient_count, null);
    assert.equal(data.recipients_capped, null);
    assert.equal(data.hub, null);
    assert.deepEqual(data.recipients, []);
    assert.deepEqual(data.cannot_see, [...ACCOUNT_FUNDING_CANNOT_SEE]);
    AccountFundingArtifactSchema.parse(data);
  });

  test("each first funder cites its first transfer, else its block", () => {
    const data = buildAccountFunding(READ, ACCOUNT);
    const [cited, blockOnly] = data.first_funders as Row[];
    assert.equal(cited!.source_url, "https://metagraph.sh/events/5000/4");
    assert.equal(cited!.observed_at, new Date(EVENT_MS).toISOString());
    assert.equal(blockOnly!.source_url, "https://metagraph.sh/blocks/6000");
    assert.equal(blockOnly!.observed_at, null);
    assert.equal(data.recipient_count, 1);
    assert.equal(data.hub, false);
    // First seen above the floor: the spans hold the account's whole life.
    assert.equal(data.coverage_limited, false);
    AccountFundingArtifactSchema.parse(data);
  });

  test("an account seen at or below the floor, or never seen, may predate it", () => {
    for (const first_seen_block of [100, 50, null]) {
      const data = buildAccountFunding({ ...READ, first_seen_block }, ACCOUNT);
      assert.equal(data.coverage_limited, true, String(first_seen_block));
    }
  });

  test("the hub bar is the method's, and the list is capped while the count is not", () => {
    const row = READ.recipients[0]!;
    const below = buildAccountFunding(
      {
        ...READ,
        recipients: Array.from(
          { length: FUNDING_HUB_RECIPIENTS - 1 },
          () => row,
        ),
      },
      ACCOUNT,
    );
    assert.equal(below.hub, false);
    const many = buildAccountFunding(
      {
        ...READ,
        recipients: Array.from(
          { length: FUNDING_RECIPIENT_LIST_CAP + 1 },
          () => row,
        ),
      },
      ACCOUNT,
    );
    assert.equal(many.hub, true);
    assert.equal(many.recipient_count, FUNDING_RECIPIENT_LIST_CAP + 1);
    assert.equal((many.recipients as Row[]).length, FUNDING_RECIPIENT_LIST_CAP);
  });

  test("the blind spots use measured words only", () => {
    for (const line of ACCOUNT_FUNDING_CANNOT_SEE)
      assert.doesNotMatch(line, /scam|dump|rug|fraud|suspicious/i);
  });
});

describe("the REST handler, router and MCP mirror", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const bound = () =>
    chain([
      [WINDOW, () => [windowRow()]],
      [FIRST_SPANS, () => [firstSpan("11", hex("1a"), "5000")]],
      [RECIPIENTS, () => [recipient(hex("3a"), "999000")]],
    ]);

  test("no chain store is the schema-stable decline", async () => {
    const res = await handleAccountFunding(
      new Request(
        `https://api.metagraph.sh/api/v1/accounts/${ACCOUNT}/funding`,
      ),
      {} as unknown as Env,
      ACCOUNT,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    assert.equal((body.data as Row).recipient_count, null);
    assert.equal(
      (body.meta as Row).artifact_path,
      `/metagraph/accounts/${ACCOUNT}/funding.json`,
    );
  });

  test("the router dispatches the path to the chain store", async () => {
    const res = await handleRequest(
      new Request(
        `https://api.metagraph.sh/api/v1/accounts/${ACCOUNT}/funding`,
      ),
      { NATIVE_CHAIN_READ_STORE: { store: bound() } } as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.recipient_count, 1);
    assert.equal((data.first_funders as Row[]).length, 1);
  });

  test("a bad checksum is a 400, not an unfunded account", async () => {
    const bad = `${ACCOUNT.slice(0, -1)}${ACCOUNT.endsWith("a") ? "b" : "a"}`;
    const res = await handleRequest(
      new Request(`https://api.metagraph.sh/api/v1/accounts/${bad}/funding`),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });

  test("a spent data budget is a 429 before any read, and a malformed address costs none", async () => {
    let limited = 0;
    const store = bound();
    const env = {
      NATIVE_CHAIN_READ_STORE: { store },
      DATA_RATE_LIMITER: {
        limit() {
          limited += 1;
          return Promise.resolve({ success: false });
        },
      },
    } as unknown as Env;
    const get = (path: string) =>
      handleRequest(new Request(`https://api.metagraph.sh${path}`), env, ctx);
    assert.equal(
      (await get(`/api/v1/accounts/${ACCOUNT}/funding`)).status,
      429,
    );
    assert.equal(limited, 1);
    assert.equal(store.calls.length, 0);
    const bad = `${ACCOUNT.slice(0, -1)}${ACCOUNT.endsWith("a") ? "b" : "a"}`;
    assert.equal((await get(`/api/v1/accounts/${bad}/funding`)).status, 400);
    assert.equal(limited, 1);
  });

  test("testnet has no variant (the transfer read is finney's)", async () => {
    const res = await handleRequest(
      new Request(
        `https://api.metagraph.sh/api/v1/testnet/accounts/${ACCOUNT}/funding`,
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 404);
  });

  test("rejects a query parameter: the route takes none", async () => {
    const res = await handleRequest(
      new Request(
        `https://api.metagraph.sh/api/v1/accounts/${ACCOUNT}/funding?limit=5`,
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });

  test("GraphQL mirrors every funding field, including a declined read", async () => {
    for (const env of [{ NATIVE_CHAIN_READ_STORE: { store: bound() } }, {}]) {
      const rest = await handleAccountFunding(
        new Request(
          `https://api.metagraph.sh/api/v1/accounts/${ACCOUNT}/funding`,
        ),
        env as Env,
        ACCOUNT,
      );
      const answer = await handleGraphQLRequest(
        new Request("https://api.metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: `{ account_funding(ss58: "${ACCOUNT}") {
              schema_version address first_seen_block coverage_limited
              coverage { transfers_from transfers_through transfers_folded }
              first_funders { address first_block event_index source_url observed_at
                last_block transfers amount_rao }
              window_blocks window_from_block recipient_count recipients_capped hub
              recipients { address first_block last_block transfers amount_rao }
              cannot_see
            } }`,
          }),
        }),
        env as Env,
      );
      const reply = (await answer.json()) as Row;
      assert.equal(reply.errors, undefined);
      assert.deepEqual(
        (reply.data as Row).account_funding,
        ((await rest.json()) as Row).data,
      );
    }
  });

  test("get_account_funding answers the same reading", async () => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_account_funding", arguments: { ss58: ACCOUNT } },
        }),
      }),
      {
        ...createLocalArtifactEnv(),
        NATIVE_CHAIN_READ_STORE: { store: bound() },
      } as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    const body = (await res.json()) as Row;
    const data = (body.result as Row).structuredContent as Row;
    assert.equal(data.recipient_count, 1);
    assert.equal(data.hub, false);
  });
});
