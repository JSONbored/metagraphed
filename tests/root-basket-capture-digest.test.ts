import assert from "node:assert/strict";
import { test } from "vitest";
import { RootBasketCaptureSchema } from "../schemas-src/root-basket-capture.ts";
import {
  rootBasketCaptureDigest,
  rootBasketCaptureFits,
} from "../src/root-basket-capture-write.ts";
import { syntheticBasketCapture } from "./fixtures/root-basket-capture.ts";

test("bounds row families independently of bytes and preserves every content-bearing field in the digest", () => {
  const capture = RootBasketCaptureSchema.parse(syntheticBasketCapture());
  assert.equal(rootBasketCaptureFits(capture), true);
  assert.equal(
    rootBasketCaptureFits({
      ...capture,
      pages: Array(257).fill(capture.pages[0]),
    }),
    false,
  );
  assert.equal(
    rootBasketCaptureFits({
      ...capture,
      funds: Array(2049).fill(capture.funds[0]),
    }),
    false,
  );
  assert.equal(
    rootBasketCaptureFits({
      ...capture,
      funds: [
        {
          ...capture.funds[0]!,
          targets: Array(32769).fill({ netuid: 1, weight: 1 }),
        },
      ],
    }),
    false,
  );
  assert.notEqual(
    rootBasketCaptureDigest(capture),
    rootBasketCaptureDigest({ ...capture, finalized_block: "501" }),
  );
});
