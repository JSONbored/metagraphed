import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { malformedPathParameter } from "../src/path-parameter-hint.ts";
import { handleRequest } from "../workers/api.ts";
import { mockEnv, type Row } from "./row-type.ts";

describe("a malformed path parameter", () => {
  test.each([
    ["/api/v1/blocks/xyz", "/api/v1/blocks/{ref}", "ref"],
    ["/api/v1/blocks/xyz/events", "/api/v1/blocks/{ref}/events", "ref"],
    ["/api/v1/accounts/nope/", "/api/v1/accounts/{ss58}", "ss58"],
    ["/api/v1/validators/nope", "/api/v1/validators/{hotkey}", "hotkey"],
    ["/api/v1/extrinsics/0xdead", "/api/v1/extrinsics/{hash}", "hash"],
    ["/api/v1/domains/UPPER/summary", "/api/v1/domains/{tag}/summary", "tag"],
  ])("%s names its route", (path, route, parameter) => {
    const hint = malformedPathParameter(path);
    assert.equal(hint?.route, route);
    assert.equal(hint?.parameter, parameter);
    assert.ok(hint!.expected.length > 5);
  });

  test("a path no route resembles has no hint", () => {
    for (const path of [
      "/api/v1/nothing",
      "/api/v1/subnets/7/nothing",
      "/api/v1/blocks/xyz/nothing",
      "/api/v1/accounts/nope/nothing/here",
    ]) {
      assert.equal(malformedPathParameter(path), null, path);
    }
  });

  test("the router keeps its 404 and says what was wrong", async () => {
    const read = async (path: string) => {
      const res = await handleRequest(
        new Request(`https://api.metagraph.sh${path}`),
        mockEnv(),
        {},
      );
      assert.equal(res.status, 404);
      return (await res.json()) as Row;
    };
    const malformed = await read("/api/v1/accounts/nope");
    assert.equal(malformed.error.code, "not_found");
    assert.match(malformed.error.message, /ss58.*malformed.*SS58 address/);
    assert.equal(malformed.meta.parameter, "ss58");
    assert.equal(malformed.meta.route, "/api/v1/accounts/{ss58}");
    const unknown = await read("/api/v1/nothing");
    assert.equal(unknown.error.message, "No API route matched this path.");
  });
});
