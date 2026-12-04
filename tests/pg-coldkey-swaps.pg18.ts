// The coldkey-swap v2 PostgreSQL schema (#13166) against the real engine:
// migration 0053's app.coldkey_swap_announcements / app.coldkey_swap_policy /
// app.key_successors, whose CHECK constraints still hold for their writer,
// and the routes' reads of the state schema (ADR 0029 phase 5, migration
// 0095) -- the current rows of state.coldkey_swap_announcements,
// coldkey_swap_policy, coldkey_successors and hotkey_successors under the
// `coldkey_swaps` observation, and the ColdkeySwapAnnounced and
// ColdkeySwapScheduled relation events
// -- through createPgColdkeySwapsStore on a disposable database holding the
// shared relation state fixture.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import {
  openRelationStateDatabase,
  type RelationStateDatabase,
} from "./helpers/pg18-relation-state.ts";
import {
  assertColdkeySwapReads,
  keyHex,
} from "./helpers/relation-state-fixture.ts";
import { createPgColdkeySwapsStore } from "../src/pg-coldkey-swaps.ts";

const COLDKEY = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";
const OTHER = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const HASH = `0x${"ab".repeat(32)}`;

const url = pg18FixtureUrl();
const control = new Client({
  connectionString: url.toString(),
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

describe("pg coldkey swap v2 app schema", { concurrency: false }, () => {
  before(async () => {
    await control.connect();
    assert.equal(
      (await control.query("SHOW server_version_num")).rows[0]
        .server_version_num,
      "180006",
    );
    assert.equal(
      (
        await control.query(
          "SELECT count(*)::int AS n FROM pg_namespace WHERE nspname='app'",
        )
      ).rows[0].n,
      0,
      "requires disposable fixture",
    );
    await control.query("CREATE SCHEMA app");
    await control.query(migration("0053_coldkey_swaps.sql"));
    await control.query(
      "INSERT INTO app.coldkey_swap_announcements(coldkey, new_coldkey, announcement_hash, announced_at, execute_at, disputed, disputed_at, policy_snapshot, status, captured_at) VALUES " +
        `('${COLDKEY}', '${OTHER}', '${HASH}', 5000000, 5036000, false, 5001000, true, 'announced', 1763000000001), ` +
        `('${OTHER}', NULL, NULL, NULL, 5035000, NULL, NULL, NULL, NULL, 1763000000000), ` +
        "('5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1763000000000)",
    );
    await control.query(
      "INSERT INTO app.coldkey_swap_policy(captured_at, announcement_delay, reannouncement_delay) VALUES " +
        "(1763000000000, 36000, 7200), (1762000000000, 30000, NULL)",
    );
    await control.query(
      "INSERT INTO app.key_successors(key, kind, netuid, successor, root, captured_at) VALUES " +
        `('${COLDKEY}', 'coldkey', NULL, '${OTHER}', NULL, 1763000000000), ` +
        `('${COLDKEY}', 'hotkey', 7, NULL, '${OTHER}', 1763000000001), ` +
        `('${COLDKEY}', 'hotkey', 3, '${OTHER}', '${OTHER}', 1763000000000), ` +
        `('${OTHER}', 'coldkey', NULL, NULL, '${COLDKEY}', 1763000000000)`,
    );
  });
  after(async () => {
    await control.query("DROP SCHEMA IF EXISTS app CASCADE");
    await control.end();
  });

  it("refuses announcement rows no chain state can produce", async () => {
    for (const insert of [
      // empty announcing account
      "('', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1763000000000)",
      // malformed commitment hash
      "('5Bad', NULL, '0xZZ', NULL, NULL, NULL, NULL, NULL, NULL, 1763000000000)",
      // negative execute block
      "('5Bad', NULL, NULL, NULL, -1, NULL, NULL, NULL, NULL, 1763000000000)",
      // empty status
      "('5Bad', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '', 1763000000000)",
      // pre-epoch-ms capture stamp
      "('5Bad', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 999999999999)",
    ]) {
      await assert.rejects(
        control.query(
          "INSERT INTO app.coldkey_swap_announcements(coldkey, new_coldkey, announcement_hash, announced_at, execute_at, disputed, disputed_at, policy_snapshot, status, captured_at) VALUES " +
            insert,
        ),
        /check constraint/,
      );
    }
  });

  it("refuses lineage rows that cross the key planes or name nothing", async () => {
    for (const [insert, pattern] of [
      // a coldkey row cannot carry a netuid
      ["('5Bad', 'coldkey', 7, '5X', NULL, 1763000000000)", /check constraint/],
      // a hotkey row must carry one
      [
        "('5Bad', 'hotkey', NULL, '5X', NULL, 1763000000000)",
        /check constraint/,
      ],
      // neither successor nor root names a lineage
      [
        "('5Bad', 'coldkey', NULL, NULL, NULL, 1763000000000)",
        /check constraint/,
      ],
      // an unknown plane
      [
        "('5Bad', 'proxy', NULL, '5X', NULL, 1763000000000)",
        /check constraint/,
      ],
      // the UNIQUE NULLS NOT DISTINCT identity: a second global coldkey row
      [
        `('${COLDKEY}', 'coldkey', NULL, '5X', NULL, 1763000000002)`,
        /duplicate key/,
      ],
    ] as const) {
      await assert.rejects(
        control.query(
          "INSERT INTO app.key_successors(key, kind, netuid, successor, root, captured_at) VALUES " +
            insert,
        ),
        pattern,
      );
    }
  });
});

describe(
  "pg coldkey swaps from the state schema",
  { concurrency: false },
  () => {
    let fixture: RelationStateDatabase;
    before(async () => {
      fixture = await openRelationStateDatabase();
    });
    after(async () => {
      await fixture.close();
    });

    it("reads the pending list, one account's card, the policy and the lineage", async () => {
      await assertColdkeySwapReads(
        createPgColdkeySwapsStore({
          state: fixture.state,
          views: fixture.views,
        }),
      );
    });

    it("refuses swap ranges no storage read can produce", async () => {
      for (const [sql, pattern] of [
        // an announcement hash that is not an H256
        [
          "INSERT INTO state.coldkey_swap_announcements (coldkey, valid_from, announcement_hash) " +
            `VALUES (decode('${keyHex(5)}', 'hex'), 1, '\\x00')`,
          /check constraint/,
        ],
        // a second current announcement for one coldkey
        [
          "INSERT INTO state.coldkey_swap_announcements (coldkey, valid_from) " +
            `VALUES (decode('${keyHex(1)}', 'hex'), 30)`,
          /duplicate key/,
        ],
        // a lineage naming neither side
        [
          "INSERT INTO state.coldkey_successors (coldkey, valid_from) " +
            `VALUES (decode('${keyHex(5)}', 'hex'), 1)`,
          /check constraint/,
        ],
        // a subnet past the u16
        [
          "INSERT INTO state.hotkey_successors (netuid, hotkey, valid_from, root) " +
            `VALUES (65536, decode('${keyHex(5)}', 'hex'), 1, decode('${keyHex(1)}', 'hex'))`,
          /check constraint/,
        ],
        // a second current policy
        [
          "INSERT INTO state.coldkey_swap_policy (valid_from) VALUES (30)",
          /duplicate key/,
        ],
      ] as const) {
        await assert.rejects(fixture.control.query(sql), pattern, sql);
      }
    });
  },
);
