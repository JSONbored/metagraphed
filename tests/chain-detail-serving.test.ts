// What a CALLER sees once the hot tier exists (#9208) -- REST, MCP, GraphQL.
//
// The measurement that opened the issue: against head 8,762,608, block
// 8,759,000 answered 29 extrinsics and block 8,762,600 answered 0. This file
// pins the two halves of the fix. A recent block the live-follow lane holds
// answers with rows; a recent block NOBODY holds answers 503 with a typed code,
// never 200-with-an-empty-list -- because an empty list and a block that
// genuinely had no extrinsics are the same bytes, and that is the bug.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "vitest";
import { CHAIN_CORE_DETAIL } from "../src/chain-core-read.ts";
import {
  parseChainDetailSync,
  type ChainDetailSyncRows,
} from "../src/chain-detail-sync-payload.ts";

import { handleRequest } from "../workers/api.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { DEFAULT_BLOCKS_SEAM } from "../src/blocks-cold-tier.ts";
import { resetDecodeWatermarkCache } from "../src/decode-watermark.ts";
import { jsonBody } from "./row-type.ts";

const SEAM = DEFAULT_BLOCKS_SEAM; // 8_759_336
const RECENT = SEAM + 3_264; // 8,762,600 -- the block from the issue
const XT_HASH = `0x${"cd".repeat(32)}`;

beforeEach(() => {
  resetDecodeWatermarkCache();
});

function extrinsicRow(index = 0) {
  return {
    block_number: RECENT,
    extrinsic_index: index,
    extrinsic_hash: XT_HASH,
    signer: "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM",
    call_module: "SubtensorModule",
    call_function: "set_weights",
    success: 1,
    fee_tao: "0.0001",
    tip_tao: "0",
    call_args: null,
    observed_at: 1_785_800_000_000,
  };
}

function accountEventRow(index = 0) {
  return {
    block_number: RECENT,
    event_index: index,
    extrinsic_index: 0,
    event_kind: "StakeAdded",
    hotkey: "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM",
    coldkey: null,
    netuid: 1,
    uid: 3,
    amount_tao: "1.5",
    alpha_amount: "2.25",
    observed_at: 1_785_800_000_000,
  };
}

function chainEventRow(index = 0) {
  return {
    block_number: RECENT,
    event_index: index,
    pallet: "System",
    method: "ExtrinsicSuccess",
    args: null,
    phase: "ApplyExtrinsic",
    extrinsic_index: 0,
    observed_at: 1_785_800_000_000,
  };
}

/**
 * An env whose chain core holds every detail family whole for `covered`
 * blocks.
 *
 * `covered: []` is the GAP: the core holds a window somewhere else (or
 * nothing at all) and this block is not in it.
 */
function envWith({
  covered,
  headerHead,
  window,
  rows,
}: {
  covered: number[];
  headerHead?: number;
  window?: { floor: number; head: number } | null;
  rows?: ChainDetailSyncRows;
}) {
  const coreWindow =
    window ??
    (covered.length
      ? { floor: Math.min(...covered), head: Math.max(...covered) }
      : null);
  // The events family's own record: whole from genesis through the newest
  // covered block, or through the seam when nothing above it is held -- so a
  // recent block outside it is a gap and an older one answers.
  const events = {
    floor: 0,
    head: covered.length ? Math.max(...covered) : SEAM,
  };
  const query = async (text: string, values: unknown[] = []) => {
    const sql = text.replace(/\s+/g, " ").trim();
    if (sql === CHAIN_CORE_DETAIL.head) return [{ head: headerHead }];
    if (sql === CHAIN_CORE_DETAIL.coverage)
      return coreWindow ? [{ ...coreWindow, observed: 1_785_800_000_000 }] : [];
    if (sql === CHAIN_CORE_DETAIL.eventsCoverage) return [events];
    if (sql === CHAIN_CORE_DETAIL.coveredHeight)
      return covered.includes(values[1] as number)
        ? [{ block_number: values[1] }]
        : [];
    if (sql === CHAIN_CORE_DETAIL.blockAccountEventCount)
      return [{ account_event_count: 1 }];
    if (sql.includes("chain.extrinsic_hashes"))
      return [{ block_number: RECENT, extrinsic_index: 0 }];
    if (sql.includes("chain.extrinsic_rows") || sql.includes("AS call_args"))
      return rows?.extrinsicRows ?? [extrinsicRow(), extrinsicRow(1)];
    if (sql.includes("chain.account_event_rows"))
      return rows?.accountEventRows ?? [accountEventRow()];
    if (sql.includes("chain.chain_event_rows"))
      return rows?.chainEventRows ?? [chainEventRow()];
    return [];
  };
  return { NATIVE_CHAIN_READ_STORE: { store: { query } } } as never;
}

