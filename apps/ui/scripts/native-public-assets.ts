// Nitro bakes the list of public assets into the server while the build's
// source maps are still in the public tree. The maps are deleted after their
// upload (vite.config.ts `deleteAfterUpload`, posthog-release.ts
// `--delete-after`), so the baked list named files that were gone: a request
// for one matched the static handler, which read the missing file and
// answered 500 with an unhandled ENOENT (#14606).
//
// A source map is not a public asset of the native server at all, uploaded or
// not, so it is taken out of the list before the server is bundled. A request
// for one is then an unknown path like any other.

/** The module Nitro renders its public asset list into. */
export const PUBLIC_ASSETS_MODULE = "#nitro/virtual/public-assets-data";

const OPENING = "export default ";
const SOURCE_MAP = /\.map(?:\.(?:gz|br|zst))?$/;

/**
 * Nitro's rendered public asset list, without the build's source maps.
 *
 * The list is `export default <JSON>;`. Any other form is refused, not passed
 * through: a list this cannot read would ship the maps again with no sign of
 * it, and the build is the place to find that out.
 */
export function withoutSourceMaps(code: string): string {
  const body = code.trim();
  if (!body.startsWith(OPENING) || !body.endsWith(";"))
    throw new Error("Nitro's public asset list is not `export default <JSON>;`");
  let assets: unknown;
  try {
    assets = JSON.parse(body.slice(OPENING.length, -1));
  } catch {
    throw new Error("Nitro's public asset list is not JSON");
  }
  if (!assets || typeof assets !== "object" || Array.isArray(assets))
    throw new Error("Nitro's public asset list is not an object");
  const kept = Object.fromEntries(
    Object.entries(assets).filter(([path]) => !SOURCE_MAP.test(path)),
  );
  return `${OPENING}${JSON.stringify(kept, null, 2)};`;
}
