import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { z } from "zod";
import { API_ROUTES, PUBLIC_ARTIFACTS } from "../src/contracts.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import {
  buildChainConcentration,
  buildSubnetConcentrationRanking,
  CONCENTRATION_RANKING_SORTS,
} from "../src/concentration.ts";
import { GRAPHQL_EXPOSURES } from "../schemas-src/graphql/query-exposures.ts";
import {
  CONCENTRATION_ORDER_DESCRIPTION,
  CONCENTRATION_WINDOW_DESCRIPTION,
} from "../schemas-src/concentration-descriptions.ts";
import { GetChainConcentrationSubnetsInputSchema } from "../schemas-src/mcp-tools/chain-scorecards.ts";
import { GetChainConcentrationHistoryInputSchema } from "../schemas-src/mcp-tools/get-chain-concentration-history.ts";
import { GetSubnetConcentrationHistoryInputSchema } from "../schemas-src/mcp-tools/get-subnet-concentration-history.ts";
import { ChainConcentrationArtifactSchema } from "../schemas-src/routes/chain-concentration.ts";
import { ChainConcentrationHistoryPointSchema } from "../schemas-src/routes/chain-concentration-history.ts";
import { SubnetConcentrationRowSchema } from "../schemas-src/routes/chain-concentration-subnets.ts";
import { SubnetConcentrationArtifactSchema } from "../schemas-src/routes/subnet-concentration.ts";
import { ChainIdleStakeArtifactSchema } from "../schemas-src/routes/chain-idle-stake.ts";
import { SubnetIdleStakeArtifactSchema } from "../schemas-src/routes/subnet-idle-stake.ts";
import {
  buildChainIdleStake,
  buildSubnetIdleStake,
} from "../src/subnet-idle-stake.ts";
import { ConcentrationMetricsSchema } from "../schemas-src/shared.ts";

