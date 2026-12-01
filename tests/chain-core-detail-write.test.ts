// The chain-detail lane's one store write (src/chain-core-detail-write.ts):
// every batch goes to the chain core as mainnet's chain, its outcome is
// reported in-band and logged, and each pass files one lane verdict.
import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import {
  CHAIN_DETAIL_LANE,
  CHAIN_DETAIL_NETWORK,
  chainCoreStore,
  writeChainDetail,
} from "../src/chain-core-detail-write.ts";

const rows = {
  blockRows: [{ block_number: 1 }],
  extrinsicRows: [{ block_number: 1, extrinsic_index: 0 }],
  chainEventRows: [{ block_number: 1, event_index: 0 }],
  accountEventRows: [],
};

/** A lane_health store that records every statement it is asked to run. */
function verdicts() {
  const written: string[] = [];
  return {
    written,
    db: {
      async query(text: string, values: unknown[] = []) {
        written.push(`${text} ${JSON.stringify(values)}`);
        return [];
      },
      async run(text: string, values: unknown[] = []) {
        written.push(`${text} ${JSON.stringify(values)}`);
        return { changes: 1 };
      },
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("writeChainDetail", () => {
  test("writes the batch to the chain core as mainnet's chain, and files an ok verdict", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    const calls: unknown[][] = [];
    const outcome = {
      blocks: 1,
      extrinsics: 1,
      events: 1,
      accountEvents: 0,
      accounts: 2,
      coverage: { from: 1, through: 1 },
    };
    const env = {
      CHAIN_CORE_STORE: {
        async write(network: string, batch: unknown) {
          calls.push([network, batch]);
          return outcome;
        },
      },
    };
    const { written, db } = verdicts();
    const result = await writeChainDetail(env, rows, {
      laneHealthDb: db as never,
      now: () => 1_000,
    });
    assert.deepEqual(result, { ok: true, outcome });
    assert.deepEqual(calls, [[CHAIN_DETAIL_NETWORK, rows]]);
    assert.equal(CHAIN_DETAIL_NETWORK, "finney");
    assert.deepEqual(JSON.parse(logged.mock.calls[0]![0] as string), {
      event: "chain-core-write",
      ok: true,
      ...outcome,
    });
    // The pass's verdict, under the lane's own name, counting the rows the
    // core wrote.
    assert.ok(
      written.some(
        (line) =>
          line.includes(`neon:${CHAIN_DETAIL_LANE}`) &&
          line.includes("3 row(s) in 1 statement(s)"),
      ),
      written.join("\n"),
    );
  });

  test("a failed write is reported, logged by its reason, and files a failing verdict", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [thrown, reason] of [
      [new Error("chain core unavailable"), "chain core unavailable"],
      ["offline", "offline"],
    ] as const) {
      logged.mockClear();
      const env = {
        CHAIN_CORE_STORE: {
          async write() {
            throw thrown;
          },
        },
      };
      const { db } = verdicts();
      assert.deepEqual(
        await writeChainDetail(env, rows, { laneHealthDb: db as never }),
        { ok: false, reason },
      );
      assert.deepEqual(JSON.parse(logged.mock.calls[0]![0] as string), {
        event: "chain-core-write",
        ok: false,
        reason,
      });
    }
  });

  test("no chain core bound is a reported failure, never a silent success", async () => {
    const { db } = verdicts();
    assert.deepEqual(
      await writeChainDetail({}, rows, { laneHealthDb: db as never }),
      { ok: false, reason: "chain core unbound" },
    );
    assert.equal(chainCoreStore(null), null);
    assert.equal(chainCoreStore({}), null);
  });
});
