import { API_ROUTES, compileRoutePattern } from "./contracts.ts";

const INTEGER = "a non-negative integer";
const ACCOUNT = "an SS58 address";

/** What each path parameter accepts, in words. */
const EXPECTED: Readonly<Record<string, string>> = {
  netuid: `${INTEGER} or a subnet slug`,
  uid: INTEGER,
  crowdloan_id: INTEGER,
  ss58: ACCOUNT,
  hotkey: ACCOUNT,
  ref: "a block number or a 0x-prefixed 32-byte block hash",
  hash: "a 0x-prefixed 32-byte extrinsic hash or <block>-<index>",
  date: "a UTC date as YYYY-MM-DD",
  h160: "a 0x-prefixed 20-byte address",
};

const PARAMETER = /^\{(\w+)\}$/;

/**
 * The parameter that kept a path from matching its route, or null when the
 * path resembles none.
 *
 * "No API route matched this path" reads as a missing endpoint, so a caller
 * with a mistyped address goes looking for the endpoint (#14231).
 */
export function malformedPathParameter(
  pathname: string,
): { route: string; parameter: string; expected: string } | null {
  const parts = pathname.replace(/\/$/, "").split("/");
  for (const { method, path } of API_ROUTES) {
    const segments = path.split("/");
    if (method !== "GET" || segments.length !== parts.length) continue;
    // Every literal segment has to agree for this to be the route meant.
    const wrong = segments.filter(
      (segment, i) => segment !== parts[i] && !accepts(segment, parts[i]!),
    );
    const parameter = PARAMETER.exec(wrong[0] ?? "")?.[1];
    if (!parameter || !wrong.every((segment) => PARAMETER.test(segment)))
      continue;
    return {
      route: path,
      parameter,
      expected: EXPECTED[parameter] ?? `a valid ${parameter}`,
    };
  }
  return null;
}

function accepts(segment: string, value: string): boolean {
  return PARAMETER.test(segment) && compileRoutePattern(segment).test(value);
}