function req(path: string) {
  return new Request(`https://api.metagraph.sh${path}`);
}

async function json(res: Response) {
  return jsonBody(res);
}

describe("REST drill-down above the decode seam", () => {
  test("a covered recent block serves real extrinsics, not an empty list", async () => {
    const res = await handleRequest(
      req(`/api/v1/blocks/${RECENT}/extrinsics`),
      envWith({ covered: [RECENT] }),
      {} as never,
    );
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.data.extrinsic_count, 2);
    assert.equal(body.data.block_number, RECENT);
    assert.equal(body.data.extrinsics[0].call_function, "set_weights");
  });

  test("a covered recent block serves its account events", async () => {
    const res = await handleRequest(
      req(`/api/v1/blocks/${RECENT}/events`),
      envWith({ covered: [RECENT] }),
      {} as never,
    );
    assert.equal(res.status, 200);
    assert.equal((await json(res)).data.event_count, 1);
  });

  test("future heights return the unknown block shape even when detail lags", async () => {
    for (const path of ["extrinsics", "events"] as const) {
      const env = envWith({ covered: [RECENT - 1], headerHead: RECENT });
      const future = await handleRequest(
        req(`/api/v1/blocks/${RECENT + 1}/${path}`),
        env,
        {} as never,
      );
      assert.equal(future.status, 200);
      const body = await json(future);
      assert.equal(body.data.block_number, null);
      assert.equal(body.meta.found, false);
      assert.deepEqual(body.data[path], []);
      const lagging = await handleRequest(
        req(`/api/v1/blocks/${RECENT}/${path}`),
        env,
        {} as never,
      );
      assert.equal(lagging.status, 503);
    }
  });

  test("raw events of a height above every header are a 404, not a gap", async () => {
    const env = envWith({ covered: [RECENT - 1], headerHead: RECENT });
    const read = (height: number, target = env) =>
      handleRequest(
        req(`/api/v1/blocks/${height}/chain-events`),
        target,
        {} as never,
      );
    const future = await read(RECENT + 1);
    assert.equal(future.status, 404);
    const body = await json(future);
    assert.equal(body.error.code, "block_not_found");
    assert.equal(body.meta.newest_block, RECENT);
    // Its header is indexed, so its missing events are a gap.
    assert.equal((await read(RECENT)).status, 503);
    // An unreadable head certifies nothing.
    const unread = envWith({ covered: [RECENT - 1] });
    assert.equal((await read(RECENT + 1, unread)).status, 503);

    const tool = MCP_TOOLS.find((t) => t.name === "get_block_chain_events")!;
    await assert.rejects(
      async () =>
        tool.handler({ block_number: RECENT + 1 }, { env } as never),
      (error: { code?: string; message?: string }) =>
        error.code === "not_found" &&
        String(error.message).includes(`newest indexed block is ${RECENT}`),
    );
  });

  test("a GAP declines with a typed 503 naming both boundaries", async () => {
    for (const path of ["extrinsics", "events"]) {
      const res = await handleRequest(
        req(`/api/v1/blocks/${RECENT}/${path}`),
        envWith({
          covered: [],
          window: { floor: RECENT + 500, head: RECENT + 900 },
        }),
        {} as never,
      );
      assert.equal(res.status, 503);
      assert.equal(
        res.headers.get("x-metagraph-error-code"),
        "block_detail_unavailable",
      );
      // Never cached: a gap closes within the hour and a cached decline would
      // outlive it.
      assert.equal(res.headers.get("cache-control"), "no-store");
      const body = await json(res);
      assert.equal(body.ok, false);
      assert.match(body.error.message, /not a block without/);
      assert.equal(body.meta.block_number, RECENT);
      assert.equal(body.meta.decoded_through, SEAM);
      assert.deepEqual(body.meta.hot_window, {
        from: RECENT + 500,
        to: RECENT + 900,
      });
    }
  });

  test("a gap with an EMPTY hot tier still declines, with a null window", async () => {
    const res = await handleRequest(
      req(`/api/v1/blocks/${RECENT}/extrinsics`),
      envWith({ covered: [] }),
      {} as never,
    );
    assert.equal(res.status, 503);
    assert.equal((await json(res)).meta.hot_window, null);
  });

  test("a block BELOW the seam the chain core does not cover declines too", async () => {
    // No other source holds it: the chain core is the only one, so a block it
    // cannot answer whole is a gap at any height, never an empty list.
    const res = await handleRequest(
      req(`/api/v1/blocks/${SEAM - 1000}/extrinsics`),
      envWith({ covered: [] }),
      {} as never,
    );
    assert.equal(res.status, 503);
    assert.equal(
      res.headers.get("x-metagraph-error-code"),
      "block_detail_unavailable",
    );
  });

  test("CSV of a covered block carries the hot rows", async () => {
    const res = await handleRequest(
      req(`/api/v1/blocks/${RECENT}/extrinsics?format=csv`),
      envWith({ covered: [RECENT] }),
      {} as never,
    );
    assert.equal(res.status, 200);
    assert.match(await res.text(), /set_weights/);
  });
});

