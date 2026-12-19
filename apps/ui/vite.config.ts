// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - tanstackStart, viteReact, tailwindcss, tsConfigPaths, nitro (build-only; its Cloudflare default is overridden below),
//     componentTagger (dev-only), VITE_* env injection, @ path alias, React/TanStack dedupe,
//     error logger plugins, and sandbox detection (port/host/strictPort).
// You can pass additional config via defineConfig({ vite: { ... }, etc... }) if needed.
import { defineConfig, type LovableViteTanstackOptions } from "@lovable.dev/vite-tanstack-config";
import type { NitroPluginConfig } from "nitro/vite";
import type { NormalizedOutputOptions, OutputBundle, Plugin, PluginContext } from "rollup";
import type { Plugin as VitePlugin } from "vite";
import mdx from "fumadocs-mdx/vite";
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
    ${source.replace(call, "await Promise.all([initializeResvg(),initializeYoga()]);")}
  `;
}

// Returns a Vite/Rollup plugin -- typed as the plugin array's own element
// so `withTolerantSourcemapUpload` still type-checks its argument.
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
    this: PluginContext,
    options: NormalizedOutputOptions,
    bundle: OutputBundle,
  ) => void | Promise<void>;
  return {
    ...plugin,
    writeBundle: {
      ...writeBundle,
      async handler(this: PluginContext, options: NormalizedOutputOptions, bundle: OutputBundle) {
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
 * final Worker rollup (#11756).
 *
 * The first boundary is the load-bearing one: once Vite folds the MDX modules
 * into a generic shared SSR asset, Nitro sees only that already-combined file
 * and cannot split it back apart. Applying the same naming rule again during
 * Nitro's rollup keeps the boundary explicit if its input shape changes.
 */
function contentServerChunk(id: string): string | undefined {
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
  return undefined;
}

// fumadocs-mdx's dependency crawl adds types-only `@types/mdx` entries to
// `optimizeDeps.include`; esbuild cannot pre-bundle them, which breaks `vite
// dev` dependency optimization entirely (see the helper's own comment).
// `enforce: "post"` makes this config hook run after fumadocs-mdx adds them.
const stripTypesOnlyMdxOptimizeDeps = (): VitePlugin => ({
  name: "metagraphed-strip-types-only-optimize-deps",
  enforce: "post",
  config(config) {
    return withoutTypesOnlyMdxDeps(config);
  },
});

