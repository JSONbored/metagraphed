import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { isPgConnectionError } from "../src/pg-connection-error.ts";

const coded = (code: string, message = "fixture") =>
  Object.assign(new Error(message), { code });

describe("the PostgreSQL connection classifier alone never grants a write replay", () => {
  for (const error of [
    new Error("Connection terminated unexpectedly"),
    new Error("Connection terminated"),
    new Error("Client has encountered a connection error and is not queryable"),
    new Error("timeout exceeded when trying to connect"),
    coded("08006"),
    coded("08003"),
    coded("57P01"),
    coded("57P02"),
    coded("57P03"),
    coded("ECONNRESET"),
    coded("EPIPE"),
    coded("ETIMEDOUT"),
  ]) {
    test(`classifies ${error.message} ${String((error as { code?: string }).code ?? "")}`, () => {
      assert.equal(isPgConnectionError(error), true);
    });
  }
  for (const value of [
    null,
    "Connection terminated unexpectedly",
    { message: "Connection terminated unexpectedly" },
    new Error("D1_ERROR: Network connection lost."),
    new Error("Connection terminated unexpectedly while running invalid SQL"),
    coded("23505", "duplicate key value violates unique constraint"),
    coded("23514", "new row violates check constraint"),
    coded("42P01", 'relation "x" does not exist'),
    coded("53300", "too many connections"),
    coded("57014", "canceling statement due to statement timeout"),
    coded("0800"),
  ]) {
    test(`rejects unclassified failure ${String(value instanceof Error ? value.message : JSON.stringify(value))}`, () => {
      assert.equal(isPgConnectionError(value), false);
    });
  }
});