describe("REST extrinsic detail", () => {
  test("the composite <block>-<index> form declines in the gap", async () => {
    const res = await handleRequest(
      req(`/api/v1/extrinsics/${RECENT}-0`),
      envWith({ covered: [], window: { floor: RECENT + 5, head: RECENT + 9 } }),
      {} as never,
    );
    assert.equal(res.status, 503);
    assert.equal(
      res.headers.get("x-metagraph-error-code"),
      "block_detail_unavailable",
    );
  });

  test("the composite form serves the hot row when covered", async () => {
    const res = await handleRequest(
      req(`/api/v1/extrinsics/${RECENT}-0`),
      envWith({ covered: [RECENT] }),
      {} as never,
    );
    assert.equal(res.status, 200);
    assert.equal((await json(res)).data.extrinsic.call_function, "set_weights");
  });

  test("a HASH ref never declines -- absence from a small window proves nothing", async () => {
    const res = await handleRequest(
      req(`/api/v1/extrinsics/${XT_HASH}`),
      envWith({ covered: [] }),
      {} as never,
    );
    assert.equal(res.status, 200);
    // The hot tier DOES hold this hash in the stub, so it answers with the row.
    assert.equal((await json(res)).data.extrinsic.extrinsic_hash, XT_HASH);
    // #11001: the chain core writes finalized blocks only, so a resolved
    // extrinsic is settled -- withChainDetailEdgeCache reads this header to
    // decide what may sit at the edge for an hour.
    assert.equal(res.headers.get("x-metagraph-cache-profile"), "static");
  });
});

describe("REST /blocks/{n}/chain-events", () => {
  test("a covered recent block is served from the hot tier, labelled as such", async () => {
    const res = await handleRequest(
      req(`/api/v1/blocks/${RECENT}/chain-events`),
      envWith({ covered: [RECENT] }),
      {} as never,
    );
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.data.count, 1);
    assert.equal(body.data.block_number, RECENT);
    assert.equal(body.meta.source, "chain-detail-hot-tier");
  });

  test("a gap declines instead of degrading to the empty payload", async () => {
    const res = await handleRequest(
      req(`/api/v1/blocks/${RECENT}/chain-events`),
      envWith({ covered: [] }),
      {} as never,
    );
    assert.equal(res.status, 503);
    assert.equal(
      res.headers.get("x-metagraph-error-code"),
      "block_detail_unavailable",
    );
  });

  test("an older block inside the events coverage answers from the chain core", async () => {
    const res = await handleRequest(
      req(`/api/v1/blocks/${SEAM - 5}/chain-events`),
      envWith({ covered: [] }),
      {} as never,
    );
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.data.block_number, SEAM - 5);
    assert.equal(body.data.count, 1);
    assert.equal(body.meta.source, "chain-detail-hot-tier");
  });
});

