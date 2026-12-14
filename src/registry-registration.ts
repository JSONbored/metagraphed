type Row = Record<string, unknown>;

// A netuid is reused: when a subnet is deregistered, the next registration
// takes its number with a new team, name, repo and site. A curated manifest
// therefore describes one REGISTRATION, named by `registered_at_block` (the chain's
// NetworkRegisteredAt). One whose block differs from the chain's describes a
// previous team, and applying it would put that team's links, surfaces and
// probes on the new subnet (SN7 kept the previous team's profile for two weeks
// after it was re-registered at block 9,568,319). A manifest with no block
// cannot say which registration it describes, so it never applies either.
// A netuid absent from the chain is left to the existing inactive handling,
// and a chain row without a registration block (no snapshot omits it, only
// hand-built fixtures) cannot tell registrations apart, so the netuid decides.
//
// A subnet can also change hands WITHIN one registration: its ownership is
// transferred (SN72), or a new project launches under the same owner (SN39). The
// chain's registration block does not move, so a curator closes the previous
// team's tenure with `held_until_block` and the successor's manifest opens with
// `held_from_block`. A closed tenure is a record and never applies.
export function overlayDescribesRegistration(
  overlay: Row,
  nativeSubnet: Row | undefined,
): boolean {
  if (Number.isInteger(overlay.held_until_block)) return false;
  if (!nativeSubnet || !Number.isInteger(nativeSubnet.registered_at_block)) {
    return true;
  }
  return (
    Number.isInteger(overlay.registered_at_block) &&
    overlay.registered_at_block === nativeSubnet.registered_at_block
  );
}
