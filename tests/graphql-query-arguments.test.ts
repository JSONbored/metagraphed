// The Query root's arguments are DERIVED from the routes now (#10214), so the
// gate that says so has to be able to fail.
//
// Every test drives `checkQueryArguments` with a mutated SDL and asserts the
// difference is reported. The gate's own run against the real tree only ever
// proves it passes.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  DECLARED_MISSING_NETWORK,
  checkQueryArguments,
  expiredMissingNetworkReasons,
} from "../scripts/validate-graphql-query-arguments.ts";
import { extractSdl } from "../scripts/validate-graphql-component-parity.ts";
import type { OpenApiParameters } from "../schemas-src/graphql/query-arguments.ts";
import { scalarFor } from "../schemas-src/graphql/query-arguments.ts";

const sdl = extractSdl(readFileSync("generated/graphql/schema.ts", "utf8"))!;
const openapi = JSON.parse(
  readFileSync("public/metagraph/openapi.json", "utf8"),
) as OpenApiParameters;

/** Rewrite inside ONE Query field's argument list. */
function inField(source: string, field: string, find: string, replace: string) {
  const start = source.indexOf(`  ${field}(`);
  assert.notEqual(start, -1, `no Query.${field} in the SDL`);
  const end = source.indexOf("):", start);
  const block = source.slice(start, end);
  assert.equal(
    block.split(find).length - 1,
    1,
    `${find} is not unique in ${field}`,
  );
  return (
    source.slice(0, start) + block.replace(find, replace) + source.slice(end)
  );
}

describe("scalarFor", () => {
  test("network is the published enum, not a String", () => {
    assert.equal(scalarFor({ name: "network", in: "query" }), "Network");
  });

  test("a true/false STRING enum is a real Boolean", () => {
    assert.equal(
      scalarFor({
        name: "changes",
        in: "query",
        schema: { type: "string", enum: ["true", "false"] },
      }),
      "Boolean",
    );
  });

  test("an ordinary string enum stays a String", () => {
    // The rule has to be about the two words, not about `enum` being present:
    // widening every enum to Boolean would retype every sort/order/window.
    assert.equal(
      scalarFor({
        name: "order",
        in: "query",
        schema: { type: "string", enum: ["asc", "desc"] },
      }),
      "String",
    );
  });

  test("integer is Int and number is Float", () => {
    assert.equal(
      scalarFor({ name: "limit", in: "query", schema: { type: "integer" } }),
      "Int",
    );
    assert.equal(
      scalarFor({ name: "amount", in: "query", schema: { type: "number" } }),
      "Float",
    );
  });
});

