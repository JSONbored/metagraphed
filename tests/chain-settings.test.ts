// A subnet's stored settings and the network's limits: the builder's unset
// and malformed values, the store seam, the state reader against a real
// PostgreSQL engine (PGlite), and the REST, GraphQL and MCP answers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, test } from "vitest";
import {
  NetworkLimitsSchema,
  SubnetSettingsSchema,
} from "../schemas-src/routes/chain-settings.ts";
import {
  buildSettings,
  loadNetworkLimits,
  loadSubnetSettings,
  NETWORK_LIMITS,
  SETTINGS_DEFAULTS_SPEC_VERSION,
  SUBNET_SETTINGS,
  type NetworkLimits,
  type SubnetSettings,
} from "../src/chain-settings.ts";
import {
  selectedChainSettingsStore,
  type ChainSettingsStore,
} from "../src/chain-settings-store.ts";
import { createStateChainSettingsStore } from "../src/db/state-chain-settings.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { buildSubnetHyperparams } from "../src/subnet-hyperparams.ts";
import { handleSubnetHyperparams } from "../workers/request-handlers/entities.ts";

const BLOCK = 9_800_000;
const HELD = {
  recycle_or_burn: "Recycle",
  immune_owner_uids_limit: "3",
  network_pow_registration_allowed: true,
  liquid_alpha_consensus_mode: "Previous",
  collateral_lock_share: "32768",
  collateral_drain_ratio: { bits: "9223372036854775808" },
};
const subnetOf = (values: Record<string, unknown>) =>
  SubnetSettingsSchema.parse(
    buildSettings<SubnetSettings>(SUBNET_SETTINGS, {
      block_number: BLOCK,
      values,
    }),
  );

function store(overrides: Partial<ChainSettingsStore> = {}) {
  return {
    subnet: async () => ({ block_number: BLOCK, values: HELD }),
    network: async () => ({
      block_number: BLOCK,
      values: { tx_rate_limit: "1", network_min_lock_cost: "1000000000" },
    }),
    ...overrides,
  };
}

describe("buildSettings", () => {
  test("a held value is decoded; an unset one is the runtime's default, by name", () => {
    const settings = subnetOf(HELD);
    assert.equal(settings.recycle_or_burn, "recycle");
    assert.equal(settings.owner_immune_uid_limit, 3);
    assert.equal(settings.pow_registration_allowed, true);
    assert.equal(settings.liquid_alpha_consensus_mode, "previous");
    assert.equal(settings.collateral_lock_share_ratio, 32768 / 65535);
    assert.equal(settings.collateral_drain_ratio, 0.5);
    assert.equal(settings.observed_block, BLOCK);
    assert.equal(
      settings.defaults_spec_version,
      SETTINGS_DEFAULTS_SPEC_VERSION,
    );
    assert.equal(settings.min_allowed_uids, 64);
    assert.deepEqual(settings.runtime_defaults, [
      "min_allowed_uids",
      "min_non_immune_uids",
      "max_timelocked_commits_per_hotkey",
      "price_ema_halving_blocks",
    ]);
  });

  test("a held value that does not decode is null, not the default", () => {
    const settings = subnetOf({
      recycle_or_burn: "Melt",
      immune_owner_uids_limit: 3,
      min_allowed_uids: "18446744073709551615",
      min_non_immune_uids: "-1",
      network_pow_registration_allowed: "true",
      collateral_lock_share: "65536",
      collateral_drain_ratio: { bits: 1 },
    });
    for (const field of [
      "recycle_or_burn",
      "owner_immune_uid_limit",
      "min_allowed_uids",
      "min_non_immune_uids",
      "pow_registration_allowed",
      "collateral_lock_share_ratio",
      "collateral_drain_ratio",
    ] as const) {
      assert.equal(settings[field], null, field);
      assert.ok(!settings.runtime_defaults.includes(field), field);
    }
    for (const value of [null, { bits: "x" }])
      assert.equal(
        subnetOf({ collateral_drain_ratio: value }).collateral_drain_ratio,
        null,
      );
    assert.equal(
      subnetOf({ collateral_lock_share: "x" }).collateral_lock_share_ratio,
      null,
    );
  });

  test("the network's amounts are TAO and its takes shares", () => {
    const limits = NetworkLimitsSchema.parse(
      buildSettings<NetworkLimits>(NETWORK_LIMITS, {
        block_number: BLOCK,
        values: { network_min_lock_cost: "1000000000", max_delegate_take: "0" },
      }),
    );
    assert.equal(limits.min_subnet_lock_tao, 1);
    assert.equal(limits.max_delegate_take_ratio, 0);
    assert.equal(limits.max_childkey_take_ratio, 11796 / 65535);
    assert.equal(limits.root_unstake_wait_blocks, 0);
    assert.equal(
      buildSettings<NetworkLimits>(NETWORK_LIMITS, {
        block_number: BLOCK,
        values: { network_min_lock_cost: null },
      }).min_subnet_lock_tao,
      null,
    );
  });
});

