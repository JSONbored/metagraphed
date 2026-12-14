// The root call table (src/root-calls.ts): the admin actions' root calls in
// the extrinsic feed's shape, each headed by the call Sudo dispatched, with
// the extrinsic's hash and fee from the chain core, and the extrinsics feed
// as the decline when the admin actions cannot answer.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { EXTRINSIC_ROWS_KEPT_MAX } from "../src/chain-core-detail.ts";
import {
  loadRootCallFeed,
  loadSudoFeed,
  rootCallExtrinsic,
} from "../src/root-calls.ts";
import type {
  AdminActionRow,
  AdminActionsOptions,
  RelationCoverage,
} from "../src/relations-store.ts";

const KEY_SIGNATORY = "5GRCukV2rZmSVfJhAXoLjcrU1pMVCf2Ra1ydbiCFZdaQXDXo";
const COVERED: RelationCoverage = {
  complete_from: "0",
  complete_through: "9700000",
  derived: true,
};

/** A root call the multisig key executed, as the admin actions hold it. */
const executed: AdminActionRow = {
  block_number: "9657135",
  extrinsic_index: 25,
  signer: KEY_SIGNATORY,
  via: "Sudo.sudo",
  pallet: "AdminUtils",
  call: "sudo_set_subnet_emission_enabled",
  netuid: 110,
  success: true,
  args: { netuid: 110, enabled: true },
  produced_at_ms: "1796489808000",
};
/** A direct Sudo.sudo by an account that is not the key. */
const attempt: AdminActionRow = {
  block_number: "7063393",
  extrinsic_index: 4,
  signer: "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM",
  via: "Sudo.sudo",
  pallet: "AdminUtils",
  call: "sudo_set_tempo",
  netuid: 3,
  success: false,
  args: { netuid: 3, tempo: 10 },
  produced_at_ms: "1780000000000",
};

function env(
  rows: AdminActionRow[],
  options: {
    coverage?: RelationCoverage | null;
    core?: Record<string, unknown>[];
    fail?: boolean;
  } = {},
) {
  const asked: AdminActionsOptions[] = [];
  const coreAsked: unknown[][] = [];
  return {
    asked,
    coreAsked,
    // The stores a native env binds, and nothing else of HistoryReadEnv.
    env: {
      RELATIONS_STORE: {
        coverage: async () => options.coverage ?? COVERED,
        account: async () => ({ coverage: null, rows: [] }),
        adminActions: async (o: AdminActionsOptions) => {
          asked.push(o);
          if (options.fail) throw new Error("down");
          return {
            coverage:
              options.coverage === undefined ? COVERED : options.coverage,
            rows: rows.slice(0, o.limit),
          };
        },
      },
      NATIVE_CHAIN_READ_STORE: {
        store: {
          async query(_text: string, values?: unknown[]) {
            coreAsked.push(values ?? []);
            return options.core ?? [];
          },
        },
      },
    } as never,
  };
}

