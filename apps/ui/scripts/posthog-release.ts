// PostHog Error Tracking release identity for the native UI build
// (metagraphed#14208).
//
// A browser `$exception` and its uploaded source map only line up when both
// name the same release: the runtime reads `VITE_POSTHOG_RELEASE` (baked into
// the client bundle, see src/lib/analytics.ts) and the uploader sends
// `releaseVersion` for that same build. One revision, resolved once, is what
// keeps them equal.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Stable release name for the web app; every deploy is a version of one app. */
export const POSTHOG_UI_RELEASE_NAME = "metagraphed-ui";

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export interface HogCredentials {
  personalApiKey: string;
  projectId: string;
}

/**
 * The existing secret-backed contract is HOG_PERSONAL_API_KEY/HOG_PROJECT_ID
 * (the names the hog CLI itself reads). POSTHOG_API_KEY/POSTHOG_PROJECT_ID are
 * the established aliases and stay accepted, never taking precedence. Both
 * halves are required; a partial pair is the same as none.
 */
export function resolveHogCredentials(env: NodeJS.ProcessEnv): HogCredentials | undefined {
  const personalApiKey = nonEmpty(env.HOG_PERSONAL_API_KEY) ?? nonEmpty(env.POSTHOG_API_KEY);
  const projectId = nonEmpty(env.HOG_PROJECT_ID) ?? nonEmpty(env.POSTHOG_PROJECT_ID);
  if (!personalApiKey || !projectId) return undefined;
  return { personalApiKey, projectId };
}

/**
 * The one exact public source revision for runtime events AND uploaded maps.
 * An explicit VITE_POSTHOG_RELEASE (what the native packager stamps) wins;
 * WORKERS_CI_COMMIT_SHA stays as the legacy fallback for Workers Builds and
 * older invocation paths. Empty strings count as unset so a blank CI variable
 * cannot shadow the other source.
 */
export function resolvePosthogRelease(env: NodeJS.ProcessEnv): string | undefined {
  return nonEmpty(env.VITE_POSTHOG_RELEASE) ?? nonEmpty(env.WORKERS_CI_COMMIT_SHA);
}

const JS_ASSET = /\.(?:js|mjs|cjs)$/;
const CHUNK_ID_MARKER = /(?:^|\n)\/\/# chunkId=(\S{1,128})/g;

export interface InjectedAssetScan {
  jsFiles: number;
  filesWithChunkIds: number;
  chunkIds: string[];
}

/** Walk a built asset tree and report the PostHog chunk IDs its JS carries. */
export function scanInjectedAssets(root: string): InjectedAssetScan {
  let jsFiles = 0;
  let filesWithChunkIds = 0;
  const chunkIds = new Set<string>();
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.isFile() || !JS_ASSET.test(entry.name)) continue;
      jsFiles += 1;
      const source = readFileSync(path, "utf8");
      let found = false;
      for (const match of source.matchAll(CHUNK_ID_MARKER)) {
        found = true;
        chunkIds.add(match[1]);
      }
      if (found) filesWithChunkIds += 1;
    }
  };
  visit(root);
  return { jsFiles, filesWithChunkIds, chunkIds: [...chunkIds] };
}

export interface NativeSourcemapDeps {
  env: NodeJS.ProcessEnv;
  publicDir: string;
  /** Run a command with inherited stdio; returns its exit status (null if it could not start). */
  run: (command: string, args: string[], env: NodeJS.ProcessEnv) => number | null;
  /** Put publicDir back to its pre-inject bytes after a failed CLI fallback. */
  restore: () => void;
  log: (message: string) => void;
  warn: (message: string) => void;
}

export type NativeSourcemapOutcome =
  | "inert"
  | "warned-no-release"
  | "verified"
  | "uploaded-cli"
  | "warned-cli-missing"
  | "warned-cli-failed";

