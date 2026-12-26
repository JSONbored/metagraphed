// Plain Vite config for the TanStack Start app (the former Lovable preset was
// removed -- nothing here depends on Lovable). It wires the plugins the app
// needs directly: Tailwind, tsconfig paths, TanStack Start, Nitro (build only,
// node-server output), React, fumadocs-mdx, and the local PostHog/OG plugins.
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import mdx from "fumadocs-mdx/vite";
import { nitro, type NitroPluginConfig } from "nitro/vite";
import { defineConfig, loadEnv, type PluginOption, type Plugin, type Rolldown } from "vite";
import tsConfigPaths from "vite-tsconfig-paths";
import { withoutTypesOnlyMdxDeps } from "./src/lib/vite-optimize-deps";
// OPTIONAL AT INSTALL TIME (#10916), so this import must tolerate absence.
// `@posthog/cli` -- which this plugin pulls in -- downloads a platform binary
// from GitHub's release CDN in its postinstall, and that download fails
// intermittently ("socket hang up"). While the plugin was a hard dependency
// that failure took `npm ci` down with it, which on Cloudflare Workers Builds
// means the build dies before running anything: five Worker projects, both
// repos, red on a coin flip. It is an optionalDependency now, and npm's
// contract for those is that the install proceeds without them -- so the
// module may genuinely not be here.
//
// `createRequire` rather than a top-level `await import`: this config is
// loaded synchronously by Vite, and the resolution failure has to be caught
// rather than becoming an unhandled rejection.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { PUBLIC_ASSETS_MODULE, withoutSourceMaps } from "./scripts/native-public-assets.ts";
import {
  POSTHOG_UI_RELEASE_NAME,
  resolveHogCredentials,
  resolvePosthogRelease,
} from "./scripts/posthog-release.ts";

const requireOptional = createRequire(import.meta.url);

// workers-og 0.0.27 calls both initializers on every card and discards
// rejections via allSettled. Its bundled resvg accepts only one successful
// initialization. Share each promise separately so a failure in one engine
// never reinitializes its healthy peer or poisons the next request.
const renderer = requireOptional.resolve("workers-og");
const rendererDigest = "f34a7857be0f14c65ee0d45c8f0b3162a55fba21a1ce1fd60de47b0854b5326c";

const OG_RENDER =
  'new Yu(o,{fitTo:"width"in a?{mode:"width",value:a.width}:{mode:"height",value:a.height}}).render().asPng()';
const OG_RECLAIM =
  '(()=>{const nativeRenderer=new Yu(o,{fitTo:"width"in a?{mode:"width",value:a.width}:{mode:"height",value:a.height}});let nativeImage;try{nativeImage=nativeRenderer.render();return nativeImage.asPng()}finally{nativeImage?.free();nativeRenderer.free()}})()';

// The same pinned renderer constructs Resvg and RenderedImage WASM objects
// without freeing either; loadRenderer only makes the initialisers idempotent.
// Reclaim both after asPng and refuse a renderer change that drops the site
// (MET-8509).
function reclaimOgRenderer(source: string) {
  const parts = source.split(OG_RENDER);
  if (parts.length !== 2) {
    throw new Error("Pinned workers-og renderer cleanup site is missing or ambiguous");
  }
  return parts.join(OG_RECLAIM);
}

function loadRenderer() {
  const source = readFileSync(renderer, "utf8");
  const call = "await Promise.allSettled([By(),Gy()]);";
  if (
    createHash("sha256").update(source).digest("hex") !== rendererDigest ||
    source.split(call).length !== 2
  ) {
    throw new Error("Review workers-og initialization for the new renderer version");
  }
  // The pinned bundle names resvg's initWasm and its module Xu and Wy.
  // Skip the per-call wrapper that logs and swallows duplicate init errors.
  return `
    function initializeOnce(initialize) {
      let ready;
      return () => ready ??= initialize().catch(error => {
        ready = undefined;
        throw error;
      });
    }
    const initializeResvg = initializeOnce(() => Xu(Wy));
    const initializeYoga = initializeOnce(() => Gy());
    ${reclaimOgRenderer(source.replace(call, "await Promise.all([initializeResvg(),initializeYoga()]);"))}
  `;
}

