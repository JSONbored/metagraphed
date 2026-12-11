// The feed ordering every account feed pages on: newest first by observed
// time, then block, then event, each written as a fixed-width inverse so a
// plain string comparison sorts the feed.

export interface FeedRange {
  blockStart?: number;
  blockEnd?: number;
  observedStart?: number;
  observedEnd?: number;
  cursor?: [number, number, number] | null;
}

export function feedInverse(
  value: number,
  maximum: number,
  width: number,
): string {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum)
    throw new Error("Invalid history feed ordering integer");
  return (maximum - value).toString(16).padStart(width, "0");
}

export function feedOrder(stamp: number, block: number, event: number): string {
  return (
    feedInverse(stamp, Number.MAX_SAFE_INTEGER, 14) +
    feedInverse(block, 0xffffffff, 8) +
    feedInverse(event, 0xffffffff, 8)
  );
}