/**
 * Post-build source-map step for a native UI build.
 *
 * The expected path is the in-build @posthog/rollup-plugin: when credentials
 * and a revision are configured it injects a chunk ID into each bundle and
 * uploads the matching map, so the shipped public tree already carries the
 * markers. This step verifies that evidence and only falls back to the hog
 * CLI when it is missing (the plugin is an optional dependency, #10916).
 *
 * Failure posture mirrors scripts/deploy-worker-with-sourcemaps.sh (#11421):
 * a missing CLI or a failing CLI phase is a small observability loss and
 * WARNS -- the already-built assets ship unmarked, never with orphan chunk
 * IDs (a failed CLI attempt is rolled back). Exit 0 from `inject` that still
 * produces no chunk IDs is our own invariant breaking, so it FAILS.
 */
export function finalizeNativeSourcemaps(deps: NativeSourcemapDeps): NativeSourcemapOutcome {
  const { env, publicDir, run, restore, log, warn } = deps;
  const credentials = resolveHogCredentials(env);
  const release = resolvePosthogRelease(env);
  if (!credentials) return "inert";
  if (!release) {
    warn(
      "[posthog] source-map upload is configured but no public revision was " +
        "given (set VITE_POSTHOG_RELEASE); skipping injection and upload so " +
        "runtime events and maps cannot disagree.",
    );
    return "warned-no-release";
  }

  const before = scanInjectedAssets(publicDir);
  if (before.filesWithChunkIds > 0) {
    log(
      `[posthog] verified ${before.chunkIds.length} injected chunk IDs across ` +
        `${before.filesWithChunkIds}/${before.jsFiles} shipped JS assets ` +
        `(${POSTHOG_UI_RELEASE_NAME}@${release}).`,
    );
    return "verified";
  }

  // Minimal child environment: only what the lockfile-local hog CLI needs,
  // never the whole build env (which carries unrelated deployment secrets) and
  // never credentials beyond HOG_PERSONAL_API_KEY/HOG_PROJECT_ID.
  const cliEnv: NodeJS.ProcessEnv = {
    HOG_PERSONAL_API_KEY: credentials.personalApiKey,
    HOG_PROJECT_ID: credentials.projectId,
  };
  for (const name of [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "PATHEXT",
    "TMPDIR",
    "TMP",
    "TEMP",
    "HOG_HOST",
  ]) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) cliEnv[name] = value;
  }
  // Always `npx --no-install hog ...`: the lockfile-installed CLI (the `hog`
  // bin) and never a registry download. A bare `npx error-tracking` would
  // resolve an unrelated unpinned npm package and run it with these
  // credentials in its environment (#14208 security review).
  const hog = (args: string[]): number | null =>
    run("npx", ["--no-install", "hog", ...args], cliEnv);
  if (hog(["--version"]) !== 0) {
    warn(
      "[posthog] hog is not installed (optional dependency, see #10916); " +
        "the built assets ship WITHOUT sourcemap injection or upload.",
    );
    return "warned-cli-missing";
  }

  const releaseArgs = ["--release-name", POSTHOG_UI_RELEASE_NAME, "--release-version", release];
  const injected = hog(["error-tracking", "inject", publicDir, ...releaseArgs]);
  if (injected !== 0) {
    restore();
    warn(
      "[posthog] hog error-tracking inject failed (see #11421); shipped the " +
        "uninjected build WITHOUT sourcemap injection or upload.",
    );
    return "warned-cli-failed";
  }
  const afterInject = scanInjectedAssets(publicDir);
  if (afterInject.filesWithChunkIds === 0) {
    restore();
    throw new Error(
      "hog error-tracking inject exited 0 but no shipped JS asset carries a " +
        `//# chunkId= marker under ${publicDir}`,
    );
  }
  const uploaded = hog(["error-tracking", "upload", publicDir, "--delete-after", ...releaseArgs]);
  if (uploaded !== 0) {
    restore();
    warn(
      "[posthog] hog error-tracking upload failed (see #11421); restored the " +
        "uninjected assets so no orphan chunk ID ships, and continued " +
        "WITHOUT sourcemap upload.",
    );
    return "warned-cli-failed";
  }
  const shipped = scanInjectedAssets(publicDir);
  log(
    `[posthog] uploaded source maps for ${shipped.chunkIds.length} chunk IDs ` +
      `(${POSTHOG_UI_RELEASE_NAME}@${release}); ` +
      `${afterInject.filesWithChunkIds}/${afterInject.jsFiles} shipped JS ` +
      "assets carry the injected chunk IDs.",
  );
  return "uploaded-cli";
}