describe("checkQueryArguments", () => {
  test("every route-backed field reproduces its route's parameters", () => {
    const report = checkQueryArguments(sdl, openapi);
    assert.deepEqual(report.violations, []);
    assert.deepEqual(report.stale, []);
    // 201, up from 189, and the twelve are the point (#10772): the six
    // `route: null` bindings now name the route they always had, and the
    // Subscription root and the two nested filtered lists are inside the check
    // for the first time. The companion assertion is `skipped`, below -- a
    // count of what reproduces exactly means nothing without the count of what
    // was never compared.
    // 206 after #10932 added subnet_cost_to_participate, and 205 after #10933
    // added subnet_treasury -- both take NO query arguments --
    // it lands in `exact` by reproducing an empty parameter set, which is the
    // case a route absent from NO_QUERY_PARAMETERS would fail. 204 after
    // #10931 added subnet_miner_fairness (203 after #10929's
    // subnet_owner_capture, 202 after #10928's
    // subnet_emission_split_history). Both derive `window` from the route's own
    // query schema rather than restating it, so they land in `exact` rather
    // than in `violations` -- which is the outcome this count exists to
    // confirm. Bumping it is a prompt to check that, not a formality.
    // #11550 adds one exact empty-argument mirror, declared in NO_QUERY_PARAMETERS.
    // #13162 adds another (subnet_mechanisms), the same way.
    // #13163 adds three more (subnet_alpha_dividends, account_locks,
    // validator_baskets), the same way.
    // #13164 adds three more (subnet_gamma, gamma_deposits,
    // subnet_services), the same way.
    // #13165 adds two more (subnet_swap, subnet_alpha_assets), the same way.
    // #13165 adds one more (subnet_limit_orders), the same way.
    // #13166 adds two more (pending_coldkey_swaps, account_coldkey_swap),
    // the same way.
    // #13166 adds two more (account_proxies, account_multisigs), the same
    // way.
    // MET-7365 adds two more (subnet_emission_split, chain_emission_splits),
    // the same way, and two more again (subnet_commitments,
    // subnet_hotkey_commitment).
    // gamma_spends and account_gamma add two more, the same way.
    // subnet_pool, chain_economics and subnet_weight_delegates add three
    // more, the same way.
    // swap_quote, stake_fee, account_baskets and validator_basket_live add
    // four more, the same way. ADR 0029 phase 5 adds two more
    // (account_relations, admin_actions), the same way.
    // #9391 adds one more (subnet_weight_similarity), the same way.
    // The alpha pools add three more (subnet_alpha_pools,
    // alpha_pool_holders, alpha_pool_history), the same way, the autostake
    // card one (account_autostake), and the EVM transaction explorer two
    // (evm_transactions, evm_transaction). chain_transfers_daily adds one
    // more, its `days` derived from the route's own query schema, and
    // subnet_weight_matrix one more, its `setter` argument derived the same way.
    // #14030 adds chain_subnet_changes with the same filters as REST.
    // Both subnet_timeline and subnet_owner_links take the netuid path argument.
    // account_balance_history takes ss58, window and before.
    // Pruning order, daily rank and issuance mirror their three routes.
    // account_funding takes the Finney address.
    // subnet_owner_cut takes the netuid path argument.
    // delegation_returns takes the netuid, hotkey and window its route does.
    // account_performance takes ss58 and window.
    // subnet_lending and account_lending take their one path argument.
    // watchlist_changes takes its REST route's query.
    // #14194 adds seventeen the same way, two arguments of the feed declared.
    // subnet_screener takes its route's filters, order and page.
    // subnet_emission_recipients takes netuid and window.
    // runtime_version takes the spec_version path argument.
    // account_balances takes the accounts list.
    // subnet_collateral takes the netuid path argument.
    // subnet_weight_commits takes the netuid path argument.
    assert.equal(report.exact, 282);
    assert.equal(report.skipped, 0);
  });

  test("it FAILS when an argument's type stops matching the route", () => {
    const broken = inField(sdl, "subnet_ohlc", "limit: Int", "limit: String");
    const report = checkQueryArguments(broken, openapi);
    assert.ok(
      report.violations.some((v) =>
        v.startsWith("Query.subnet_ohlc.limit: the SDL declares String"),
      ),
      `expected the retyped argument to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("it FAILS when the SDL drops an argument the route publishes", () => {
    const broken = inField(sdl, "subnet_ohlc", "limit: Int", "");
    const report = checkQueryArguments(broken, openapi);
    assert.ok(
      report.violations.some((v) =>
        v.startsWith("Query.subnet_ohlc.limit: the route publishes it"),
      ),
      `expected the dropped argument to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("it FAILS on an argument nothing the route publishes derives to", () => {
    const broken = inField(
      sdl,
      "subnet_ohlc",
      "limit: Int",
      "limit: Int\n      invented: String",
    );
    const report = checkQueryArguments(broken, openapi);
    assert.ok(
      report.violations.some((v) => v.startsWith("Query.subnet_ohlc.invented")),
      `expected the invented argument to be reported, got: ${report.violations.join("; ")}`,
    );
  });

  test("the missing-`network` list only shrinks", () => {
    // A field declared as missing `network` that in fact takes one is a fix
    // whose declaration was left behind -- the same idiom every other DECLARED
    // list in the repo uses.
    const report = checkQueryArguments(sdl, openapi, [
      ...DECLARED_MISSING_NETWORK,
      "subnet_ohlc",
    ]);
    assert.ok(
      report.stale.includes("subnet_ohlc"),
      `expected the stale entry to be reported, got: ${report.stale.join("; ")}`,
    );
  });

  test("an UNDECLARED missing `network` is a violation, not a shrug", () => {
    const report = checkQueryArguments(sdl, openapi, []);
    assert.equal(
      report.violations.filter((v) =>
        v.endsWith("network: the route publishes it, the SDL does not"),
      ).length,
      DECLARED_MISSING_NETWORK.length,
    );
  });
});

// ── the DECLARED_MISSING_NETWORK reason, re-read on every run (#10870) ───────
//
// Each entry cites a resolver fact ("destructures { ref } and nothing else"),
// and a reason nothing re-reads expires silently -- #10863 caught three
// expired `fields` justifications the same day. These drive the checker with
// synthetic resolvers and assert every arm: holds, outgrown, unverifiable.
describe("expiredMissingNetworkReasons", () => {
  test("a resolver that binds only `ref` keeps its entry", () => {
    assert.deepEqual(
      expiredMissingNetworkReasons(
        `const rootValue = { async extrinsic({ ref }: Args) { return ref; } };`,
        ["extrinsic"],
      ),
      [],
    );
  });

  test("FAILS when the resolver starts binding `network` -- the entry is outgrown", () => {
    assert.deepEqual(
      expiredMissingNetworkReasons(
        `const rootValue = { async extrinsic({ ref, network }: Args) { return ref; } };`,
        ["extrinsic"],
      ),
      ["extrinsic"],
    );
  });

  test("FAILS when the resolver stops destructuring -- the cited fact is unreadable", () => {
    assert.deepEqual(
      expiredMissingNetworkReasons(
        `const rootValue = { async extrinsic(args: Args) { return args; } };`,
        ["extrinsic"],
      ),
      ["extrinsic"],
    );
  });

  test("a renamed binding of `network` is still `network`", () => {
    assert.deepEqual(
      expiredMissingNetworkReasons(
        `const rootValue = { async extrinsic({ ref, network: net }: Args) { return net; } };`,
        ["extrinsic"],
      ),
      ["extrinsic"],
    );
  });

  test("the committed resolver still satisfies the committed list", () => {
    assert.deepEqual(
      expiredMissingNetworkReasons(readFileSync("src/graphql.ts", "utf8")),
      [],
    );
  });
});
