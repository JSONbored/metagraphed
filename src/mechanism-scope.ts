// The mechanism (mechid) scope (#13162, runtime v490; epic #13142).
//
// A subnet runs up to 16 mechanisms (sub-subnets), mechids 0..15; ten of
// mainnet's 133 run two. The neuron routes (/metagraph, /neurons/{uid}) and
// their GraphQL and MCP twins serve each one: mechanism 0 from the subnet's
// metagraph, a mechanism above 0 from the same rows with its own Incentive
// (migration 0117) and rank, and a scoped response of either carries each
// UID's Weights and Bonds at the mechanism's storage index (netuid + mechid
// * 4096). The rest of a neuron row -- dividends among it -- is keyed by the
// subnet on chain, so it is the subnet's under every mechanism.
//
// Two bounds, both enforced on every surface:
//   - the published one, 0..15 (schemas-src/query-params.ts's mechidSchema,
//     the runtime's MAX_MECHANISM_COUNT_PER_SUBNET), which REST rejects
//     centrally in parseRouteQuery and GraphQL in its argument parse;
//   - the subnet's own, below its mechanism count from the mechanisms
//     registry (src/subnet-mechanisms.ts), checked by mechanismScopeError
//     below. A registry that cannot be read admits mechanism 0 alone, which
//     every subnet runs: serving an empty snapshot for a mechanism we cannot
//     confirm would fabricate "mechanism 1 has no neurons".
//
// A response served under an explicit `mechid` carries `mechid`, top-level
// and per neuron row. An UNSCOPED response is returned untouched,
// byte-identical to before the parameter existed.

import { MECHANISM_CEILING } from "./metagraph-neurons.ts";
import { loadSubnetMechanisms } from "./subnet-mechanisms.ts";

export { MECHANISM_CEILING };

type Row = Record<string, unknown>;

/** The sentence every surface rejects an out-of-range mechid with, given the
 * number of mechanisms the subnet runs. */
export function mechanismScopeMessage(count: number): string {
  return (
    `mechid must be an integer between 0 and ${Math.max(count, 1) - 1}: ` +
    `the subnet runs ${Math.max(count, 1)} mechanism(s) (#13162).`
  );
}

/** The weights card's sentence: it counts WeightsSet events without their
 * storage index, so it answers for mechanism 0 alone. */
export const WEIGHTS_MECHANISM_SCOPE_MESSAGE =
  "mechid must be 0: the weight-setting card does not split WeightsSet " +
  "events by mechanism (#13162).";

/**
 * True when a supplied mechanism argument cannot be served honestly for a
 * subnet running `count` mechanisms (1 when unknown: mechanism 0 alone).
 *
 * `null`/`undefined` is "unscoped", which is always servable. GraphQL and
 * MCP arrive here as real JSON, so a non-integer is rejected alongside the
 * out-of-range values rather than truncated into one.
 */
export function invalidMechanismScope(
  mechid: number | null | undefined,
  count = 1,
): boolean {
  return (
    mechid != null &&
    !(
      Number.isInteger(mechid) &&
      mechid >= 0 &&
      mechid < Math.min(Math.max(count, 1), MECHANISM_CEILING + 1)
    )
  );
}

/** How many mechanisms the registry says the subnet runs: 1 when it holds
 * nothing for the subnet or cannot be read. */
export async function subnetMechanismCount(
  env: unknown,
  netuid: number,
): Promise<number> {
  const rows = await loadSubnetMechanisms(env, netuid);
  let count = 1;
  for (const row of rows ?? []) {
    const mechid = Number(row?.mechid);
    if (Number.isInteger(mechid) && mechid >= 0 && mechid <= MECHANISM_CEILING)
      count = Math.max(count, mechid + 1);
  }
  return count;
}

/**
 * The rejection for a scope the subnet does not run, or null when it is
 * servable. Unscoped and mechanism 0 need no registry read: every subnet
 * runs mechanism 0.
 */
export async function mechanismScopeError(
  env: unknown,
  netuid: number,
  mechid: number | null | undefined,
): Promise<string | null> {
  if (mechid == null || mechid === 0) return null;
  const count = await subnetMechanismCount(env, netuid);
  return invalidMechanismScope(mechid, count)
    ? mechanismScopeMessage(count)
    : null;
}

/**
 * Stamp a mechanism-scoped payload with the scope that was requested.
 *
 * `mechid == null` (no scope requested) returns the payload UNTOUCHED, so the
 * default response stays byte-identical. Otherwise the artifact gains a
 * top-level `mechid`, and -- where the payload carries neuron rows (`neurons`
 * arrays, a nullable `neuron` card) -- each row gains the same `mechid`,
 * because the rows are what the scope describes. A null `neuron` stays null:
 * "absent from the snapshot" has no mechanism to report.
 */
export function stampMechanismScope<T extends Row>(
  data: T,
  mechid: number | null | undefined,
): T {
  if (mechid == null || !data || typeof data !== "object") return data;
  const stamped: Row = { ...data, mechid };
  if (Array.isArray(stamped.neurons)) {
    stamped.neurons = (stamped.neurons as Row[]).map((row) => ({
      ...row,
      mechid,
    }));
  }
  if (
    Object.hasOwn(stamped, "neuron") &&
    stamped.neuron !== null &&
    typeof stamped.neuron === "object"
  ) {
    stamped.neuron = { ...(stamped.neuron as Row), mechid };
  }
  return stamped as T;
}