describe("the MCP tools decline the same gap", () => {
  const tool = (name: string) => {
    const found = MCP_TOOLS.find((t) => t.name === name);
    assert.ok(found, `no ${name} tool`);
    return found;
  };

  const gapEnv = () => ({ env: envWith({ covered: [] }) }) as never;
  const coveredEnv = () => ({ env: envWith({ covered: [RECENT] }) }) as never;

  for (const [name, args] of [
    ["list_block_extrinsics", { ref: String(RECENT) }],
    ["get_block_events", { ref: String(RECENT) }],
    ["get_extrinsic", { ref: `${RECENT}-0` }],
    ["get_block_chain_events", { block_number: RECENT }],
  ] as const) {
    test(`${name} throws a tool error rather than returning an empty`, async () => {
      // An agent handed `extrinsics: []` will reason from it, and unlike a
      // person it will not click again in an hour.
      await assert.rejects(
        tool(name).handler(args as never, gapEnv()),
        (err: Error & { code?: string }) => {
          assert.equal(err.code, "block_detail_unavailable");
          assert.match(err.message, /not a block without/);
          return true;
        },
      );
    });
  }

  test("and serve the hot rows when the block IS covered", async () => {
    const extrinsics = (await tool("list_block_extrinsics").handler(
      { ref: String(RECENT) } as never,
      coveredEnv(),
    )) as Record<string, unknown>;
    assert.equal(extrinsics.extrinsic_count, 2);

    const events = (await tool("get_block_events").handler(
      { ref: String(RECENT) } as never,
      coveredEnv(),
    )) as Record<string, unknown>;
    assert.equal(events.event_count, 1);

    const chainEvents = (await tool("get_block_chain_events").handler(
      { block_number: RECENT } as never,
      coveredEnv(),
    )) as Record<string, unknown>;
    assert.equal(chainEvents.event_count, 1);
    assert.equal(chainEvents.block_number, RECENT);

    const detail = (await tool("get_extrinsic").handler(
      { ref: `${RECENT}-0` } as never,
      coveredEnv(),
    )) as Record<string, Record<string, unknown>>;
    assert.equal(detail.extrinsic.call_module, "SubtensorModule");
  });

  test("get_block_chain_events still validates its argument before any tier", async () => {
    await assert.rejects(
      tool("get_block_chain_events").handler(
        { block_number: -1 } as never,
        gapEnv(),
      ),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, "invalid_params");
        return true;
      },
    );
  });
});