// Returns a Rollup plugin, which Vite runs in Rolldown -- typed as the plugin
// array's own element so `withTolerantSourcemapUpload` type-checks its argument.
type PosthogRollupPlugin = (options: Record<string, unknown>) => Plugin;
let posthogRollupPlugin: PosthogRollupPlugin | null = null;
try {
  const loaded = requireOptional("@posthog/rollup-plugin") as
    { default?: PosthogRollupPlugin } | PosthogRollupPlugin;
  posthogRollupPlugin = (typeof loaded === "function" ? loaded : loaded.default) ?? null;
} catch {
  // The build proceeds WITHOUT sourcemap upload rather than failing. That is
  // the same trade `withTolerantSourcemapUpload` below already makes for an
  // upload that fails at runtime -- a shipped build with no symbolication
  // beats a build that did not ship.
  console.warn(
    "[vite] @posthog/rollup-plugin is not installed; skipping PostHog " +
      "sourcemap upload for this build (see #10916)",
  );
}

// #7766 removed the old WORKERS_CI_COMMIT_SHA -> import.meta.env bridge on the
// grounds that no client code read a release value once Sentry's runtime
// capture was gone. One now does: analytics.ts registers `release` as a
// PostHog super property, so a browser `$exception` can be pinned to a deploy
// the way every Worker-side event already is (src/usage-telemetry.ts's
// assignDeployment).
//
// One exact public revision, resolved by resolvePosthogRelease (#14208): an
// explicitly stamped VITE_POSTHOG_RELEASE (what the native packager sets)
// takes precedence; WORKERS_CI_COMMIT_SHA -- auto-injected by Cloudflare
// Workers Builds, whose documented purpose is "Passing current commit ID to
// error reporting" -- remains the legacy fallback. The resolved value feeds
// BOTH the runtime event release and posthogRollupPlugin's `releaseVersion`
// below, so `$exception_releases` and the uploaded maps name the same value
// exactly.
const posthogRelease = resolvePosthogRelease(process.env);

// An explicit VITE_POSTHOG_RELEASE already reaches `import.meta.env` directly
// through Vite's own env loader (it prioritises process.env entries matching
// the `VITE_` prefix, the same path as VITE_POSTHOG_PROJECT_TOKEN). Only the
// legacy WORKERS_CI_COMMIT_SHA fallback has to be bridged onto the prefixed
// name -- by SETTING the prefixed variable rather than by a `define` block,
// which is what #7766 actually removed. A `define` would be a literal text
// substitution on `import.meta.env.VITE_POSTHOG_RELEASE`, which the
// `import.meta.env?.` idiom every other var here uses does not match, so the
// value would silently resolve to undefined. Never overwrite an explicit
// value: the stamp is the source of truth.
if (posthogRelease && !process.env.VITE_POSTHOG_RELEASE) {
  process.env.VITE_POSTHOG_RELEASE = posthogRelease;
}

// @posthog/rollup-plugin's own `writeBundle` hook (the step that actually
// uploads source maps, node_modules/@posthog/rollup-plugin/src/index.ts) has
// NO `errorHandler` option, unlike sentryVitePlugin above -- a rejected
// upload (network blip, expired personal API key, missing `posthog-cli`
// binary -- confirmed via @posthog/plugin-utils' spawnLocal, which rejects
// on any non-zero exit code) propagates straight out of the hook and fails
// the ENTIRE build. Wrap the returned plugin's handler in the same
// tolerant warn-and-continue behavior sentryVitePlugin gets for free via its
// own `errorHandler`, so a PostHog-side hiccup can never block a real deploy.
function withTolerantSourcemapUpload(plugin: Plugin): Plugin {
  const writeBundle = plugin.writeBundle;
  if (typeof writeBundle !== "object" || writeBundle === null) return plugin;
  const originalHandler = writeBundle.handler as (
    this: Rolldown.PluginContext,
    options: Rolldown.NormalizedOutputOptions,
    bundle: Rolldown.OutputBundle,
  ) => void | Promise<void>;
  return {
    ...plugin,
    writeBundle: {
      ...writeBundle,
      async handler(
        this: Rolldown.PluginContext,
        options: Rolldown.NormalizedOutputOptions,
        bundle: Rolldown.OutputBundle,
      ) {
        try {
          await originalHandler.call(this, options, bundle);
        } catch (err) {
          console.warn("[posthog-rollup-plugin] source map upload failed:", err);
        }
      },
    },
  };
}

