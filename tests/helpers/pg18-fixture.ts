import assert from "node:assert/strict";

/** Require the disposable integration service before opening a connection. */
export function pg18FixtureUrl(): URL {
  const supplied = process.env.METAGRAPH_PG18_URL;
  assert.ok(supplied, "METAGRAPH_PG18_URL must name the CI fixture database");
  const url = new URL(supplied);
  assert.equal(url.protocol, "postgresql:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.port, "54329");
  assert.equal(url.pathname, "/metagraphed_pg18_fixture");
  assert.equal(url.username, "metagraphed_fixture");
  assert.equal(url.password, "fixture-only");
  assert.equal(url.search, "");
  assert.equal(url.hash, "");
  return url;
}

/** Require the disposable TimescaleDB integration service (the
 * columnstore's own engine, ADR 0033) before opening a connection. */
export function tsdbFixtureUrl(): URL {
  const supplied = process.env.METAGRAPH_TSDB_URL;
  assert.ok(supplied, "METAGRAPH_TSDB_URL must name the CI fixture database");
  const url = new URL(supplied);
  assert.equal(url.protocol, "postgresql:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.port, "54330");
  assert.equal(url.pathname, "/metagraphed_tsdb_fixture");
  assert.equal(url.username, "metagraphed_fixture");
  assert.equal(url.password, "fixture-only");
  assert.equal(url.search, "");
  assert.equal(url.hash, "");
  return url;
}

/** The migrations a stock PostgreSQL 18 can apply. The TimescaleDB ones (0063,
 * ADR 0033) need the extension the fleet's database image carries; the
 * subnet-ops composition proof applies the whole tree there. */
export const PG18_TIMESCALEDB_MIGRATIONS: ReadonlySet<string> = new Set([
  "0063_chain_core_columnstore.sql",
]);
export const pg18Applies = (name: string): boolean =>
  name.endsWith(".sql") && !PG18_TIMESCALEDB_MIGRATIONS.has(name);
