// The pool readers over a reused netuid and a dissolved one, on PostgreSQL 18.
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import {
  checkReusedNetuids,
  seedReusedNetuids,
} from "./helpers/reused-netuids.ts";

const connect = async (url: URL) => {
  const client = new Client({
    connectionString: url.toString(),
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
  });
  await client.connect();
  return client;
};

test("every pool reader keeps a netuid's registrations apart", async () => {
  const url = pg18FixtureUrl();
  const database = "registrations_" + randomUUID().replaceAll("-", "");
  const admin = await connect(url);
  try {
    await admin.query(`CREATE DATABASE ${database}`);
    const target = new URL(url);
    target.pathname = "/" + database;
    const client = await connect(target);
    const db = {
      exec: (sql: string) => client.query(sql),
      query: (text: string, values: unknown[]) => client.query(text, values),
    };
    try {
      await seedReusedNetuids(db);
      await checkReusedNetuids(db);
    } finally {
      await client.end();
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.end();
  }
});