// HOG_PERSONAL_API_KEY/HOG_PROJECT_ID (a personal API key, NOT the
// VITE_POSTHOG_PROJECT_TOKEN client-side ingest token from
// src/lib/analytics.ts -- that one is write-only/public-safe, this one is a
// real secret with read access) gate sourcemap upload, matching the
// secret-backed contract scripts/deploy-worker-with-sourcemaps.sh and
// scripts/build-native.ts use; POSTHOG_API_KEY/POSTHOG_PROJECT_ID remain
// accepted aliases (resolveHogCredentials, #14208). Both halves must be
// present, or this stays a true no-op. Explicit `sourcemaps.enabled` (rather
// than relying on @posthog/plugin-utils' own default) is load-bearing here --
// resolveConfig THROWS SYNCHRONOUSLY at plugin-construction time (i.e. this
// very module's eval, not a lazy build step) when sourcemaps default-enable
// with either value missing (node_modules/@posthog/plugin-utils/src/config.ts),
// which would otherwise break every unconfigured build (every PR/local dev
// today). A configured upload without a resolvable public revision also stays
// disabled -- uploading under a git-derived release would disagree with the
// runtime events' release -- and warns deliberately instead.
const posthogCredentials = resolveHogCredentials(process.env);
const posthogSourcemapsEnabled = Boolean(posthogCredentials && posthogRelease);
if (posthogCredentials && !posthogRelease) {
  console.warn(
    "[posthog] source-map credentials are set but no public revision is " +
      "available (set VITE_POSTHOG_RELEASE); skipping PostHog sourcemap " +
      "upload so runtime events and maps cannot disagree",
  );
}

/**
 * Route-owned content boundaries for both Vite's SSR environment and Nitro's
 * final server bundle (#11756).
 *
 * The first boundary is the load-bearing one: once Vite folds the MDX modules
 * into a generic shared SSR asset, Nitro sees only that already-combined file
 * and cannot split it back apart. Applying the same naming rule again during
 * Nitro's build keeps the boundary explicit if its input shape changes.
 */
function contentServerChunk(id: string): string | null {
  const normalizedId = id.replaceAll("\\", "/");
  if (
    normalizedId.includes("/apps/ui/content/docs/") ||
    normalizedId.includes("/assets/_content/docs-")
  ) {
    return "_content/docs";
  }
  if (
    normalizedId.includes("/apps/ui/content/news/") ||
    normalizedId.includes("/assets/_content/news-")
  ) {
    return "_content/news";
  }
  // Every compiled page imports fumadocs' Markdown helper. Without a chunk of
  // its own, the bundler folds it into whichever content chunk it meets first, and
  // the other collection then loads all of that content to reach it.
  if (
    /\/fumadocs-core\/dist\/(?:server|mdx-plugins\/remark-llms\.runtime)\.js$/.test(normalizedId) ||
    normalizedId.includes("/assets/_content-runtime/")
  ) {
    return "_content-runtime/markdown";
  }
  return null;
}

// A group normally takes its modules' dependencies with it. Here the first
// collection would take the JSX runtime and every other shared helper, and the
// other one would load all of its content to reach them.
const contentServerChunks: Rolldown.CodeSplittingGroup = {
  name: contentServerChunk,
  includeDependenciesRecursively: false,
  priority: 2,
};

// fumadocs-mdx's dependency crawl adds types-only `@types/mdx` entries to
// `optimizeDeps.include`; esbuild cannot pre-bundle them, which breaks `vite
// dev` dependency optimization entirely (see the helper's own comment).
// `enforce: "post"` makes this config hook run after fumadocs-mdx adds them.
const stripTypesOnlyMdxOptimizeDeps = (): Plugin => ({
  name: "metagraphed-strip-types-only-optimize-deps",
  enforce: "post",
  config(config) {
    return withoutTypesOnlyMdxDeps(config);
  },
});

