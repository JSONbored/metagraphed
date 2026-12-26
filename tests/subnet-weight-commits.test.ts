// The weight commits the chain holds for a subnet: the builder and its
// decline, the store seam, the state reader against a real PostgreSQL engine
// (PGlite), and the REST, GraphQL and MCP answers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, test } from "vitest";
import { SubnetWeightCommitsArtifactSchema } from "../schemas-src/routes/subnet-weight-commits.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import {
  buildSubnetWeightCommits,
  loadSubnetWeightCommits,
} from "../src/subnet-weight-commits.ts";
import {
  selectedSubnetWeightCommitsStore,
  type WeightCommitsRead,
} from "../src/subnet-weight-commits-store.ts";
import { createStateSubnetWeightCommitsStore } from "../src/db/state-subnet-weight-commits.ts";
import { GRAPHQL_METERED_FIELDS } from "../src/graphql-field-cost.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { handleRequest } from "../workers/api.ts";

const BLOCK = 9_800_000;
const hex = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const ss58 = (n: number) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex(n), "hex"))) as string;
const HASH = `0x${hex(0xab)}`;
const TIMELOCKED = {
  mechanism: 1,
  hotkey: ss58(2),
  commit_hash: null,
  commit_block: BLOCK - 10,
  commit_epoch: 41,
  reveal_round: 9000,
};
const HASHED = {
  mechanism: 0,
  hotkey: ss58(1),
  commit_hash: HASH,
  commit_block: BLOCK - 20,
  commit_epoch: 40,
  reveal_round: null,
};
const OLDEST = {
  mechanism: 0,
  hotkey: ss58(3),
  commit_hash: null,
  commit_block: null,
  commit_epoch: 12,
  reveal_round: 77,
};
const READ: WeightCommitsRead = {
  block_number: BLOCK,
  commit_count: 3,
  commits: [TIMELOCKED, HASHED, OLDEST],
};
const DECLINE = {
  schema_version: 1,
  netuid: 7,
  observed_block: null,
  commit_count: null,
  commits: [],
};

describe("buildSubnetWeightCommits", () => {
  test("each commit says which kind it is", () => {
    const data = buildSubnetWeightCommits(READ, 7);
    SubnetWeightCommitsArtifactSchema.parse(data);
    assert.deepEqual(data, {
      schema_version: 1,
      netuid: 7,
      observed_block: BLOCK,
      commit_count: 3,
      commits: [
        { ...TIMELOCKED, kind: "timelocked" },
        { ...HASHED, kind: "hash" },
        { ...OLDEST, kind: "timelocked" },
      ],
    });
  });

  test("no store, no pass and a failed read are the same decline", async () => {
    assert.deepEqual(await loadSubnetWeightCommits({}, 7), DECLINE);
    for (const read of [
      async () => null,
      async () => {
        throw new Error("pg down");
      },
    ])
      assert.deepEqual(
        await loadSubnetWeightCommits(
          { SUBNET_WEIGHT_COMMITS_STORE: { read } },
          7,
        ),
        DECLINE,
      );
  });

  test("an absent key is no store; a wrong shape is a configuration error", () => {
    for (const env of [null, "env", {}])
      assert.equal(selectedSubnetWeightCommitsStore(env), null);
    for (const wrong of [null, "store", {}])
      assert.throws(
        () =>
          selectedSubnetWeightCommitsStore({
            SUBNET_WEIGHT_COMMITS_STORE: wrong,
          }),
        /Invalid native subnet weight commits store/,
      );
  });
});