describe("the store seam", () => {
  test("an absent key is no store; a wrong shape is a configuration error", () => {
    for (const env of [null, "env", {}])
      assert.equal(selectedChainSettingsStore(env), null);
    for (const wrong of [
      null,
      "store",
      {},
      { subnet: async () => null },
      { network: async () => null },
    ])
      assert.throws(
        () => selectedChainSettingsStore({ CHAIN_SETTINGS_STORE: wrong }),
        /Invalid native chain settings store/,
      );
  });

  test("no store, no reading, a failed read and another network are all null", async () => {
    const failing = async () => {
      throw new Error("pg down");
    };
    assert.equal(await loadSubnetSettings({}, 1), null);
    assert.equal(await loadNetworkLimits({}), null);
    for (const read of [async () => null, failing]) {
      const env = {
        CHAIN_SETTINGS_STORE: store({ subnet: read, network: read }),
      };
      assert.equal(await loadSubnetSettings(env, 1), null);
      assert.equal(await loadNetworkLimits(env), null);
    }
    const env = { CHAIN_SETTINGS_STORE: store() };
    assert.equal(await loadNetworkLimits(env, "testnet"), null);
    assert.equal(
      (await loadNetworkLimits(env, "mainnet"))!.tx_rate_limit_blocks,
      1,
    );
  });
});

describe("the state reader", () => {
  const pg = new PGlite();
  const settings = createStateChainSettingsStore({
    query: async <T>(text: string, values: unknown[] = []) =>
      (await pg.query(toPositionalPlaceholders(text), values as never[]))
        .rows as T[],
  });
  beforeAll(async () => {
    for (const file of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0089_state_param_scopes.sql",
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

  test("one subnet's record, and none for a subnet without one", async () => {
    assert.equal(await settings.subnet(1), null);
    await pg.query(
      `INSERT INTO subnet_values_current (netuid, block_number, block_time, epoch_block, "values") VALUES (1, $1, now(), $1, $2)`,
      [BLOCK, JSON.stringify(HELD)],
    );
    assert.deepEqual(await settings.subnet(1), {
      block_number: BLOCK,
      values: HELD,
    });
    for (const netuid of [-1, 1.5, 65536])
      await assert.rejects(
        settings.subnet(netuid),
        /Invalid native chain settings identity/,
      );
  });

  test("the network's current values, dated by the pass that read them", async () => {
    const names = ["tx_rate_limit", "subnet_limit"];
    assert.equal(await settings.network(names), null);
    await pg.query(
      "INSERT INTO observations (family, block_number, observed_at) VALUES ('chain_params', $1, now())",
      [BLOCK],
    );
    // A whole pass that holds none of them is a reading, not an absence.
    assert.deepEqual(await settings.network(names), {
      block_number: BLOCK,
      values: {},
    });
    await pg.exec(`
      INSERT INTO hyperparams (id, name, kind, scope) VALUES
        (1, 'tx_rate_limit', 'u64', 'storage'),
        (2, 'other_item', 'u64', 'storage');
      INSERT INTO chain_params (param, valid_from, valid_to, value) VALUES
        (1, 10, 20, 1000), (1, 20, NULL, 1), (2, 10, NULL, 7);
    `);
    assert.deepEqual(await settings.network(names), {
      block_number: BLOCK,
      values: { tx_rate_limit: "1" },
    });
  });
});

test("REST, GraphQL and MCP give one subnet the same settings", async () => {
  const env = {
    CHAIN_SETTINGS_STORE: store(),
    METAGRAPH_SUBNET_HYPERPARAMS_SOURCE: "data-api",
    DATA_API: {
      fetch: async () => Response.json(buildSubnetHyperparams(null, 19)),
    },
  } as unknown as Env;
  const response = await handleSubnetHyperparams(
    new Request("https://api.metagraph.sh/api/v1/subnets/19/hyperparameters"),
    env,
    19,
  );
  const rest = (
    (await response.json()) as { data: { settings: SubnetSettings } }
  ).data.settings;
  assert.deepEqual(rest, subnetOf(HELD));
  const mcp = (await MCP_TOOLS.find(
    (tool) => tool.name === "get_subnet_hyperparams",
  )!.handler({ netuid: 19 }, { env } as never)) as { settings: SubnetSettings };
  assert.deepEqual(mcp.settings, rest);
  const result = await handleGraphQLRequest(
    new Request("https://api.metagraph.sh/api/v1/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query:
          "{ subnet_hyperparameters(netuid:19) { settings { recycle_or_burn owner_immune_uid_limit runtime_defaults } } }",
      }),
    }),
    env,
  );
  const gql = (await result.json()) as {
    errors?: unknown;
    data: { subnet_hyperparameters: { settings: Partial<SubnetSettings> } };
  };
  assert.equal(gql.errors, undefined);
  assert.deepEqual(gql.data.subnet_hyperparameters.settings, {
    recycle_or_burn: "recycle",
    owner_immune_uid_limit: 3,
    runtime_defaults: rest.runtime_defaults,
  });
});
