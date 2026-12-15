/** A little-endian u16 StorageValue. Exactly four hex digits -- the width
 * check is the point: decodeLeU64 would reject a u16 and decodeLeU128 a u64,
 * and a silently wrong width is a silently wrong number. */
export function decodeLeU16(hex: unknown): number | null {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]{4}$/.test(hex)) return null;
  return parseInt(hex.slice(4, 6) + hex.slice(2, 4), 16);
}