describe("the state reader", () => {
  const pg = new PGlite();
  const store = createStateSubnetWeightCommitsStore({
    query: async <T>(text: string, values: unknown[] = []) =>
      (await pg.query(toPositionalPlaceholders(text), values as never[]))
        .rows as T[],
  });
  const hashed = (index: number, key: string, commits: unknown, to = "NULL") =>
    pg.query(
      `INSERT INTO weight_commits (netuid_index, hotkey, valid_from, valid_to, commits) VALUES ($1, decode($2, 'hex'), 1, ${to}, $3)`,
      [index, key, JSON.stringify(commits)],
    );
  const timelocked = (
    index: number,
    epoch: number,
    item: string,
    commits: unknown,
    to = "NULL",
  ) =>
    pg.query(
      `INSERT INTO epoch_weight_commits (netuid_index, epoch, item, valid_from, valid_to, commits) VALUES ($1, $2, $3, 1, ${to}, $4)`,
      [index, epoch, item, JSON.stringify(commits)],
    );
  beforeAll(async () => {
    for (const file of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
    ])
      await pg.exec(
        readFileSync(
          new URL(`../migrations/postgres/${file}`, import.meta.url),
          "utf8",
        ),
      );
    await pg.exec("SET search_path TO state");
  });
  afterAll(() => pg.close());

  test("null before a pass; none held is a measured zero", async () => {
    assert.equal(await store.read(7), null);
    await pg.query(
      "INSERT INTO observations (family, block_number, observed_at) VALUES ('weight_commits', $1, now())",
      [BLOCK],
    );
    assert.deepEqual(await store.read(7), {
      block_number: BLOCK,
      commit_count: 0,
      commits: [],
    });
  });

  test("every form on every mechanism, newest first", async () => {
    await hashed(7, hex(1), [[HASH, "40", String(BLOCK - 20), "0"]]);
    await timelocked(4096 + 7, 41, "timelocked", [
      [`0x${hex(2)}`, String(BLOCK - 10), "0xdead", "9000"],
    ]);
    await timelocked(7, 12, "crv3", [[`0x${hex(3)}`, "0xdead", "77"]]);
    // Cleared since, an emptied list, and another subnet's.
    await hashed(7, hex(4), [[HASH, "1", "1", "0"]], "2");
    await timelocked(7, 11, "crv3_v2", [], "NULL");
    await timelocked(7, 10, "crv3_v2", [[`0x${hex(4)}`, "1", "0x", "2"]], "2");
    await timelocked(8, 41, "crv3_v2", [
      [`0x${hex(2)}`, String(BLOCK - 5), "0xdead", "9001"],
    ]);
    const read = await store.read(7);
    assert.deepEqual(read, READ);
    assert.ok(!JSON.stringify(read).includes("dead"));
    assert.equal((await store.read(8))!.commits[0]!.reveal_round, 9001);
  });

  test("a round nobody will reach hides itself, not the other commits", async () => {
    await timelocked(14, 41, "timelocked", [
      [`0x${hex(2)}`, "20", "0x", "18446744073709551615"],
      [`0x${hex(3)}`, "10", "0x", "9000"],
    ]);
    const read = await store.read(14);
    assert.equal(read!.commit_count, 2);
    assert.deepEqual(
      read!.commits.map((commit) => [commit.hotkey, commit.reveal_round]),
      [
        [ss58(2), null],
        [ss58(3), 9000],
      ],
    );
    assert.equal(
      buildSubnetWeightCommits(read, 14).commits[0]!.kind,
      "timelocked",
    );
  });

  test("a list of one, stored as its only tuple, reads as one commit", async () => {
    await hashed(15, hex(1), [HASH, "40", String(BLOCK - 20), "0"]);
    await timelocked(4096 + 15, 41, "timelocked", [
      `0x${hex(2)}`,
      String(BLOCK - 10),
      "0xdead",
      "9000",
    ]);
    await timelocked(15, 12, "crv3", [`0x${hex(3)}`, "0xdead", "77"]);
    assert.deepEqual(await store.read(15), READ);
  });

  test("a commit that does not decode fails the read", async () => {
    await hashed(9, hex(1), [["0x01", "1", "1", "0"]]);
    await hashed(10, hex(1), [[null, "1", "1", "0"]]);
    await timelocked(11, 1, "timelocked", [["0x01", "1", "0x", "2"]]);
    for (const netuid of [9, 10, 11])
      await assert.rejects(
        store.read(netuid),
        /Invalid native subnet weight commit$/,
      );
    await timelocked(12, 1, "timelocked", [[`0x${hex(1)}`, "1", "0x"]]);
    await timelocked(13, 1, "timelocked", [[`0x${hex(1)}`, "-1", "0x", "2"]]);
    for (const netuid of [12, 13])
      await assert.rejects(
        store.read(netuid),
        /Invalid native subnet weight commit value/,
      );
    for (const netuid of [-1, 1.5, 4096])
      await assert.rejects(
        store.read(netuid),
        /Invalid native subnet weight commits identity/,
      );
  });
});

test("REST, GraphQL and MCP give one subnet the same commits", async () => {
  const env = {
    ...createLocalArtifactEnv(),
    SUBNET_WEIGHT_COMMITS_STORE: { read: async () => READ },
  } as unknown as Env;
  const get = async (e: Env) =>
    (
      (await (
        await handleRequest(
          new Request(
            "https://api.metagraph.sh/api/v1/subnets/7/weight-commits",
          ),
          e,
          {} as never,
        )
      ).json()) as { data: unknown }
    ).data;
  const rest = await get(env);
  assert.deepEqual(rest, buildSubnetWeightCommits(READ, 7));
  assert.deepEqual(
    await get(createLocalArtifactEnv() as unknown as Env),
    DECLINE,
  );
  const mcp = await MCP_TOOLS.find(
    (tool) => tool.name === "get_subnet_weight_commits",
  )!.handler({ netuid: 7 }, { env } as never);
  assert.deepEqual(mcp, rest);
  const result = await handleGraphQLRequest(
    new Request("https://api.metagraph.sh/api/v1/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query:
          "{ subnet_weight_commits(netuid:7) { commit_count commits { hotkey kind reveal_round } } }",
      }),
    }),
    env,
  );
  const gql = (await result.json()) as {
    errors?: unknown;
    data: { subnet_weight_commits: unknown };
  };
  assert.equal(gql.errors, undefined);
  assert.deepEqual(gql.data.subnet_weight_commits, {
    commit_count: 3,
    commits: [
      { hotkey: ss58(2), kind: "timelocked", reveal_round: 9000 },
      { hotkey: ss58(1), kind: "hash", reveal_round: null },
      { hotkey: ss58(3), kind: "timelocked", reveal_round: 77 },
    ],
  });
});

test("a caller over the data budget is refused before the store is read", async () => {
  const reads: number[] = [];
  const env = {
    ...createLocalArtifactEnv(),
    SUBNET_WEIGHT_COMMITS_STORE: {
      read: async (netuid: number) => {
        reads.push(netuid);
        return READ;
      },
    },
    DATA_RATE_LIMITER: { limit: async () => ({ success: false }) },
  } as unknown as Env;
  const response = await handleRequest(
    new Request("https://api.metagraph.sh/api/v1/subnets/7/weight-commits"),
    env,
    {} as never,
  );
  assert.equal(response.status, 429);
  await assert.rejects(
    async () =>
      MCP_TOOLS.find(
        (tool) => tool.name === "get_subnet_weight_commits",
      )!.handler({ netuid: 7 }, { env, clientIp: "203.0.113.1" } as never),
    /Too many data API requests/,
  );
  assert.ok(GRAPHQL_METERED_FIELDS.has("subnet_weight_commits"));
  assert.deepEqual(reads, []);
});
