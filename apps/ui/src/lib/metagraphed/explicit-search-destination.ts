import { isChecksumValidSs58 } from "./accounts";
import { isCompositeExtrinsicRef } from "./extrinsics";
import { MAX_NETUID_QUERY } from "./numeric-query";
import { truncateSs58 } from "./resolve-address";

type ExplicitDestination = {
  kind: "account" | "subnet" | "extrinsic" | "validator";
  value: string;
  to: string;
  params: Record<string, string>;
  href: string;
  label: string;
  hint: string;
};

/** Explorer lookups whose kind is explicit in the query. A bare SS58 can
 * still mean an account, so a validator lookup asks for the validator prefix.
 */
export function explicitSearchDestination(input: string): ExplicitDestination | null {
  const query = input.trim();
  const subnet = /^(?:sn|netuid)\s*(\d{1,4})$/i.exec(query);
  if (subnet && Number(subnet[1]) <= MAX_NETUID_QUERY) {
    const netuid = String(Number(subnet[1]));
    return {
      kind: "subnet",
      value: netuid,
      to: "/subnets/$netuid",
      params: { netuid },
      href: `/subnets/${netuid}`,
      label: `Subnet ${netuid}`,
      hint: "Go to subnet by netuid",
    };
  }
  if (isCompositeExtrinsicRef(query)) {
    return {
      kind: "extrinsic",
      value: query,
      to: "/extrinsics/$hash",
      params: { hash: query },
      href: `/extrinsics/${query}`,
      label: `Extrinsic ${query}`,
      hint: "Go to extrinsic by block and index",
    };
  }
  const hotkey = /^validator\s+(\S{1,64})$/i.exec(query)?.[1];
  if (hotkey && isChecksumValidSs58(hotkey)) {
    return {
      kind: "validator",
      value: hotkey,
      to: "/validators/$hotkey",
      params: { hotkey },
      href: `/validators/${hotkey}`,
      label: `Validator ${truncateSs58(hotkey, 8)}`,
      hint: "Go to validator by hotkey",
    };
  }
  if (query.length <= 64 && isChecksumValidSs58(query)) {
    return {
      kind: "account",
      value: query,
      to: "/accounts/$ss58",
      params: { ss58: query },
      href: `/accounts/${query}`,
      label: `Account ${truncateSs58(query, 8)}`,
      hint: query,
    };
  }
  return null;
}
