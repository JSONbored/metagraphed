// Which primary header destination a path belongs to (#12025).
//
// The header marked a destination active only for paths under its own
// prefix, so a block, extrinsic or event page -- whose breadcrumbs start at
// Chain -- left the header with nothing active. One function now names the
// single owning destination for every path, so at most one item is active
// and it agrees with the page's breadcrumbs.

/** Path prefixes owned by each primary destination, beyond its own. */
const OWNED_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  "/subnets": ["/subnets"],
  "/validators": ["/validators"],
  "/chain": ["/chain", "/blocks", "/extrinsics", "/events", "/runtime", "/sudo"],
  "/accounts": ["/accounts", "/portfolio"],
  "/apis": ["/apis", "/providers", "/endpoints", "/surfaces", "/schemas"],
  "/agents": ["/agents"],
};

const owns = (pathname: string, prefix: string): boolean =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

/** The primary destination that owns `pathname`, or null for none. */
export function primaryNavFor(pathname: string): string | null {
  for (const [to, prefixes] of Object.entries(OWNED_PREFIXES)) {
    if (prefixes.some((prefix) => owns(pathname, prefix))) return to;
  }
  return null;
}
