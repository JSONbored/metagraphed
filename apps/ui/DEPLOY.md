# Building metagraphed-ui

This frontend is a TanStack Start application served by the native application
image as a Node server (Nitro's `node-server` preset). It serves the
`metagraph.sh` apex and consumes the `metagraphed` backend API on the separate
`api.metagraph.sh` subdomain. The Cloudflare Worker it once deployed as is
retired, with its Workers Builds deploy and its wrangler config.

`npm run build --workspace=apps/ui` (an alias of `build:native`) produces
`apps/ui/dist/native/server/index.mjs` and a `dist/native/public` tree. It explicitly
selects Nitro's Node server preset, which the Vite config sets for every build,
and removes the sandbox flags that would otherwise force the Worker preset.

The Node build supplies a local logo-asset capability and an explicit OG render
tree, so cached logos and image rendering do not require Cloudflare globals.
Canonical public origins and the normal application routes remain the same.
Use `NITRO_HOST=127.0.0.1 NITRO_PORT=3000 node dist/native/server/index.mjs` from
`apps/ui` only when intentionally starting this target. Its server uses the pinned
runtime's bounded graceful shutdown; placement, ingress and production resource
qualification are separate deployment work.

`npm run test:native --workspace=apps/ui` starts only a disposable loopback server,
checks SSR metadata, byte-identical static assets, discovery and real PNG
rendering, then verifies shutdown. A test-only preload provides fonts and discovery
fixtures and refuses other external fetches. `npm run build:e2e --workspace=apps/ui`
runs the native build and these checks, then rebuilds the native bundle with the API
base pinned at the e2e stub, which the browser tests serve.