describe("the root call table", () => {
  test("a multisig-wrapped root call is headed by the call Sudo dispatched, with its own result", () => {
    const row = rootCallExtrinsic(executed, {
      block_number: 9657135,
      extrinsic_index: 25,
      extrinsic_hash:
        "0xfe8b8e86b284f1dbec2d33c10baa05869d6004b8398b2d3bb359003391b1f1ff",
      fee_tao: "0.000237009",
      tip_tao: "0",
    });
    assert.equal(row.block_number, 9657135);
    assert.equal(row.extrinsic_index, 25);
    assert.equal(
      row.extrinsic_hash,
      "0xfe8b8e86b284f1dbec2d33c10baa05869d6004b8398b2d3bb359003391b1f1ff",
    );
    assert.equal(row.signer, KEY_SIGNATORY);
    assert.equal(row.call_module, "AdminUtils");
    assert.equal(row.call_function, "sudo_set_subnet_emission_enabled");
    assert.deepEqual(row.call_args, { netuid: 110, enabled: true });
    assert.equal(row.success, true);
    assert.equal(row.fee_tao, 0.000237009);
    assert.equal(row.observed_at, "2026-12-05T16:56:48.000Z");
    assert.equal(typeof row.summary, "string");
  });

  test("a non-key Sudo.sudo attempt is a failed row, and a missing chain core row leaves hash and fee null", () => {
    const row = rootCallExtrinsic(attempt, undefined);
    assert.equal(row.success, false);
    assert.equal(row.extrinsic_hash, null);
    assert.equal(row.fee_tao, null);
    assert.equal(row.call_function, "sudo_set_tempo");
  });

  test("a page asks for the root calls, joins each extrinsic's hash, and pages on the feed's cursor", async () => {
    const {
      env: e,
      asked,
      coreAsked,
    } = env([executed, attempt], {
      core: [
        {
          block_number: 9657135,
          extrinsic_index: 25,
          extrinsic_hash: "0xaa",
          fee_tao: "0.1",
          tip_tao: "0",
        },
      ],
    });
    const feed = (await loadRootCallFeed(e, {
      limit: 1,
      offset: 0,
      callFunction: "sudo_set_subnet_emission_enabled",
      success: true,
      blockStart: 9_000_000,
    }))!;
    assert.deepEqual(asked, [
      {
        netuid: null,
        before: null,
        limit: 1,
        root: true,
        call: "sudo_set_subnet_emission_enabled",
        success: true,
        blockStart: 9_000_000,
        blockEnd: null,
        fromMs: null,
        toMs: null,
      },
    ]);
    assert.deepEqual(coreAsked, [["finney", 9657135, 25]]);
    assert.equal(feed.extrinsic_count, 1);
    assert.equal(feed.extrinsics[0]!.extrinsic_hash, "0xaa");
    assert.equal(feed.next_cursor, "1796489808000.9657135.25");

    const next = env([attempt]);
    await loadRootCallFeed(next.env, {
      limit: 1,
      cursor: feed.next_cursor,
    });
    assert.deepEqual(next.asked[0]!.before, { block: 9657135, index: 25 });
  });

  test("an offset walk reads one page past it; block bounds intersect", async () => {
    const { env: e, asked } = env([executed, attempt]);
    const feed = (await loadRootCallFeed(e, {
      limit: 1,
      offset: 1,
      block: 7063393,
      blockEnd: 8_000_000,
    }))!;
    assert.equal(asked[0]!.limit, 2);
    assert.equal(asked[0]!.blockStart, 7063393);
    assert.equal(asked[0]!.blockEnd, 7063393);
    assert.equal(feed.extrinsics[0]!.block_number, 7063393);
  });

  test("declines what the admin actions cannot answer, and the table falls back", async () => {
    const declines: [unknown, Parameters<typeof loadRootCallFeed>[1]][] = [
      [{}, { limit: 10 }],
      [env([], { fail: true }).env, { limit: 10 }],
      [env([], { coverage: null }).env, { limit: 10 }],
      [env([]).env, { limit: 150, offset: 100 }],
      [env([]).env, { limit: 10, callFunction: "x; y" }],
      [env([]).env, { limit: 10, blockStart: -1 }],
      [env([]).env, { limit: 0 }],
      [env([]).env, { limit: 10, success: "yes" as never }],
      [env([]).env, { limit: 10, from: "soon" as never }],
      [{ RELATIONS_STORE: { adminActions: 1 } }, { limit: 10 }],
    ];
    for (const [where, query] of declines)
      assert.equal(await loadRootCallFeed(where as never, query), null);
  });

  test("the table is the root calls whenever they answer", async () => {
    const feed = (await loadSudoFeed(env([executed]).env, { limit: 10 }))!;
    assert.deepEqual(
      feed.extrinsics.map((x) => [x.call_module, x.call_function, x.success]),
      [["AdminUtils", "sudo_set_subnet_emission_enabled", true]],
    );
    // A short page over a complete derivation is the whole answer.
    assert.equal(feed.next_cursor, null);
  });

  test("an action with no outcome or time keeps them null, and an unknown call has no summary", () => {
    const row = rootCallExtrinsic(
      {
        ...attempt,
        pallet: "Zzz",
        call: "zzz",
        success: null,
        produced_at_ms: null,
      },
      undefined,
    );
    assert.equal(row.success, null);
    assert.equal(row.observed_at, null);
    assert.equal(row.summary, null);
  });

  test("a chain core that is unbound or fails leaves hash and fee null; the rows stand", async () => {
    const unbound = env([executed]);
    delete (unbound.env as { NATIVE_CHAIN_READ_STORE?: unknown })
      .NATIVE_CHAIN_READ_STORE;
    const failing = env([executed]);
    (
      failing.env as {
        NATIVE_CHAIN_READ_STORE: { store: { query: () => Promise<never> } };
      }
    ).NATIVE_CHAIN_READ_STORE.store.query = async () => {
      throw new Error("down");
    };
    for (const { env: e } of [unbound, failing]) {
      const feed = (await loadRootCallFeed(e, { limit: 10 }))!;
      assert.equal(feed.extrinsic_count, 1);
      assert.equal(feed.extrinsics[0]!.extrinsic_hash, null);
      assert.equal(feed.extrinsics[0]!.fee_tao, null);
    }
  });

  test("shares settled metadata across root call pages while retrying absent and recent values", async () => {
    const recent = { ...attempt, block_number: "9718000" };
    const actions = [recent, executed, attempt];
    const metadata = [
      {
        ...recent,
        extrinsic_hash: "0xaa",
        observed_at: Date.now(),
      },
      {
        ...executed,
        extrinsic_hash: "0xbb",
        fee_tao: "0.1",
        tip_tao: "0",
        observed_at: 1_796_489_808_000,
      },
      { ...attempt, extrinsic_hash: null, observed_at: 1_780_000_000_000 },
    ];
    const source = env(actions, { core: metadata });
    const first = await loadRootCallFeed(source.env, { limit: 3 });
    assert.deepEqual(
      first?.extrinsics.map((row) => row.extrinsic_hash),
      ["0xaa", "0xbb", null],
    );

    metadata.splice(
      0,
      metadata.length,
      { ...recent, extrinsic_hash: "0xcc", observed_at: Date.now() },
      {
        ...attempt,
        extrinsic_hash: "0xdd",
        fee_tao: "0",
        tip_tao: "0",
        observed_at: 1_780_000_000_000,
      },
    );
    const second = await loadRootCallFeed(source.env, { limit: 3 });
    assert.deepEqual(source.coreAsked[1], [
      "finney",
      9718000,
      4,
      "finney",
      7063393,
      4,
    ]);
    assert.deepEqual(
      second?.extrinsics.map((row) => row.extrinsic_hash),
      ["0xcc", "0xbb", "0xdd"],
    );
    assert.equal(second?.extrinsics[1]?.fee_tao, 0.1);
    assert.equal(source.asked.length, 2);

    const other = env([executed]);
    const otherPage = await loadRootCallFeed(other.env, { limit: 1 });
    assert.equal(otherPage?.extrinsics[0]?.extrinsic_hash, null);
    const settled = await loadRootCallFeed(source.env, { limit: 1, offset: 1 });
    assert.equal(settled?.extrinsics[0]?.extrinsic_hash, "0xbb");
    assert.equal(source.coreAsked.length, 2);
  });

  test("puts a bound on settled extrinsic metadata", async () => {
    const actions: AdminActionRow[] = [];
    const metadata: Record<string, unknown>[] = [];
    const source = env(actions, { core: metadata });
    for (let index = 0; index <= EXTRINSIC_ROWS_KEPT_MAX; index += 1) {
      const action = { ...executed, block_number: String(9_000_000 + index) };
      actions[0] = action;
      metadata[0] = {
        ...action,
        extrinsic_hash: "0xaa",
        fee_tao: "0",
        tip_tao: "0",
        observed_at: 1_796_489_808_000,
      };
      await loadRootCallFeed(source.env, { limit: 1 });
    }
    actions[0] = { ...executed, block_number: "9000000" };
    await loadRootCallFeed(source.env, { limit: 1 });
    assert.deepEqual(source.coreAsked.at(-1), ["finney", 9_000_000, 25]);
  });

  test("a time window passes through, a short page over a partial derivation is a window answer, and a full page with no time cursors from zero", async () => {
    const partial = env([executed], {
      coverage: { ...COVERED, derived: false },
    });
    const feed = (await loadRootCallFeed(partial.env, {
      limit: 10,
      from: 1_796_000_000_000,
      to: 1_797_000_000_000,
    }))!;
    assert.equal(partial.asked[0]!.fromMs, 1_796_000_000_000);
    assert.equal(partial.asked[0]!.toMs, 1_797_000_000_000);
    assert.equal(feed.next_cursor, null);

    const untimed = env([{ ...executed, produced_at_ms: null }]);
    const page = (await loadRootCallFeed(untimed.env, { limit: 1 }))!;
    assert.equal(page.next_cursor, "0.9657135.25");
  });

  test("a dispatched call's raw args decode as the extrinsic feed decodes a nested call", () => {
    const row = rootCallExtrinsic(
      {
        ...executed,
        args: { netuid: [110], enabled: true },
      },
      undefined,
    );
    assert.deepEqual(row.call_args, { netuid: 110, enabled: true });
    assert.equal(row.summary, "Set subnet emission enabled for SN110 to true.");

    const batch = rootCallExtrinsic(
      {
        ...executed,
        pallet: "Utility",
        call: "batch_all",
        args: {
          calls: [
            {
              name: "AdminUtils",
              values: [
                { name: "sudo_set_tempo", values: { netuid: [3], tempo: 360 } },
              ],
            },
          ],
        },
      },
      undefined,
    );
    assert.deepEqual(batch.call_args, {
      calls: [
        {
          call_module: "AdminUtils",
          call_function: "sudo_set_tempo",
          call_args: { netuid: 3, tempo: 360 },
        },
      ],
    });
    assert.equal(
      rootCallExtrinsic({ ...executed, args: null }, undefined).call_args,
      null,
    );
  });
});
