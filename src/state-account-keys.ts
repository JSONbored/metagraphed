// The account keys of the `state` schema (ADR 0029 phase 5, migration 0076)
// as the routes spell them: the schema keeps the 32-byte public key (bytea)
// and crosses it as hex, the routes speak finney SS58.
//
// ONE ORDER FOR BOTH. Every finney address is 48 characters (prefix 42 puts
// the 35-byte payload between 58^47 and 58^48) and the base58 alphabet is in
// ASCII order, so sorting addresses as "C"-collated text and sorting their
// keys as bytes give the same order: a read ordered by the bytea column is
// ordered as the app tables' SS58 text columns were.
import { isFinneySs58Address } from "./finney-ss58.ts";
import { decodeSs58, encodeAccountId32 } from "./ss58.ts";

const HEX_KEY = /^[0-9a-f]{64}$/;

/** The public key of a finney address as hex (no 0x), or null for anything
 * that is not one. */
export function finneyKeyHex(address: unknown): string | null {
  if (typeof address !== "string" || !isFinneySs58Address(address)) return null;
  const decoded = decodeSs58(address);
  return decoded ? Buffer.from(decoded.publicKey).toString("hex") : null;
}

/** A 32-byte key crossed as hex, rendered as its finney address; null for
 * NULL or anything that is not a key. */
export function ss58FromKeyHex(hex: unknown): string | null {
  if (typeof hex !== "string" || !HEX_KEY.test(hex)) return null;
  return encodeAccountId32(Buffer.from(hex, "hex"));
}