// `satisfies NitroPluginConfig` type-checks this against Nitro's own config
// shape, including the `rollup:before` hook.
const nitroConfig = {
  preset: "node-server",
  output: {
    dir: "dist/native",
    serverDir: "dist/native/server",
    publicDir: "dist/native/public",
  },
  plugins: ["./src/native-assets.plugin.ts"],
  hooks: {
    "rollup:before": (_nitro, rollupConfig) => {
      const prevExternal = rollupConfig.external;
      rollupConfig.external = (id: string, parentId: string | undefined, isResolved: boolean) => {
        if (id.startsWith("@polkadot/")) return true;
        if (typeof prevExternal === "function") return prevExternal(id, parentId, isResolved);
        if (Array.isArray(prevExternal)) return prevExternal.includes(id);
        return false;
      };

      // #6210/#6257: fumadocs-openapi and its @fumadocs/api-docs dependency
      // each vendor their own copies of small CJS deps (@fastify/deepmerge,
      // xml-js, fast-content-type-parse, ...) under their own dist/
      // node_modules, built by rolldown with a shared per-package
      // "_virtual/_rolldown/runtime.js" CJS-interop helper (__commonJSMin)
      // that the vendored deps' wrapper functions call back into. Nitro's
      // default code splitting puts every node_modules package in its own
      // chunk by name, splitting each vendored dep from the runtime helper
      // it depends on. Under Node/`vite preview` this happened to still
      // work; under workerd's strict ESM evaluation order it didn't --
      // whichever chunk evaluated second saw the other's export as
      // undefined, throwing "__commonJSMin is not a function" and crashing
      // worker init for every route (this actually shipped to production
      // and took the whole site down -- see the #6257 incident writeup).
      // Force this entire package tree into one physical chunk so no
      // cross-chunk split between a vendored dep and its interop helper can
      // happen; every other package keeps its default per-package chunk.
      //
      // The content group keeps the compiled MDX bodies out of Nitro's sitewide
      // shared server chunk (#11756). The default chunker groups app-owned
      // modules together; because fumadocs also contributes tiny path helpers
      // to that group, every explorer route ended up importing the same
      // 4.27 MB module as all 652 docs/news pages. These two boundaries leave
      // the route-owned import.meta.glob() loaders lazy on the server just as
      // they already are in the client build.
      //
      // Nitro types this hook for Rollup; with Vite 8 it passes its Rolldown
      // config, whose groups Nitro has already filled with its own.
      const output: object | undefined = rollupConfig.output;
      const splitting = output && "codeSplitting" in output ? output.codeSplitting : undefined;
      const groups =
        typeof splitting === "object" && splitting !== null && "groups" in splitting
          ? splitting.groups
          : undefined;
      if (!Array.isArray(groups)) {
        throw new Error(
          "Nitro's server build no longer splits code by group; review vite.config.ts",
        );
      }
      groups.unshift(contentServerChunks, {
        name: "_libs/fumadocs-openapi-vendor",
        test: /\/(?:fumadocs-openapi|@fumadocs\/api-docs)\//,
        priority: 1,
      });
    },
  },
} satisfies NitroPluginConfig;

