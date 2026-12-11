import assert from "node:assert/strict";
import { test } from "vitest";
import {
  blockFeedQueryIsExpressible,
  OFFSET_EMULATION_CAP,
  currentOffsetCapDeclineGeneration,
  offsetBeyondEmulationCap,
  safeAuthorLiteral,
} from "../src/block-feed-query.ts";
import { CHAIN_EVENTS_LIMIT_MAX } from "../src/route-limits.ts";
const AUTHOR = "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F";
test("block input guards preserve their published bounds", () => {
  assert.equal(safeAuthorLiteral(AUTHOR), AUTHOR);
  for (const bad of ["", "short", "has space", "0'; DROP--", 42, null])
    assert.equal(safeAuthorLiteral(bad), null);
  for (const query of [
    { limit: 0 },
    { limit: 1, offset: -1 },
    { limit: 1, offset: 251 },
    { limit: 1, author: "bad" },
    { limit: 1, specVersion: -1 },
    { limit: 1, blockStart: NaN },
    { limit: 1, blockEnd: -1 },
    { limit: 1, from: -1 },
    { limit: 1, to: -1 },
    { limit: 1, minExtrinsics: -1 },
    { limit: 1, minEvents: -1 },
    { limit: 1, ceilingBlock: -1 },
  ])
    assert.equal(blockFeedQueryIsExpressible({ offset: 0, ...query }), false);
  assert.equal(
    blockFeedQueryIsExpressible({ limit: 1, offset: 0, author: AUTHOR }),
    true,
  );
});

test("the cap check RECORDS the decline it takes (#11142)", () => {
  // The counter is the only way a declined page can be told from an empty
  // one: the cap is checked before any SQL is built, so the r2-sql failure
  // generation -- which is what handleRequest compares around a dispatch --
  // never moves. A bare `offset > CAP` comparison is therefore invisible to
  // the labeller, which is how ten routes shipped answering a declined page
  // as end-of-feed.
  const start = currentOffsetCapDeclineGeneration();

  // At or below the ceiling: servable, and nothing to declare.
  assert.equal(offsetBeyondEmulationCap(0), false);
  assert.equal(offsetBeyondEmulationCap(OFFSET_EMULATION_CAP), false);
  assert.equal(
    currentOffsetCapDeclineGeneration(),
    start,
    "a servable depth must not report a decline, or the marker means nothing",
  );

  // Past it: declined, and said so.
  assert.equal(offsetBeyondEmulationCap(OFFSET_EMULATION_CAP + 1), true);
  assert.equal(currentOffsetCapDeclineGeneration(), start + 1);
  assert.equal(offsetBeyondEmulationCap(OFFSET_EMULATION_CAP + 10_000), true);
  assert.equal(
    currentOffsetCapDeclineGeneration(),
    start + 2,
    "each decline counts, so concurrent reads on one isolate cannot mask one another",
  );
});

test("the offset cap keeps the worst measured page under the body cap (#11140)", () => {
  // NOT `OFFSET_EMULATION_CAP === 250` -- that asserts the code's own
  // assumption and passes at any value. This pins the ARITHMETIC the constant
  // exists to satisfy, so raising it back fails here with the reason.
  //
  // The over-fetch is `limit + offset` rows (R2 SQL has no OFFSET), each
  // carrying an unbounded `call_args`. Measured 2026-08-14 on
  // chain_detail_extrinsics: a filtered read concentrates the wide rows, and
  // the density that actually declined in production implies ~11.4 KB/row --
  // that page tripped a 12 MB cap, so the cap is not the free variable.
  // Imported, not retyped: raising the limit ceiling widens the same
  // over-fetch, so this must fail then too rather than pass on a stale 100.
  const MAX_PAGE_LIMIT = CHAIN_EVENTS_LIMIT_MAX;
  const OBSERVED_WIDE_ROW_BYTES = 11_400;
  const PRODUCTION_BODY_CAP = 8 * 1024 * 1024;

  const worstFetch = OFFSET_EMULATION_CAP + MAX_PAGE_LIMIT;
  const worstBytes = worstFetch * OBSERVED_WIDE_ROW_BYTES;
  assert.ok(
    worstBytes < PRODUCTION_BODY_CAP,
    `an emulated-offset page may fetch ${worstFetch} rows, which is ` +
      `${worstBytes} bytes at the observed wide-row density and exceeds the ` +
      `${PRODUCTION_BODY_CAP}-byte cap. Lower OFFSET_EMULATION_CAP; do not ` +
      `raise the body cap -- 8 MB was already raised to 12 MB and still declined.`,
  );
  // And the margin is real, not a hair under: at least 2x headroom, so an
  // era with denser payloads than the one measured does not reintroduce it.
  assert.ok(
    worstBytes * 2 < PRODUCTION_BODY_CAP,
    "the offset cap should leave at least 2x headroom against the body cap",
  );
});
