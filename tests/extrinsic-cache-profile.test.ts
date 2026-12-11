// #11001 backfill. handleExtrinsic's cache profile is not cosmetic any more:
// withChainDetailEdgeCache reads `x-metagraph-cache-profile` to decide what may
// be stored at the edge for an hour, so getting this wrong caches a moving
// answer rather than merely mis-advertising one. The chain core writes
// finalized blocks only, so a resolved answer with rows is settled; held here
// at the chain core's answer boundary, with the handlers' own rule running.
import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import * as core from "../src/chain-core-detail.ts";
import { buildExtrinsic, buildBlockExtrinsics } from "../src/extrinsics.ts";
import { buildBlockEvents } from "../src/account-events.ts";
import {
  handleBlockEvents,
  handleBlockExtrinsics,
  handleExtrinsic,
} from "../workers/request-handlers/entities.ts";

const HASH = `0x${"ab".repeat(32)}`;
const BLOCK = "8281545";

afterEach(() => {
  vi.restoreAllMocks();
});

function extrinsicRow() {
  return {
    block_number: 8_281_545,
    extrinsic_index: 0,
    extrinsic_hash: HASH,
    signer: "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F",
    call_module: "SubtensorModule",
    call_function: "set_weights",
    success: true,
    fee_tao: null,
    tip_tao: null,
    call_args: null,
    observed_at: 1_700_000_000_000,
  };
}

/** The chain core's answer for every block read in the test. */
function answering(data: unknown) {
  vi.spyOn(core, "answerBlockDetail").mockResolvedValue(
    data === null ? { kind: "miss" } : { kind: "answer", data: data as never },
  );
}

const req = () =>
  new Request(`https://api.metagraph.sh/api/v1/extrinsics/${HASH}`);

describe("extrinsic detail names its settledness (#11001)", () => {
  test("a resolved extrinsic is settled, so it takes the storable profile", async () => {
    vi.spyOn(core, "answerExtrinsicDetail").mockResolvedValue({
      kind: "answer",
      data: buildExtrinsic(extrinsicRow(), HASH),
    });
    const res = await handleExtrinsic(req(), {} as never, HASH);
    assert.equal(res.status, 200);
    // The one assertion that matters: this is the header the edge cache reads.
    assert.equal(res.headers.get("x-metagraph-cache-profile"), "static");
  });

  test("an unresolved hash stays short: absence proves nothing", async () => {
    // The schema-stable `extrinsic: null`, which a client must be able to
    // re-check rather than have pinned at the edge for an hour.
    vi.spyOn(core, "answerExtrinsicDetail").mockResolvedValue({
      kind: "miss",
    });
    const res = await handleExtrinsic(req(), {} as never, HASH);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-metagraph-cache-profile"), "short");
  });
});

// #11018. The two block sub-resources got the same treatment, and the
// non-empty half of the condition matters more here than anywhere: an empty
// extrinsics/events array and a block that genuinely had none are the same
// bytes (#9208), so caching the empty one manufactures a measurement.
const blockUrl = (sub: string) =>
  new URL(`https://api.metagraph.sh/api/v1/blocks/${BLOCK}/${sub}`);
const blockReq = (sub: string) => new Request(blockUrl(sub).toString());

describe("block sub-resources name their settledness (#11018)", () => {
  test("an answer WITH rows is settled", async () => {
    answering(buildBlockExtrinsics([extrinsicRow()], BLOCK, 8_281_545));
    const res = await handleBlockExtrinsics(
      blockReq("extrinsics"),
      {} as never,
      BLOCK,
      blockUrl("extrinsics"),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-metagraph-cache-profile"), "static");
  });

  test("an answer with NO rows, or none at all, is NOT storable", async () => {
    // The one that matters. Pinning this for an hour would answer a later
    // caller with a confident "this block had no extrinsics" nobody measured.
    for (const data of [buildBlockExtrinsics([], BLOCK, 8_281_545), null]) {
      answering(data);
      const res = await handleBlockExtrinsics(
        blockReq("extrinsics"),
        {} as never,
        BLOCK,
        blockUrl("extrinsics"),
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-metagraph-cache-profile"), "short");
    }
  });

  test("the events sub-resource follows the identical rule", async () => {
    answering(buildBlockEvents([], BLOCK, 8_281_545, { limit: 50, offset: 0 }));
    const empty = await handleBlockEvents(
      blockReq("events"),
      {} as never,
      BLOCK,
      blockUrl("events"),
    );
    assert.equal(empty.headers.get("x-metagraph-cache-profile"), "short");
  });
});
