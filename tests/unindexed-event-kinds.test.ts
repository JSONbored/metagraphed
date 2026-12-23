// A ?kind= the account and subnet event feeds cannot answer for is refused on
// every surface, never answered with an empty list
// (src/unindexed-event-kinds.ts).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "vitest";
import { INGESTED_EVENT_KINDS } from "../src/account-events.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import {
  INDEXED_FEED_KINDS,
  UNINDEXED_EVENT_KINDS,
  eventKindRefusal,
} from "../src/unindexed-event-kinds.ts";
import {
  handleAccountEvents,
  handleSubnetEvents,
} from "../workers/request-handlers/entities.ts";

const SS58 = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const ENV = {} as Env;

describe("a kind the feeds do not index", () => {
  test("each was accepted before, and none is offered as supported", () => {
    for (const kind of Object.keys(UNINDEXED_EVENT_KINDS)) {
      assert.ok(INGESTED_EVENT_KINDS.includes(kind), kind);
      assert.ok(!INDEXED_FEED_KINDS.includes(kind), kind);
    }
    assert.equal(
      INDEXED_FEED_KINDS.length + Object.keys(UNINDEXED_EVENT_KINDS).length,
      new Set(INGESTED_EVENT_KINDS).size,
    );
  });

  test("its refusal names its raw events, and its relations feed where the relations hold it", () => {
    const migrations = new URL("../migrations/postgres/", import.meta.url);
    const relations = new Map<string, string>();
    for (const name of readdirSync(migrations))
      for (const [, pallet, kind, family] of readFileSync(
        new URL(name, migrations),
        "utf8",
      ).matchAll(/\('(\w+)', '(\w+)', '([a-z_]+)', (?:'|NULL)/g))
        relations.set(`${pallet}.${kind}`, family!);
    for (const [kind, raw] of Object.entries(UNINDEXED_EVENT_KINDS)) {
      const refusal = eventKindRefusal(kind)!;
      assert.match(refusal, /not indexed in this feed/, kind);
      assert.ok(
        refusal.includes(
          `/api/v1/chain-events?pallet=${raw.pallet}&method=${kind}`,
        ),
        refusal,
      );
      assert.equal(raw.relation, relations.get(`${raw.pallet}.${kind}`), kind);
      assert.equal(
        refusal.includes("/relations?family="),
        raw.relation !== undefined,
        kind,
      );
    }
  });

  test("an unknown kind is refused with the supported ones, and a name every object has is unknown", () => {
    for (const kind of ["Nonexistent", "toString", 7]) {
      const refusal = eventKindRefusal(kind)!;
      assert.match(refusal, /not a supported event kind/);
      assert.match(refusal, /StakeAdded/);
      assert.doesNotMatch(refusal, /WeightsSet/);
    }
  });

  test("no kind, and an indexed one, are answered", () => {
    for (const kind of [null, undefined, "StakeAdded", "Transfer"])
      assert.equal(eventKindRefusal(kind), null);
  });
});

describe("the refusal is every surface's", () => {
  const refused = async (response: Response, kind: string) => {
    assert.equal(response.status, 400);
    const body = (await response.json()) as {
      error: { code: string; message: string };
      meta: { parameter: string };
    };
    assert.equal(body.error.code, "invalid_query");
    assert.equal(body.meta.parameter, "kind");
    assert.equal(body.error.message, eventKindRefusal(kind));
  };

  test("the account events route", async () => {
    const url = new URL(
      `https://api.metagraph.sh/api/v1/accounts/${SS58}/events?kind=TransactionFeePaid`,
    );
    await refused(
      await handleAccountEvents(new Request(url), ENV, SS58, url),
      "TransactionFeePaid",
    );
  });

  test("the subnet events route", async () => {
    const url = new URL(
      "https://api.metagraph.sh/api/v1/subnets/7/events?kind=NetworkAdded",
    );
    await refused(
      await handleSubnetEvents(new Request(url), ENV, 7, url),
      "NetworkAdded",
    );
  });

  test("the MCP tools", async () => {
    for (const [name, args] of [
      ["get_subnet_events", { netuid: 7, kind: "WeightsSet" }],
      ["get_account_events", { ss58: SS58, kind: "ProxyAdded" }],
    ] as const) {
      const tool = MCP_TOOLS.find((entry) => entry.name === name)!;
      await assert.rejects(
        async () => tool.handler(args as never, { env: ENV } as never),
        (error: Error) => {
          assert.equal(error.message, eventKindRefusal(args.kind));
          return true;
        },
      );
    }
  });

  test("the GraphQL fields", async () => {
    for (const [query, kind] of [
      [
        `{ subnet_events(netuid: 7, kind: "WeightsSet") { netuid } }`,
        "WeightsSet",
      ],
      [
        `{ account_events(ss58: "${SS58}", kind: "ProxyAdded") { ss58 } }`,
        "ProxyAdded",
      ],
    ] as const) {
      const response = await handleGraphQLRequest(
        new Request("https://api.metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query }),
        }),
        ENV,
        {} as never,
      );
      const { errors } = (await response.json()) as {
        errors: { message: string; extensions: { code: string } }[];
      };
      assert.equal(errors[0]!.message, eventKindRefusal(kind));
      assert.equal(errors[0]!.extensions.code, "BAD_USER_INPUT");
    }
  });
});