describe("GraphQL runs the same cascade", () => {
  // The third caller of `answerBlockDetail`, and the one #10394 changed: its
  // resolvers now pass the network through, and the network is what decides
  // whether the hot leg is consulted at all. REST and MCP pin the cascade
  // above; the GraphQL half of it was reached by no test, so the hot callbacks
  // its resolvers hand in could have been wired to the wrong loader and every
  // suite would still have passed on the cold answer underneath.
  async function gql(text: string, env: unknown) {
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: text }),
      }),
      env as never,
      {},
    );
    return jsonBody(res);
  }

  test("a covered recent block serves the hot rows", async () => {
    // The two rows publish differently: `events` is `[AccountEvent!]!` and
    // selects into subfields, `extrinsics` is still a bare `[JSON!]!` where the
    // row itself is the leaf. Each query below is written against what its
    // field actually publishes, so this reads as the asymmetry it is.
    const body = await gql(
      `{ block_extrinsics(ref: "${RECENT}") ` +
        `{ block_number extrinsic_count extrinsics { call_function } } }`,
      envWith({ covered: [RECENT] }),
    );
    assert.equal(body.errors, undefined);
    const detail = body.data.block_extrinsics;
    assert.equal(detail.block_number, RECENT);
    assert.equal(detail.extrinsic_count, 2);
    assert.equal(detail.extrinsics[0].call_function, "set_weights");

    const events = await gql(
      `{ block_events(ref: "${RECENT}") ` +
        `{ block_number event_count events { event_kind } } }`,
      envWith({ covered: [RECENT] }),
    );
    assert.equal(events.errors, undefined);
    assert.equal(events.data.block_events.event_count, 1);
    assert.equal(events.data.block_events.events[0].event_kind, "StakeAdded");
  });

  test("Finney 502 keeps Crowdloan.CallWeightExceeded through sync and detail reads", async () => {
    // Synthetic outcome using finalized block 9,695,242 metadata. Crowdloan
    // has pallet index 27 and CallWeightExceeded has error index 29 (type 636).
    const args = {
      dispatch_error: {
        name: "Module",
        values: [{ index: 27, error: [29, 0, 0, 0] }],
      },
    };
    const sync = parseChainDetailSync(
      {
        blocks: [
          {
            block_number: RECENT,
            block_hash: `0x${"ab".repeat(32)}`,
            spec_version: 502,
            observed_at: 1_785_800_000_000,
            extrinsics: [
              {
                ...extrinsicRow(),
                call_module: "Crowdloan",
                call_function: "finalize",
                success: false,
              },
            ],
            chain_events: [
              {
                ...chainEventRow(),
                method: "ExtrinsicFailed",
                args: JSON.stringify(args),
              },
            ],
            account_events: [],
          },
        ],
      },
      1_785_800_000_001,
    );
    assert.ok(sync.ok);
    assert.equal(sync.rows.extrinsicRows[0].success, 0);
    const env = envWith({ covered: [RECENT], rows: sync.rows });
    const ref = `${RECENT}-0`;
    const response = await handleRequest(
      req(`/api/v1/extrinsics/${ref}`),
      env,
      {} as never,
    );
    assert.equal(response.status, 200);
    const rest = (await json(response)).data;
    const graphql = await gql(
      `{ extrinsic(ref: "${ref}") { extrinsic { success } chain_events { args } } }`,
      env,
    );
    assert.equal(graphql.errors, undefined);
    const tool = MCP_TOOLS.find(({ name }) => name === "get_extrinsic");
    assert.ok(tool);
    const mcp = (await tool.handler(
      { ref } as never,
      { env } as never,
    )) as typeof rest;
    for (const detail of [rest, graphql.data.extrinsic, mcp]) {
      assert.equal(detail.extrinsic.success, false);
      assert.deepEqual(detail.chain_events[0].args, args);
    }

    const rawResponse = await handleRequest(
      req(`/api/v1/blocks/${RECENT}/chain-events`),
      env,
      {} as never,
    );
    assert.equal(rawResponse.status, 200);
    const rawRest = (await json(rawResponse)).data;
    const rawGraphql = await gql(
      `{ block_chain_events(block_number: ${RECENT}) { events { pallet method extrinsic_index args } } }`,
      env,
    );
    assert.equal(rawGraphql.errors, undefined);
    const rawTool = MCP_TOOLS.find(
      ({ name }) => name === "get_block_chain_events",
    );
    assert.ok(rawTool);
    const rawMcp = (await rawTool.handler(
      { block_number: RECENT } as never,
      { env } as never,
    )) as typeof rawRest;
    for (const raw of [rawRest, rawGraphql.data.block_chain_events, rawMcp]) {
      assert.equal(raw.events.length, 1);
      const { pallet, method, extrinsic_index, args: rawArgs } = raw.events[0];
      assert.deepEqual(
        { pallet, method, extrinsic_index, args: rawArgs },
        {
          pallet: "System",
          method: "ExtrinsicFailed",
          extrinsic_index: 0,
          args,
        },
      );
    }
  });

  test("a GAP is an error with a typed code, not an empty block", async () => {
    // Same argument as the REST 503 and the MCP throw: `extrinsics: []` and "a
    // block that genuinely had none" are the same bytes to a client.
    for (const field of ["block_extrinsics", "block_events"]) {
      const body = await gql(
        `{ ${field}(ref: "${RECENT}") { block_number } }`,
        envWith({
          covered: [],
          window: { floor: RECENT + 500, head: RECENT + 900 },
        }),
      );
      assert.ok(body.errors, `${field} answered instead of declining`);
      assert.equal(
        body.errors[0].extensions.code,
        "BLOCK_DETAIL_UNAVAILABLE",
        `${field} declined with the wrong code`,
      );
      assert.equal(body.errors[0].extensions.block_number, RECENT);
    }
  });
});
