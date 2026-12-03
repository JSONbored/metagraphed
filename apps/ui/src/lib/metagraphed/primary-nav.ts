// Whether a primary header destination is the active one (#12025).
//
// The header marked a destination active only under its own prefix, so a
// block, extrinsic or event page -- whose breadcrumbs start at Chain -- left
// the header with nothing active. Those pages, and providers, now name their
// owner, so exactly one item is active and it agrees with the breadcrumbs.
// The routes that only redirect (/runtime, /sudo, /endpoints and the like)
// never render a header, so they need no entry. Kept small: this ships in the
// global entry, which has a size ratchet.

const CHAIN_ENTITY = /^\/(?:blocks|extrinsics|events)(?:\/|$)/;
const API_ENTITY = /^\/providers(?:\/|$)/;

export function isPrimaryNavActive(pathname: string, to: string): boolean {
  const owner = CHAIN_ENTITY.test(pathname) ? "/chain" : API_ENTITY.test(pathname) ? "/apis" : null;
  return owner ? owner === to : pathname === to || pathname.startsWith(`${to}/`);
}