export default defineConfig({
  tanstackStart: {
    // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
    // nitro/vite builds from this
    server: { entry: "server" },
  },
  // fumadocs-mdx's Vite plugin is added via the top-level `plugins` option
  // (not nested inside `vite: { plugins: [...] }`) -- the preset appends
  // `options.plugins` to its own internal plugin list before the `vite`
  // passthrough is merged in, so this is the documented extension point for
  // genuinely new plugins, as opposed to the ones already registered by the
  // preset itself (see the header comment above). Pattern proven working
  // (dev + a real Cloudflare production build) in JSONbored/loopover's
  // identical @lovable.dev/vite-tanstack-config setup, PR #6271.
  //
  // sentryVitePlugin (build-time sourcemap upload) was removed here once
  // PostHog's posthogRollupPlugin below became the sole sourcemap uploader
  // (Sentry's own runtime error capture, src/lib/error-reporting.ts's
  // `@sentry/browser` sink, is also fully removed now -- #7766).
  plugins: [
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
  ],
  // `vite: { ... }` is this preset's own documented passthrough for plain
  // Vite options beyond plugins (see the header comment above) --
  // sourcemap generation must be on for posthogRollupPlugin to have anything
  // to upload. metagraphed#7766: the `define` block that used to bridge
  // WORKERS_CI_COMMIT_SHA into import.meta.env.VITE_SENTRY_RELEASE for the
  // runtime Sentry SDK's release tag is gone; posthogRelease above now feeds
  // both the runtime PostHog release (via the VITE_POSTHOG_RELEASE env var)
  // and posthogRollupPlugin's releaseVersion.
  vite: {
    build: { sourcemap: true },
    // The preset names TanStack Start's server-rendering environment `ssr`.
    // Split content HERE, before Nitro consumes that environment's output;
    // doing it only in `rollup:before` is too late because the 652 MDX modules
    // have already been coalesced by then.
    environments: {
      ssr: {
        build: {
          rollupOptions: {
            output: {
              manualChunks: contentServerChunk,
            },
          },
        },
      },
    },
  },
  // Every build is the Node server the native application image serves:
  // Nitro's `node-server` preset into dist/native, with the local logo-asset
  // plugin. The wrapper's Cloudflare default is never built; the Worker that
  // deployed it is retired.
  //
  // #5236: @polkadot/extension-dapp is only ever reached via a dynamic
  // import() inside a client-only function body (lib/metagraphed/
  // wallet-injected.ts), guarded by `typeof window === "undefined"` — never
  // executed during SSR or in the actual Nitro build output. But Nitro drives
  // its OWN Rollup build for the deployed server bundle (a third Vite
  // "environment" alongside client/ssr, confirmed via node_modules/nitro/dist/
  // vite.mjs), which still walks the dynamic-import graph to resolve it for
  // chunking purposes — and one of its transitive deps
  // (@polkadot/x-textdecoder) has a package exports map Rollup's resolver
  // can't parse, hard-failing the build (confirmed live 2026-07-14) even
  // though the code path is unreachable at runtime. A top-level
  // `vite: { ssr: { external } }` does NOT reach this Nitro-specific build
  // step (confirmed by testing — same failure persisted).
  //
  // A plain top-level `nitro: { rollupConfig: { external: fn } }` also isn't
  // safe here: a Nitro preset sets up its OWN externals in its hooks, and a
  // raw config-level `external` fully REPLACES them rather than composing with
  // them. The `rollup:before` hook fires immediately before the actual Rollup
  // call, once every preset/module hook has already finished configuring
  // `rollupConfig.external` — wrapping the value already sitting there at that
  // point, instead of setting it earlier, preserves everything Nitro itself
  // needs while adding the one exception this feature needs.
  // Matching by prefix rather than an explicit package list so a transitive
  // @polkadot/* addition later (e.g. #5237's own @polkadot/api usage) doesn't
  // silently reintroduce this same failure.
  //
  // @lovable.dev/vite-tanstack-config's own `nitro` option type is a
  // deliberately narrow subset (preset/output/cloudflare only — see its own
  // doc comment: "File an issue if you need more") that doesn't expose
  // `hooks`, even though the value is passed straight through to nitro/vite's
  // real `nitro()` plugin, which does support it. Cast through the actual
  // upstream `NitroPluginConfig` type rather than `any` so this stays
  // type-checked against Nitro's real config shape.
  nitro: {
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
        // default manualChunks puts every node_modules package in its own
        // chunk by name, splitting each vendored dep from the runtime helper
        // it depends on. Under Node/`vite preview` this happened to still
        // work; under workerd's strict ESM evaluation order it doesn't --
        // whichever chunk evaluates second sees the other's export as
        // undefined, throwing "__commonJSMin is not a function" and crashing
        // worker init for every route (this actually shipped to production
        // and took the whole site down -- see the #6257 incident writeup).
        // Force this entire package tree into one physical chunk so no
        // cross-chunk split between a vendored dep and its interop helper can
        // happen; every other package keeps its default per-package chunk.
        const outputConfig = rollupConfig.output;
        const prevManualChunks =
          outputConfig && !Array.isArray(outputConfig) ? outputConfig.manualChunks : undefined;
        if (
          outputConfig &&
          !Array.isArray(outputConfig) &&
          typeof prevManualChunks === "function"
        ) {
          outputConfig.manualChunks = (id: string, meta) => {
            // Keep the compiled MDX bodies out of Nitro's sitewide shared
            // server chunk (#11756). The default chunker groups app-owned
            // modules together; because fumadocs also contributes tiny path
            // helpers to that group, every explorer route ended up importing
            // the same 4.27 MB module as all 652 docs/news pages. These two
            // boundaries leave the route-owned import.meta.glob() loaders
            // lazy on the server just as they already are in the client build.
            //
            // Normalize for Windows builders even though production builds on
            // Linux and local verification is commonly macOS. Query suffixes
            // on virtualized MDX ids are intentionally harmless: the stable
            // directory segment still matches before the suffix.
            const contentChunk = contentServerChunk(id);
            if (contentChunk) return contentChunk;
            if (id.includes("/fumadocs-openapi/") || id.includes("/@fumadocs/api-docs/")) {
              return "_libs/fumadocs-openapi-vendor";
            }
            return prevManualChunks(id, meta);
          };
        }
      },
    },
    // `satisfies NitroPluginConfig` is the real check and it runs first: this
    // object is validated against nitro's own config type, `hooks` and all.
    // The assertion only bridges to the WRAPPER's `nitro` option, which is
    // declared as a three-key subset (preset/output/cloudflare) and does not
    // admit `hooks` even though nitro does. One hop, not two -- `as unknown as`
    // would have discarded the satisfies check's guarantee at the same time,
    // so a genuinely malformed nitro config would have compiled.
  } satisfies NitroPluginConfig as LovableViteTanstackOptions["nitro"],
});
