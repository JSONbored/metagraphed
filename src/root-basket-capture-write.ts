import { createHash } from "node:crypto";
import type { z } from "zod";
import { RootBasketCaptureSchema } from "../schemas-src/root-basket-capture.ts";

type Capture = z.infer<typeof RootBasketCaptureSchema>;

// Receiver work ceilings, independent of the transport byte cap. These are
// initial acceptance bounds, not a measurement of production capture sizes.
export const ROOT_BASKET_CAPTURE_LIMITS = {
  pages: 256,
  funds: 2_048,
  children: 32_768,
} as const;

export function rootBasketCaptureFits(capture: Capture): boolean {
  return (
    capture.pages.length <= ROOT_BASKET_CAPTURE_LIMITS.pages &&
    capture.funds.length <= ROOT_BASKET_CAPTURE_LIMITS.funds &&
    capture.funds.reduce(
      (n, fund) => n + fund.holdings.length + fund.targets.length,
      0,
    ) <= ROOT_BASKET_CAPTURE_LIMITS.children
  );
}

/** Object field order and unordered fund/child arrays do not define identity.
 * Attempt IDs/times are excluded; first accepted provenance remains immutable.
 * Source height/hash, metadata, index, cursor receipts and all values are included.
 */
export function rootBasketCaptureDigest(capture: Capture): string {
  const { capture_id, started_at_ms, finished_at_ms, ...observation } = capture;
  void capture_id;
  void started_at_ms;
  void finished_at_ms;
  const normalized = {
    ...observation,
    funds: [...capture.funds]
      .sort((a, b) => a.hotkey.localeCompare(b.hotkey))
      .map((fund) => ({
        ...fund,
        holdings: [...fund.holdings].sort((a, b) => a.netuid - b.netuid),
        targets: [...fund.targets].sort((a, b) => a.netuid - b.netuid),
      })),
  };
  // The schema has constructed every object in declared field order.
  return `0x${createHash("sha256").update(JSON.stringify(normalized)).digest("hex")}`;
}