function assertUnits(description: string | undefined) {
  assert.ok(description);
  assert.match(description, /metagraph voting weight/);
  assert.match(
    description,
    /same Root stake can contribute on several subnets/,
  );
  assert.match(description, /one tempo in TAO on Root/);
  assert.match(description, /subnet's own alpha/);
}

describe("concentration units and populations", () => {
  test("REST, MCP and GraphQL distinguish UID weight from alpha ownership", () => {
    for (const id of [
      "chain-concentration",
      "chain-concentration-history",
      "chain-concentration-subnets",
      "subnet-concentration",
      "subnet-concentration-history",
    ]) {
      const field = id.replaceAll("-", "_");
      const route = API_ROUTES.find((entry) => entry.id === id);
      assertUnits(route?.description);
      assertUnits(
        PUBLIC_ARTIFACTS.find((entry) => entry.id === id)?.description,
      );
      assertUnits(
        MCP_TOOLS.find((tool) => tool.name === `get_${field}`)?.description,
      );
      if (id !== "chain-concentration-subnets") {
        assertUnits(
          GRAPHQL_EXPOSURES.find((entry) => entry.field === field)?.description,
        );
      }
      if (id.endsWith("-history")) {
        assert.equal(
          route?.query_parameters.find((p) => p.name === "window")?.description,
          CONCENTRATION_WINDOW_DESCRIPTION,
        );
      }
    }
    for (const input of [
      GetChainConcentrationHistoryInputSchema,
      GetSubnetConcentrationHistoryInputSchema,
    ]) {
      assert.equal(
        input.shape.window.description,
        CONCENTRATION_WINDOW_DESCRIPTION,
      );
    }
  });

  test("the published order has no fixed default when the ranking sort changes", () => {
    const input = GetChainConcentrationSubnetsInputSchema;
    assertUnits(input.shape.lens.description);
    assert.match(
      input.shape.lens.description ?? "",
      /exclude identified burn UIDs/,
    );
    assert.equal(
      input.shape.order.description,
      CONCENTRATION_ORDER_DESCRIPTION,
    );
    assert.equal(
      z.toJSONSchema(input.shape.order, { io: "input" }).default,
      undefined,
    );
    for (const sort of CONCENTRATION_RANKING_SORTS) {
      const { order } = buildSubnetConcentrationRanking([], { sort, limit: 1 });
      assert.equal(
        order,
        ["gini", "top_1pct_share", "netuid"].includes(sort) ? "asc" : "desc",
      );
    }
  });

  test("field descriptions identify the unit, participant, threshold and estimator", () => {
    for (const card of [
      ChainConcentrationArtifactSchema,
      ChainConcentrationHistoryPointSchema,
      SubnetConcentrationArtifactSchema,
    ]) {
      assert.match(card.shape.stake.description ?? "", /voting weight/);
      assert.match(card.shape.entity_stake.description ?? "", /coldkey/);
      assert.match(
        card.shape.validator_stake.description ?? "",
        /validator permit/,
      );
      assert.match(card.shape.emission.description ?? "", /one tempo/);
      assert.match(card.shape.entity_emission.description ?? "", /one tempo/);
      assert.match(
        card.shape.entity_count.description ?? "",
        /no reported coldkey/,
      );
    }
    for (const schema of [
      ConcentrationMetricsSchema.unwrap(),
      SubnetConcentrationRowSchema,
    ]) {
      assert.match(schema.shape.holders.description ?? "", /positive entries/);
      assert.match(schema.shape.gini.description ?? "", /single entry/);
      assert.match(schema.shape.entropy.description ?? "", /bits/);
      assert.match(
        schema.shape.nakamoto_coefficient.description ?? "",
        /strictly exceeds 50%/,
      );
    }
    assert.match(
      ChainConcentrationHistoryPointSchema.shape.builder_version.description ??
        "",
      /Version 2 compares integer units/,
    );
    assert.match(
      ChainConcentrationArtifactSchema.shape.emission.description ?? "",
      /no common currency/,
    );
  });

  test("one coldkey can have multiple UID weights and incomparable emissions", () => {
    const card = buildChainConcentration([
      {
        netuid: 0,
        coldkey: "A",
        stake_tao: 4,
        emission_tao: 1,
        validator_permit: 1,
      },
      { netuid: 1, coldkey: "A", stake_tao: 6, emission_tao: 3 },
      { netuid: 2, coldkey: null, stake_tao: 5, emission_tao: 0 },
      { netuid: 2, coldkey: null, stake_tao: 0, emission_tao: 2 },
    ]);
    assert.equal(card.neuron_count, 4);
    assert.equal(card.entity_count, 3);
    assert.equal(card.stake?.holders, 3);
    assert.equal(card.stake?.total, 15);
    assert.equal(card.entity_stake?.holders, 2);
    assert.equal(card.entity_stake?.total, 15);
    assert.equal(card.validator_stake?.total, 4);
    assert.equal(card.emission?.total, 6);
    assert.equal(card.entity_emission?.holders, 2);
    assert.equal(card.entity_emission?.total, 6);
  });
});

describe("idle stake compatibility", () => {
  test("published labels describe voting weight without inferring delegator payments", () => {
    for (const id of ["subnet-idle-stake", "chain-idle-stake"]) {
      const field = id.replaceAll("-", "_");
      for (const description of [
        API_ROUTES.find((entry) => entry.id === id)?.description,
        PUBLIC_ARTIFACTS.find((entry) => entry.id === id)?.description,
        GRAPHQL_EXPOSURES.find((entry) => entry.field === field)?.description,
        MCP_TOOLS.find((entry) => entry.name === `get_${field}`)?.description,
      ]) {
        assert.ok(description);
        assert.match(description, /idle_stake_alpha/);
        assert.doesNotMatch(description, /idle_stake_tao/);
        assert.match(description, /metagraph voting weight/);
        assert.match(description, /zero dividends score/);
        assert.match(
          description,
          /cannot establish delegated principal or actual payouts/,
        );
        if (id === "chain-idle-stake") {
          assert.match(description, /total_idle_stake_alpha/);
          assert.match(
            description,
            /same Root stake can contribute on several subnets/,
          );
        }
      }
    }
  });

  test("legacy fields hold UID weights even when the same hotkey appears twice", () => {
    const rows = [
      { netuid: 1, hotkey: "A", stake_tao: 12, dividends: 0 },
      { netuid: 1, hotkey: "B", stake_tao: 7, dividends: null },
      { netuid: 2, hotkey: "A", stake_tao: 3, dividends: 0 },
    ];
    const subnet = SubnetIdleStakeArtifactSchema.parse(
      buildSubnetIdleStake(rows.slice(0, 2), 1),
    );
    const chain = ChainIdleStakeArtifactSchema.parse(buildChainIdleStake(rows));
    assert.equal(subnet.idle_neuron_count, 1);
    assert.equal(subnet.idle_stake_alpha, 12);
    assert.equal(chain.total_idle_stake_alpha, 15);
    assert.deepEqual(
      chain.subnets.map((row) => row.idle_stake_alpha),
      [12, 3],
    );
    assert.match(
      SubnetIdleStakeArtifactSchema.shape.idle_stake_alpha.description ?? "",
      /voting weight/,
    );
    assert.match(
      ChainIdleStakeArtifactSchema.shape.total_idle_stake_alpha.description ??
        "",
      /cannot measure unique capital/,
    );
  });
});
