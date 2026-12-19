import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  finalizeNativeSourcemaps,
  resolveHogCredentials,
  resolvePosthogRelease,
} from "./posthog-release.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

/**
 * The environment for the native Vite build.
 *
 * One exact public revision is resolved here and handed to the child build as
 * VITE_POSTHOG_RELEASE: the browser bundle bakes it in as the runtime release
 * (src/lib/analytics.ts) and vite.config.ts passes the same value as the
 * source-map upload's releaseVersion, so `$exception_releases` and the
 * uploaded map agree exactly (#14208). VITE_POSTHOG_RELEASE takes precedence
 * over the legacy WORKERS_CI_COMMIT_SHA fallback (resolvePosthogRelease).
 */
export function nativeBuildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...source };
  // The upstream preset forces Cloudflare when either sandbox marker is set.
  delete env.LOVABLE_SANDBOX;
  delete env.DEV_SERVER__PROJECT_PATH;
  env.NITRO_PRESET = "node-server";
  env.NODE_OPTIONS = "--max-old-space-size=4096";
  env.UV_THREADPOOL_SIZE = "2";
  const release = resolvePosthogRelease(env);
  if (release) env.VITE_POSTHOG_RELEASE = release;
  return env;
}

function buildOnce(env: NodeJS.ProcessEnv): void {
  const vite = resolve(dirname(require.resolve("vite/package.json")), "bin/vite.js");
  const result = spawnSync(process.execPath, [vite, "build"], {
    cwd: root,
    env,
    stdio: "inherit",
    timeout: 600000,
  });
  if (result.error) throw result.error;
  if (result.signal || result.status !== 0)
    throw new Error(`Native UI build failed (${result.signal ?? result.status})`);
}

function main(): void {
  const env = nativeBuildEnv();
  buildOnce(env);
  const output = resolve(root, "dist/native");
  if (!existsSync(resolve(output, "server/index.mjs")) || !existsSync(resolve(output, "public")))
    throw new Error("Native UI build did not produce its server and public assets");
  const metadata = JSON.parse(readFileSync(resolve(output, "nitro.json"), "utf8"));
  if (metadata.preset !== "node-server")
    throw new Error("Native UI build emitted an unexpected runtime preset");

  const publicDir = resolve(output, "public");
  // Snapshot the un-injected public tree before the PostHog CLI fallback can
  // touch it, so a failed inject/upload rolls back to clean, marker-free bytes
  // (the same guarantee the Worker deploy script gets by rebuilding).
  const backupDir =
    resolveHogCredentials(env) && resolvePosthogRelease(env)
      ? join(mkdtempSync(join(tmpdir(), "native-ui-public-")), "public")
      : undefined;
  if (backupDir) cpSync(publicDir, backupDir, { recursive: true });
  try {
    finalizeNativeSourcemaps({
      env,
      publicDir,
      run: (command, args, commandEnv) => {
        const result = spawnSync(command, args, {
          cwd: root,
          env: commandEnv,
          stdio: "inherit",
          timeout: 600000,
        });
        if (result.error) return null;
        return result.status;
      },
      restore: () => {
        if (!backupDir)
          throw new Error("source-map rollback requested without a pre-inject snapshot");
        rmSync(publicDir, { recursive: true, force: true });
        cpSync(backupDir, publicDir, { recursive: true });
      },
      log: (message) => console.log(message),
      warn: (message) => console.warn(message),
    });
  } finally {
    if (backupDir) rmSync(backupDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