// Nitro runs on production builds only. The app ships the Node server the
// native image serves (`node-server` -> dist/native), so the former preset's
// Cloudflare default is only a fallback if a caller removes the explicit preset.
export default defineConfig(async ({ command, mode }) => {
  const plugins: PluginOption[] = [
    tailwindcss(),
    tsConfigPaths({ projects: ["./tsconfig.json"] }),
    tanstackStart({
      importProtection: {
        behavior: "error",
        client: { files: ["**/server/**"], specifiers: ["server-only"] },
      },
      // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
      // nitro/vite builds from this.
      server: { entry: "server" },
    }),
    ...(command === "build"
      ? nitro({ defaultPreset: "cloudflare-module", ...nitroConfig } as NitroPluginConfig)
      : []),
    react(),
    // App-specific plugins: MDX content collections, the optimizer fix for
    // fumadocs-mdx's types-only @types/mdx include, the OG renderer preamble
    // and PostHog source-map upload.
    ...mdx(),
    stripTypesOnlyMdxOptimizeDeps(),
    {
      name: "metagraphed-og-initialization",
      enforce: "pre",
      apply: "build",
      // Leave SSR's external import intact. Only Nitro owns the WASM loader.
      applyToEnvironment: (environment: { name: string }) => environment.name === "nitro",
      load: (id: string) => (id === renderer ? loadRenderer() : null),
    },
    // The native server never lists a source map as a public asset: the maps
    // are deleted after upload, and a listed file that is gone answers 500
    // (#14606, scripts/native-public-assets.ts).
    {
      name: "metagraphed-native-source-maps-unlisted",
      apply: "build",
      applyToEnvironment: (environment: { name: string }) => environment.name === "nitro",
      transform: (code: string, id: string) =>
        id === PUBLIC_ASSETS_MODULE ? { code: withoutSourceMaps(code), map: null } : null,
    },
    // PostHog error tracking (metagraphed#7759) source-map upload, wrapped
    // for the two build-safety gaps documented above this file's
    // `posthogSourcemapsEnabled` const.
    // Spread, so an absent plugin contributes NOTHING to the array rather
    // than a null Vite would have to be asked to tolerate (#10916).
    ...(posthogRollupPlugin
      ? [
          withTolerantSourcemapUpload(
            posthogRollupPlugin({
              personalApiKey: posthogCredentials?.personalApiKey ?? "",
              projectId: posthogCredentials?.projectId,
              sourcemaps: {
                enabled: posthogSourcemapsEnabled,
                // Stable name + per-deploy version, matching the Worker deploys'
                // convention (scripts/deploy-worker-with-sourcemaps.sh passes a
                // stable release name and the exact release version). Passing
                // the SHA as releaseName made every deploy its own one-off
                // "project" in PostHog's release UI instead of versions of one
                // app. releaseVersion is the same one exact public revision the
                // runtime release (VITE_POSTHOG_RELEASE above) carries -- an
                // uploaded map and its `$exception_releases` must match
                // exactly (#14208). Undefined locally/in PR CI, where
                // sourcemaps.enabled is already false.
                releaseName: POSTHOG_UI_RELEASE_NAME,
                releaseVersion: posthogRelease,
                // Same "don't publicly serve the app's own source maps" rationale
                // as Sentry's filesToDeleteAfterUpload above -- this plugin's own
                // equivalent option (config.ts's `deleteAfterUpload`, defaults
                // true) already matches, set explicitly so the intent is documented
                // here rather than relying on an unstated default.
                deleteAfterUpload: true,
              },
            }),
          ),
        ]
      : []),
  ];

  const loadedEnv = loadEnv(mode, process.cwd(), "VITE_");
  const envDefine: Record<string, string> = {};
  for (const [key, value] of Object.entries(loadedEnv)) {
    envDefine[`import.meta.env.${key}`] = JSON.stringify(value);
  }

  return {
    define: envDefine,
    css: { transformer: "lightningcss" as const },
    resolve: {
      alias: { "@": `${process.cwd()}/src` },
      dedupe: [
        "react",
        "react-dom",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "@tanstack/react-query",
        "@tanstack/query-core",
        // Nitro bundles one lucide-react for the server: the root copy. The
        // browser has to draw fumadocs' icons from that same copy, or a changed
        // icon fails hydration on every API reference page.
        "lucide-react",
      ],
    },
    optimizeDeps: {
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
      ],
      ignoreOutdatedRequests: true,
    },
    plugins,
    build: { sourcemap: true },
    // Split content in Vite's SSR environment before Nitro consumes its
    // output; doing it only in `rollup:before` is too late because the 652
    // MDX modules have already been coalesced by then.
    environments: {
      ...(command === "build" && mode === "development"
        ? {
            client: {
              define: { "process.env.NODE_ENV": JSON.stringify("development") },
              build: { rolldownOptions: { output: { keepNames: true } } },
            },
          }
        : {}),
      ssr: {
        build: {
          rolldownOptions: {
            output: { codeSplitting: { groups: [contentServerChunks] } },
          },
        },
      },
    },
    server: {
      host: "::",
      port: 8080,
      watch: {
        awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 100 },
      },
    },
  };
});
