// metagraphed-data-api must not bundle the main Worker, the MCP server or
// GraphQL (#10238).
//
// ## What this exists to have caught
//
// data-api sits near Cloudflare's ~400 ms Worker STARTUP CPU limit. When it is
// over, deploys fail with:
//
//     ✘ Your Worker failed validation because it exceeded startup limits.
//       - Error: Script startup exceeded CPU time limit.  [code: 10021]
//
// and they fail NON-DETERMINISTICALLY, because startup CPU is judged on
// Cloudflare's validating host: a Worker at the edge passes or fails with that
// host's load. #10355 failed once and passed on a byte-identical retry; #10375
// failed twice. That is what makes this class so expensive to diagnose — it
// reads as flaky CI for as long as you let it.
//
// The cause was two CONSTANT imports:
//
//   workers/data-api.ts  -> src/mcp-server.ts            (one rate-limit number)
//   src/alert-triggers.ts -> workers/chain-firehose-hub.ts (four topic names)
//                         -> src/graphql.ts -> src/mcp-server.ts -> workers/api.ts
//
// For those, data-api bundled the MCP server (697 KiB), GraphQL (388 KiB) and
// workers/api.ts (352 KiB) -- 5.0 MB of first-party source once transitive
// imports are counted, against 3.3 MB after. Cutting both took the Worker from
// 1072 KiB gzip / ~600 ms module init to 377 KiB / ~190 ms.
//
// ## Why the assertion is on the import GRAPH
//
// Not on bundle bytes and not on a timing: bytes are a poor proxy (the earlier
// investigation in #10121 correctly observed the failing bundle was SMALLER
// than main's and concluded size was irrelevant — startup CPU tracks how much
// code RUNS at import, not how much exists), and a timing assertion would be
// flaky in CI for exactly the reason the deploys are.
//
// The graph is the thing that actually changed and the thing a future edit
// would change again.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, test } from "vitest";

const workdir = mkdtempSync(path.join(tmpdir(), "data-api-graph-"));
const metafile = path.join(workdir, "meta.json");

afterAll(() => rmSync(workdir, { recursive: true, force: true }));

/** data-api's real module graph, from esbuild rather than from a grep. */
function inputs(
  entry = "workers/data-api.ts",
  portable = false,
): Record<string, { bytes: number }> {
  execFileSync(
    "npx",
    [
      "esbuild",
      entry,
      "--bundle",
      "--format=esm",
      portable ? "--platform=browser" : "--platform=node",
      `--metafile=${metafile}`,
      "--outfile=/dev/null",
      "--log-level=error",
      "--external:cloudflare:workers",
      ...(portable ? [] : ["--external:node:*"]),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(readFileSync(metafile, "utf8")).inputs;
}

const graph = inputs();

describe("data-api's bundle boundary", () => {
  test("the graph was actually resolved", () => {
    // Without this the assertions below pass on an empty object, which is the
    // usual way a scanning check stops checking.
    assert.ok(
      Object.keys(graph).length > 100,
      `only ${Object.keys(graph).length} inputs resolved -- esbuild failed?`,
    );
    assert.ok(graph["workers/data-api.ts"], "its own entry point is missing");
  });

  for (const forbidden of [
    "src/pg-rpc-usage.ts",
    "src/pg-rpc-usage-reader.ts",
    "src/pg-producer-store.ts",
    "src/pg-raw-capture.ts",
    "src/pg-state-export.ts",
    "src/semantic-index-pg.ts",
    "src/sqlite-document-decoder.ts",
    "src/neuron-document-preparation.ts",
    "src/pg-neuron-snapshot.ts",
    "src/pg-neuron-capture.ts",
    "src/pg-neuron-live.ts",
    "src/pg-neuron-summaries.ts",
    "src/pg-neuron-view.ts",
    "src/pg-validator-enrichment.ts",
    "src/pg-subnet-enrichment.ts",
    "src/pg-validator-history.ts",
    "src/sqlite-metric-value.ts",
    "src/pg-subnet-status-hub.ts",
    "src/pg-rate-limits.ts",
    "src/pg-daily-quota.ts",
    "src/account-block-pg.ts",
    "src/account-users-pg.ts",
    "src/pg-account-identity.ts",
    "src/account-usage-pg.ts",
    "src/account-usage-read-pg.ts",
    "src/native-account-state.ts",
    "src/native-alerter.ts",
    "src/native-alert-outbound.ts",
    "src/native-buffered-response.ts",
    "src/native-request.ts",
    "src/pg-alerter-owner.ts",
    "src/native-auth-controls.ts",
    "src/pg-neuron-history.ts",
    "src/pg-neuron-daily-view.ts",
    "src/pg-neuron-metrics.ts",
    "src/pg-neuron-aggregates.ts",
    "src/archive-catalog-pg.ts",
    "src/archive-content-fs.ts",
    "src/mcp-server.ts",
    "src/x402.ts",
    "src/projection-write-store.ts",
    "src/pg-pool.ts",
    "src/pg-caller.ts",
    "src/pg-store-runtime.ts",
    "src/native-mcp-sessions.ts",
    "src/pg-mcp-session-store.ts",
    "src/native-ai-inference.ts",
    "schemas-src/native-inference-http.ts",
    "src/native-chain-firehose.ts",
    "src/native-chain-head.ts",
    "src/native-chain-websocket.ts",
    "src/pg-chain-firehose-store.ts",
    "src/native-store-export.ts",
    "src/raw-capture-sync.ts",
    "src/account-balance.ts",
    "src/chain-burn.ts",
    "src/subnet-burn-history.ts",
    "src/network-parameters.ts",
    "src/chain-rpc.ts",
    "src/chain-rpc-admission.ts",
    "src/subnet-screen.ts",
    "src/db/subnet-screen.ts",
    "workers/request-handlers/subnet-screener.ts",
    "src/emission-recipients.ts",
    "src/db/state-emission-recipients.ts",
    "workers/request-handlers/emission-recipients.ts",
    "src/graphql.ts",
    "generated/graphql/schema.ts",
    "workers/api.ts",
    "workers/chain-firehose-hub.ts",
    "src/runtime-metadata.ts",
    "src/runtime-metadata-sync.ts",
    "src/chain-core-runtime-metadata.ts",
    "src/chain-blobs-sync.ts",
    "src/chain-core-blobs.ts",
    "schemas-src/routes/runtime-versions.ts",
  ]) {
    test(`does not bundle ${forbidden}`, () => {
      assert.ok(
        !graph[forbidden],
        `workers/data-api.ts pulls in ${forbidden} ` +
          `(${((graph[forbidden]?.bytes ?? 0) / 1024).toFixed(0)} KiB of source ` +
          `that runs at import). That is what put this Worker over the startup ` +
          `CPU limit in #10238. Find the edge with:\n` +
          `  npx esbuild workers/data-api.ts --bundle --metafile=meta.json ...\n` +
          `and move whatever constant or type is being reached for into a LEAF ` +
          `module -- src/api-tiers.ts and src/chain-firehose-topics.ts are the ` +
          `two that already exist for this reason.`,
      );
    });
  }

  test("first-party source stays well under what broke it", () => {
    // A backstop for an edge nobody thought to name above. MEASURED rather than
    // guessed, because the first draft of this threshold was a guess and it was
    // wrong by a factor of three: the five named modules are ~1.7 MB on their
    // own, but their transitive closure was 5.0 MB.
    //
    //   before the fix   8328 KiB of first-party source
    //   after            3280 KiB
    //
    // The graph measured 4,496 KiB in 2026-08 after ordinary feature growth;
    // Indexed chain windows (#12281) add 16,140 source bytes: the graph is
    // 4,755,632 bytes. Extracting capture-floor constants also removes an
    // eager ingestion dependency, so the compiled bundle grows only 300 bytes
    // (101 gzip bytes) from main. Keep a narrow source-growth backstop; the
    // named checks still reject every module from the original regression.
    // Native account-history folds add the packed-feed reader graph (28,801
    // source bytes versus the qualified module-analytics base). esbuild emits
    // only 1,695 additional bytes / 300 gzip bytes; no router, ingestion cron,
    // GraphQL or MCP module enters this graph. Keep the named boundaries above.
    // The separately owned retained-block reader/receiver adds 12,873 source
    // bytes, 7,852 minified bytes and 2,106 gzip bytes over 3b7c504a1. Its
    // source graph is 4,806,255 bytes; none of the forbidden imports changes.
    // Receipt-guarded usage flushes bring the measured graph to 4,819,172
    // bytes. Their leaf helper adds no router, ingestion, GraphQL or MCP
    // dependency; the named boundaries remain mandatory above.
    // The native neuron receipt adds 5,165 source bytes to that measured
    // graph (4,824,337 total), without adding any forbidden module.
    // Explicit retained-store selection adds 2,647 source bytes (4,826,984
    // total). The PostgreSQL implementation remains outside this Worker graph.
    // Explicit Root basket selection measures 4,830,140 source bytes versus
    // 4,829,554 on main (f6f4b681), with 571 minified / 182 gzip bytes added.
    // Its PostgreSQL adapter and process pool remain outside this Worker.
    // The combined subnet-status, archive-selection and auth-control helpers
    // measure 4,837,225 source bytes on d69e34e2 versus 4,832,833 on 8a8ce69b:
    // +4,392 source / 950 minified / 261 gzip bytes. All forbidden native
    // implementations remain absent. Keep only 4,775 source bytes of margin.
    // Daily history plus native metric selection measures 4,842,603 source
    // bytes: metrics adds 2,610 source / 972 minified / 181 gzip bytes over
    // the qualified daily-history head 4cdeb932. Native decoders and PostgreSQL
    // adapters remain forbidden; keep 2,397 source bytes of margin.
    // Complete account-family selection adds 4,932 source / 1,398 minified /
    // 412 gzip bytes over dbc5eaee, for 4,847,535 source bytes total. Only its
    // selectors enter the Worker; all PostgreSQL implementations stay absent.
    // Keep 465 source bytes of margin for this independently measured change.
    // Native aggregate selection adds 751 source bytes over 4585f5f9, to
    // 4,848,286. The minified size is unchanged and gzip is 2 bytes smaller;
    // the native implementation remains absent. Keep 1,714 source bytes spare.
    // Native capture selection adds 1,803 source / 396 minified / 186 gzip
    // bytes over f5ce2286, for 4,850,089 source bytes. Its PostgreSQL writer
    // and SQLite codec remain absent. Keep 1,911 source bytes of margin.
    // Native live selectors add 1,169 source / 371 minified / 96 gzip bytes
    // on the aggregate-only base. Their codec and adapters stay outside the
    // Worker graph; preserve the existing source cap after composition.
    // Native summary selection adds 1,807 source / 512 minified / 129 gzip
    // bytes over af34dc12, totaling 4,853,065 source bytes. Its PostgreSQL
    // adapter and pinned codec remain absent; keep 1,935 bytes of margin.
    // Native canonical-view selection adds 4,984 source / 2,271 minified /
    // 515 gzip bytes over 728e0f12, for 4,858,423 source bytes. The native
    // PostgreSQL adapter and SQLite decoder remain outside this graph.
    // Native producer selection adds 5,132 source / 1,599 minified / 318 gzip
    // bytes over 4de15dcf, totaling 4,863,555 source bytes. Its PostgreSQL
    // factory and all existing forbidden implementations stay out of this
    // graph; retain 1,445 source bytes of margin for this measured change.
    // Initial native relational qualification added 3,760 source / 1,303 minified /
    // 526 gzip bytes over decb73ba, for 4,867,315 source bytes. The native
    // implementations remain excluded; only the bounded SQL selector joins.
    // Native daily-view dispatch adds 7,542 source / 2,689 minified / 650 gzip
    // bytes over 704ed13a, for 4,875,014 source bytes. PostgreSQL daily view
    // implementation and the SQLite codec remain excluded from this graph.
    // Native enrichment dispatch adds 8,668 source / 2,944 minified / 717 gzip
    // bytes over a1bccf61, for 4,884,654 source bytes. The PostgreSQL
    // enrichment implementation remains outside this graph.
    // Native subnet economics dispatch adds 6,428 source / 2,209 minified /
    // 479 gzip bytes over 1f53f990, for 4,891,082 source bytes. The native
    // joined reader and SQLite decoder remain excluded from this graph.
    // Native validator history selection adds 2,183 source / 825 minified /
    // 151 gzip bytes over d2db7911, for 4,893,265 source bytes. The paged
    // PostgreSQL reader and its scalar codec remain excluded from this graph.
    // Native table-export selection adds 953 source / 386 minified / 63 gzip
    // bytes over 347bc45a, for 4,894,218 source bytes. The PostgreSQL exporter
    // and pinned decoder remain outside the Worker graph.
    // The mechanism (mechid) dimension (#13162) adds 5,628 source bytes over
    // a1263f71, for 4,899,846: the shared scope stamp (mechanism-scope.ts),
    // the subnet-mechanisms builders and store selector, and the grown neuron
    // schema prose. The PostgreSQL mechanisms store (pg-subnet-mechanisms.ts)
    // and every previously forbidden native implementation remain outside this
    // graph; keep 2,154 source bytes of margin for this measured change.
    // The stake-v2 serving slices (#13163) add 4,551 source bytes over
    // 59bff494, for 4,904,397: the subnet-alpha-dividends and account-locks
    // builders and store selectors plus their route/tool prose. The
    // PostgreSQL stores (pg-subnet-alpha-dividends.ts, pg-stake-locks.ts)
    // stay outside the graph; keep 2,603 source bytes of margin.
    // The basket serving slice (#13163) adds 6,091 source bytes over
    // 2c2c18ca, for 4,910,488: the validator-baskets builders and loaders
    // plus their route/tool prose. root-basket-pg.ts stays forbidden above,
    // and the capture-write module (node:crypto) stays out -- the fund cap
    // is restated as a pinned literal for exactly that reason. Keep 2,512
    // source bytes of margin.
    // The root-claim basket-claim era (#13163) adds 1,767 source bytes over
    // 28a9c277, for 4,912,255: the basket_claims block in
    // account-root-claim.ts, the kind-filtered hot-tier read, and the grown
    // route/tool prose. Nothing new enters the graph -- both modules were
    // already in it; keep 2,745 source bytes of margin.
    // The Gamma serving slice (#13164) adds 10,707 source bytes over
    // 4707fa14, for 4,922,962: the subnet-gamma / gamma-deposits /
    // subnet-services builders and store selectors plus their route/tool
    // prose. The PostgreSQL stores (pg-subnet-gamma.ts,
    // pg-gamma-deposits.ts, pg-subnet-services.ts) stay outside the graph;
    // keep 2,538 source bytes of margin.
    // The on-chain TAO/USD oracle (#13164) adds 1,397 source bytes over
    // e635a993, for 4,924,359: the tao-usd-oracle builder and store selector
    // plus the grown tao-usd route/tool prose. pg-tao-usd-oracle.ts stays
    // outside the graph; keep 2,641 source bytes of margin.
    // The Swap/AlphaAssets serving slice (#13165) adds 4,689 source bytes
    // over 803e22b7, for 4,929,048: the subnet-swap / subnet-alpha-assets
    // builders and store selectors plus their route/tool prose. The
    // PostgreSQL stores (pg-subnet-swap.ts, pg-subnet-alpha-assets.ts) stay
    // outside the graph; keep 2,452 source bytes of margin.
    // The LimitOrders serving slice (#13165) adds 2,999 source bytes over
    // 85172bfa, for 4,932,047: the subnet-limit-orders builder and store
    // selector plus their route/tool prose. pg-subnet-limit-orders.ts stays
    // outside the graph; keep 2,453 source bytes of margin.
    // The identity-v2 labelling slice (#13166) adds 1,501 source bytes over
    // c5e4ecc9, for 4,934,674: the storage-version helper and its emission in
    // the identity builders plus the grown identity schema prose. Nothing new
    // enters the graph -- both identity modules were already in it; keep
    // 2,526 source bytes of margin.
    // The coldkey-swap serving slice (#13166) adds 5,677 source bytes over
    // 8c9ad938, for 4,940,351: the coldkey-swaps builders and store selector
    // plus their route/tool prose. The PostgreSQL store (pg-coldkey-swaps.ts)
    // stays outside the graph; keep 2,649 source bytes of margin.
    // The account-plane serving slice (#13166) adds 6,155 source bytes over
    // 91bd43f1, for 4,946,506: the proxies/multisigs/child-key-detail
    // builders and store selectors plus their route/tool prose. The
    // PostgreSQL stores (pg-proxies.ts, pg-multisigs.ts, pg-child-keys.ts)
    // stay outside the graph; keep 2,494 source bytes of margin.
    // The #13040 interim slice adds 2,541 source bytes over 13a6dcd2a, for
    // 4,949,047: the withAccountKeysSql refusal seam and its contract prose,
    // and account-kind scoping on the four cross-kind reads (#11573). Nothing
    // new enters the graph; keep 2,553 source bytes of margin.
    // The #13019 slice-2 consumers add 9,324 source bytes over 7d741a901, for
    // 4,958,709. TWO MODULES ENTER THE GRAPH, which the named checks above
    // confirm are the only ones: src/axon-transition-pg.ts (5,004) and
    // src/axon-transition-store.ts (1,870). Unlike the pg-* stores in the
    // entries above, the axon family's dialect SQL builders are imported
    // DIRECTLY by their consumers rather than reached through a binding --
    // src/axon-transition-d1.ts (3,909) has always been in this graph for the
    // same reason, because the consumers compose the sequence from the shared
    // definition instead of asking a store to answer the question. The
    // remaining 2,450 bytes are the watchdog's and loader's own native arms
    // and prose. Keep 2,491 source bytes of margin.
    // The #9792 anchored-window repair adds 2,580 source bytes over
    // a6b3f7a6c, for 4,961,289: readAnchoredWindow and its reasoning in
    // src/iso-date-window.ts, which FOUR readers now share -- the three that
    // still carried the SQLite-only `date(MAX(snapshot_date), ?)`, plus
    // workers/data-api.ts's neuronDailyWindowBounds, which had reached the
    // same answer by a second copy of the algorithm and now delegates. That
    // delegation is why the net is under half the helper's own size: the
    // worker sheds four hand-spelled statements and the three readers shed
    // their bounds SQL, against which the helper carries one extra branch so a
    // non-ISO anchor keeps the whole range (the parity
    // tests/pg-neuron-daily-view.pg18.ts asserts). Nothing new enters the
    // graph; all five modules were already in it.
    // THE CEILING THEN TIGHTENS, because the next change deletes rather than
    // adds: retiring the four unreachable neuron_daily loaders (#13019 slice
    // 3 -- nothing called them, the api Worker proxies to data-api and says so
    // at workers/request-handlers/entities.ts:3047) takes 6,769 source bytes
    // OUT, for 4,954,520. A ratchet that only ever rises stops measuring
    // anything, so a deletion lowers it: 2,480 source bytes of margin, below
    // where this slice started.
    // The PostgreSQL-untypable text key gains one owner, +1,164 source bytes
    // over e38f3c723, for 4,957,734. Four native read paths each carried their
    // own copy of the detection (`/\0|[\uD800-\uDFFF]/u`, three of them
    // naming the result `exceptional`) and two carried their own copy of the
    // protocol that follows from it -- bind `bytea`, compare through
    // `convert_to(column,'UTF8')`. src/pg-sql.ts now owns both; the four sites
    // shed their copies, which is why the net is under a third of what the
    // helpers and their comment weigh.
    //
    // This one RISES, where #13240's retirement lowered it, and the trade is
    // worth naming: the alternative to the comment is deleting the knowledge
    // to save bytes, which is how four undocumented copies happened. A
    // contract about data PostgreSQL cannot store is the wrong place to
    // economise. Keep 2,512 source bytes of margin.
    // The chain core's shadow write (ADR 0029 phase 1, #13287) rises it again,
    // +1,212 source bytes in src/chain-detail-neon-write.ts, for 4,961,481:
    // the mirror both of the lane's writers come through also writes each
    // stored batch into the typed chain tables. Its writer is a type-only
    // import there (the state bindings build it), so nothing new enters the
    // graph. Same 2,512 bytes of margin.
    // The block-detail hot tier reads the chain core (ADR 0029 phase 1b,
    // #13287): +14,975 source bytes, for 4,976,456 -- every statement in
    // src/chain-core-detail.ts gains its chain-core twin, kept with its
    // documentation in src/chain-core-read.ts (CHAIN_CORE_DETAIL: the views,
    // the coverage window, the account index's two ordered scans), which holds
    // no dependency of its own and enters the graph with it. Same 2,512 bytes
    // of margin.
    // The block reads route past an unanswerable retained copy (ADR 0029
    // phase 1b): +2,608 source bytes, for 4,979,129 -- resolveReadBlocksSeam
    // and its documentation in src/blocks-seam.ts (+2,444), whose chain-core
    // coverage query is already in the graph through src/chain-core-read.ts,
    // and the hot tier's note that it routes on it (+164). Same 2,512 bytes
    // of margin.
    // The emission split family (MET-7365, runtime spec 497): +4,786 source
    // bytes, for 4,983,915, all of it declarations -- the two routes' and
    // artifacts' contract entries and their mainnet-only listing in
    // src/contracts.ts (+3,446), the no-query listing in
    // schemas-src/route-queries.ts (+397), the path patterns in
    // workers/config.ts (+362), the two computed-tier patterns in
    // src/artifact-storage.ts (+354) and the parts pattern's sample in
    // src/openapi-sample.ts (+227). The store, the builders and the capture
    // stay out of data-api's graph. Same 2,512 bytes of margin.
    // The commitments family (MET-7365, runtime spec 497): +5,112 source
    // bytes, for 4,989,027, all of it declarations -- the two routes' and
    // artifacts' contract entries and their mainnet-only listing in
    // src/contracts.ts (+3,087), the page query and the no-query listing in
    // schemas-src/route-queries.ts (+699), the page bounds in
    // src/route-limits.ts (+508), the path patterns in workers/config.ts
    // (+509) and the two computed-tier patterns in src/artifact-storage.ts
    // (+309). The bounds live in route-limits.ts so the store seam stays out
    // of the graph with the store, the builders and the capture. Same 2,512
    // bytes of margin.
    // Each day's own split since runtime 497 (MET-7385): +13,366 source bytes,
    // for 5,002,393 -- the per-day split resolver and its measured rationale
    // in src/emission-split.ts, owner capture reading it, the two route
    // schemas' new fields, the store seam src/subnet-emission-store.ts the
    // handlers now read the splits through, and the handlers' store reads in
    // workers/data-api.ts. The store's Postgres code stays out of the graph.
    // Same 2,512 bytes of margin.
    // The account routes read the chain core's window past an unanswerable
    // retained copy (ADR 0029 phase 1b): +6,492 source bytes, for 5,011,025
    // -- loadChainCoreAccountFeed and its documentation in
    // src/chain-core-account-feed.ts (+5,792), the fallback that calls it in
    // src/indexed-account-feeds.ts (+367) and the account-events coverage
    // statement in src/chain-core-read.ts (+333). Main had reached 5,004,533
    // before this, 2,140 past the last total here and inside its margin.
    // Same 2,512 bytes of margin.
    // Wallet sign-in on the OAuth authorization server: +8,958 source bytes,
    // for 5,019,983 -- the rpc_accounts upsert and tier routes in
    // workers/data-api.ts (+4,260), the `oauth` challenge purpose bound to a
    // consent request in src/wallet-auth.ts (+3,663), the account-kind reading
    // in src/account-kind.ts (+813) and the kind-aware OAuth identity in
    // workers/tiered-rate-limit.ts (+222). Same 2,512 bytes of margin.
    // API keys and wallet sessions on the producer identity plane: +17,756
    // source bytes, for 5,037,739 -- the plane's key and session statements
    // and their documentation in src/identity-plane.ts (+10,280), the key
    // routes that read it in workers/data-api.ts (+6,358), the plane's
    // verification path in src/unkey-client.ts (+662) and its header in
    // src/api-key-validation.ts (+456). Same 2,512 bytes of margin.
    // A plane key draws from its plane account's bucket: +1,447 source bytes,
    // for 5,039,186 -- the plane account carried through verification in
    // src/api-key-validation.ts (+513), its UUID check in src/identity-plane.ts
    // (+357), the plane bucket in workers/tiered-rate-limit.ts (+372) and the
    // verify answer naming it in workers/data-api.ts (+205). The fullnode gate
    // that keys by it stays outside the graph. Same 2,512 bytes of margin.
    // Account feeds answer from the chain core's window: +3,589 source bytes,
    // for 5,042,775 -- the window rule (a short page reaching below the floor
    // answered and labelled, a windowed aggregate judged by its time) in
    // src/chain-core-account-feed.ts (+1,605), its request counter in
    // src/chain-core-window.ts (+845), and the producer's resume route naming
    // the core's window in workers/data-api.ts (+1,139). Same 2,512 bytes of
    // margin.
    // The producer's state-family snapshots: +10,058 source bytes over the
    // bound above -- the sync route in src/state-snapshot-sync.ts (+4,042),
    // its contract in schemas-src/state-snapshot.ts (+4,149), the store seam
    // in src/state-snapshot-store.ts (+1,460) and its dispatch in
    // workers/data-api.ts (+407). The PostgreSQL writer stays outside the
    // graph. The margin is the one the entry above left.
    // The swap and alpha-assets state families: +961 source bytes over the
    // bound above, their two snapshot schemas in schemas-src/state-snapshot.ts.
    // Same margin.
    // The archive tier (ADR 0030) and the share-fraction cast: the producer's
    // archive route in src/archive-history-sync.ts, the partition spool in
    // src/archive-history-spool.ts, the sealer in src/archive-history-sealer.ts
    // and the history origin in src/archive-history-origin.ts, measured at
    // 5,126,108 bytes in all with the archive spool's backpressure; the bound
    // keeps the 2,512-byte margin.
    // The archive growing upward and its selection queue's repair (the first
    // queued segment that joins is taken, a held one leaves, a lost seal is
    // queued again from its own files): 5,137,938 bytes. Same margin.
    // A gzip sync body (src/chain-detail-sync-body.ts decodes it under the
    // same text bound, and both chain-detail routes refuse another encoding
    // with 415), with the archive's busy-block parts, the account feeds' and
    // the extrinsic feed's chain-core window answers before it: 5,141,390
    // bytes. Same margin.
    // The archive's account index builder (src/archive-account-feed.ts and
    // the spool's spill and build, off until ARCHIVE_ACCOUNT_FEEDS is "on"):
    // 5,161,603 bytes. Same margin.
    // Its Bloom groups and index (src/archive-account-index.ts and its schema
    // in schemas-src/artifacts/archive-account-index.ts), with the feed seal's
    // schema: 5,171,599 bytes. Same margin.
    // Its backfill (a sealed partition without a whole feed respilled from
    // its published parts, a slice at a time, behind the spool's disk bound)
    // and the build's cut and row-ordinal checks: 5,178,252 bytes. Same margin.
    // The account readers through the archive's index, with the chain core's
    // rows above it (src/archive-account-feeds.ts), the bytes a feed build or
    // a selection stages in their log lines, and a backfill that skips a
    // partition it cannot respill: 5,194,643 bytes. Same margin.
    // ADR 0032's account postings replace the feed builder and its spills
    // (src/archive-account-postings.ts, with the reader rewritten over the
    // archive's own Parquet): 5,191,106 bytes. Same margin.
    // Its row-group read-ahead, and the account summary's capped window
    // until the postings reach genesis (src/account-feeds-cold-tier.ts):
    // 5,193,699 bytes. Same margin.
    // Postings v2's (side, kind) and (kind, subnet) tokens, and the reader's
    // partition read-ahead, shard cache and parallel lifetime fold:
    // 5,198,133 bytes. Same margin.
    // Row-group reads pipelined across partition boundaries: 5,198,638 bytes.
    // Same margin.
    // Wider read-ahead and a 64 MiB cache of decoded row groups: 5,199,981
    // bytes. Same margin.
    // Account reads ask the chain core first and the archive only below its
    // floor, with the core's grouped totals, and the chain-activity
    // aggregate names its tier, with the core's account reads through its
    // indexes and the archive's own seam for what the core cannot answer:
    // 5,213,295 bytes. Same margin.
    // The chain core's extrinsic feed chooses its page on the base table's
    // signer and call indexes, and a short page inside its window answers
    // whole: 5,219,520 bytes. Same margin.
    // Its signer and calls are ids read once, one walk to the page, and every
    // core read is timed: 5,224,200 bytes. Same margin.
    // A signer's page from its own keys, a call's from its spans and a hash
    // from its keys (migration 0064): 5,231,522 bytes. Same margin.
    // API keys in the application's own database (src/account-api-keys.ts
    // and its PostgreSQL store, migration 0066): the native key routes, and
    // the verify route's plane-then-Unkey order with its refusal reasons:
    // 5,249,438 bytes. Same margin.
    // The chain core's header repair route and a block's header fields
    // (migration 0067): 5,259,365 bytes. Same margin.
    // An account's events through its spans and a hotkey's days from the
    // rollup (migration 0068): 5,281,823 bytes. Same margin.
    // One prune key's group over the queue's message cap sent whole and
    // compressed, and the consumer's bound for a single key's message:
    // 5,285,999 bytes. Same margin.
    // The chain core is the chain-detail write's verdict, a backfilled batch
    // writes only the core, and coverage finds the run held below a closed
    // gap: 5,292,354 bytes. Same margin.
    // A block too large for one request posted in parts, claimed by its last
    // part: 5,298,867 bytes. Same margin.
    // The state-sync route for the producer's state passes (ADR 0029 phases
    // 2 and 3, migration 0070): its contract in schemas-src/state-sync.ts
    // (+11,309), the route in src/state-sync-route.ts (+4,485), the store
    // seam in src/state-sync-store.ts (+2,238) and its dispatch in
    // workers/data-api.ts. The PostgreSQL writer (src/db/state-sync.ts)
    // stays outside the graph: 5,311,551 bytes. Same margin.
    // The market tables (ADR 0029 phase 4, migration 0074): +2,064 source
    // bytes, for 5,313,615 -- the store seam src/market-store.ts (+1,514),
    // whose PostgreSQL stores stay outside the graph, and the index tick's
    // typed write beside its app row in workers/data-api.ts (+550). Same
    // margin.
    // The producer's archive samples (migration 0078): +8,266 source bytes
    // -- the market-sync route in src/market-sync.ts (+4,035), its contract
    // in schemas-src/market-sync.ts (+3,711), the store seam's new methods in
    // src/market-store.ts (+128) and its dispatch in workers/data-api.ts
    // (+392). The PostgreSQL writer stays outside the graph. Same margin.
    // ADR 0029 phase 6 (migrations 0082-0084): users, usage, quotas and
    // blocks through the typed account store and the tier vocabulary check,
    // with the alert, push, RPC-usage, webhook and OAuth stores' dispatch:
    // +7,663 source bytes over main (measured 5,321,393 there, 5,329,056
    // here). Same margin.
    // The snapshot sync's typed day rows (migration 0085): +6,071 source
    // bytes in src/observations-neon.ts, whose writes go through the store
    // it is handed, so no new module enters the graph: 5,335,127 bytes. Same
    // margin.
    // The TAO/USD index ready for its view (market.tao_usd): the tick's
    // legacy write skips once the app name is a view, the emission-split
    // route's USD days read through the index's own store, and the freshness
    // sweep reads the market store's tables from it: +3,278 source bytes in
    // workers/data-api.ts, src/read-store.ts and
    // src/table-freshness-watchdog.ts, no new module: 5,338,405 bytes. Same
    // margin.
    // The axon watchdog and removals over the metagraph state: the state
    // readings in src/axon-transition-pg.ts and the loader's SS58/hex
    // conversion in src/axon-removals-loader.ts, +4,300 source bytes over
    // main (measured 5,340,780 there, 5,345,080 here). Same margin.
    // The runtime's own answers at the finalized head (the swap quote, the
    // stake fee, an account's baskets and a validator's live basket): four
    // routes' registry entries in src/contracts.ts, workers/config.ts,
    // src/artifact-storage.ts and their query schemas in
    // schemas-src/route-queries.ts, which holds the swap directions itself so
    // the route's artifact schemas stay out: +9,823 source bytes, no new
    // module (measured 5,346,027 on main, 5,355,850 here). Same margin.
    // The relations (ADR 0029 phase 5, migration 0095): about +10,300 source
    // bytes over main -- the relation, identity, EVM and
    // storage snapshot schemas in schemas-src/state-snapshot.ts, and the two
    // routes' declarations (route and artifact entries, mainnet-only listing
    // and summaries in src/contracts.ts, query schemas in
    // schemas-src/route-queries.ts, the cursor builder in
    // schemas-src/query-params.ts, path patterns in workers/config.ts, page
    // bounds in src/route-limits.ts, the family vocabulary in
    // schemas-src/query-enums.ts, computed-tier patterns in
    // src/artifact-storage.ts). The artifact schemas, the store, its reads and
    // the builders stay out of the graph. Same margin.
    // The identity routes read the state schema first (ADR 0029 phase 5):
    // about +13,000 source bytes over the relations -- the identity state
    // store's contract and loaders in src/account-identity-state.ts, the key
    // codec in src/state-account-keys.ts, the read before the relational tier
    // in workers/data-api.ts and the join's note in src/account-identity.ts.
    // The PostgreSQL store (src/pg-account-identity.ts) stays out, and is
    // named above. Same margin.
    // /validators' memberships read once per freshness window: the memo's
    // stale-while-revalidate window in src/coalesced-read-memo.ts, the shared
    // read in workers/data-api.ts and the declared window's constant in
    // src/contract-constants.ts, about +5,100 source bytes over main and no
    // new module. Same margin.
    // Each account's day totals (migration 0093): the rollup's reader in
    // src/chain-core-account-rollups.ts and the account feed's read of it
    // first in src/chain-core-account-feed.ts and src/indexed-account-feeds.ts,
    // about +16,200 source bytes over main. Same margin.
    // table-freshness reads a native store's own relations (the document
    // families' stamps and account_api_keys): +3,252 source bytes in
    // src/table-freshness-watchdog.ts, no new module (measured 5,366,456 with
    // an earlier +5,163 draft, so 5,364,545 on its own base). Same margin.
    // Axon removals start each subnet's state readings at its last epoch
    // day before the window, bounded where they are made: +3,448 source
    // bytes in
    // src/axon-removals-loader.ts and src/axon-transition-pg.ts, no new
    // module. Same margin.
    // A usage rollup the pool refuses twice is dropped by name: +1,010 source
    // bytes in workers/data-api.ts. The retry is the store's
    // (src/account-usage-pg.ts) and the caller scope the pool's
    // (src/pg-caller.ts), both named above. Same margin.
    // The chain-detail sync POST's speed bump moves into the data role, after
    // the route's secret: +3,659 source bytes, src/chain-detail-sync-limits.ts
    // (+2,101, one new module with no imports) and the limiter in
    // workers/data-api.ts (+1,558). The ceiling rises by the same 3,659.
    // The metagraph and neuron reads serve each mechanism's own rows
    // (#13162): +6,642 source bytes across workers/data-api.ts (+1,868),
    // src/metagraph-neurons.ts (+1,283), src/neuron-snapshot-store.ts (+688)
    // and the subnet-metagraph, state-sync, query-param and route-query
    // schemas (+2,803). src/mechanism-scope.ts and the mechanism registry
    // stay out: the forwarded scope's ceiling is read from
    // src/metagraph-neurons.ts. The ceiling rises by the same 6,642.
    // The archive tier retires (ADR 0033): its sync route, spool, sealer,
    // history origin, account index, postings and feed readers, their two
    // artifact schemas, and the chain core's totals and tail that only the
    // archive's account reads called: -146,533 source bytes. The ceiling
    // falls by the same 146,533.
    // The state families gain a walk of older blocks (#14437): +22,096 source
    // bytes, its wire contract in schemas-src/state-history.ts (+16,812, one
    // new module, half of it the contract's own description), the route that
    // parses it in src/state-sync-route.ts (+3,290), the receipts it answers
    // in src/state-sync-store.ts (+2,068) and 74 fewer in workers/data-api.ts.
    // The writer (src/db/state-history.ts) stays out, behind the store. The
    // ceiling rises by the same 22,096.
    // A filtered chain-events page resolves its event kinds to ids before it
    // reads them (#14468): +2,470 source bytes, the two statements in
    // src/chain-core-read.ts (+1,667) and their caller in
    // src/chain-core-detail.ts (+803), no new module. The ceiling rises by the
    // same 2,470.
    // A moved lending position names its accounts (#14471): +464 source bytes
    // in src/chain-event-args.ts, no new module. The ceiling rises by the same
    // 464.
    // The subnet screener (#14423): its names and bounds in
    // src/subnet-screen-limits.ts (+2,499, one new module with no imports of
    // its own) and the route's declarations in src/contracts.ts,
    // schemas-src/route-queries.ts, src/csv-route-examples.ts and
    // src/artifact-storage.ts, with the risk helper it shares in
    // src/alpha-pool-performance.ts (+4,224). The screen, its reads and its
    // handler stay out, and are named above. The ceiling rises by the same
    // 6,723.
    // The emission recipients route (#14457): its windows and part names in
    // src/emission-recipients-store.ts (+4,125, one new module with no
    // imports), its declarations in src/contracts.ts (+2,512),
    // schemas-src/route-queries.ts, workers/config.ts, src/artifact-storage.ts
    // and src/route-cost-weights.ts (+628), and the miner count in
    // src/emission-split.ts (+257). The builder, its reads and its handler stay
    // out, and are named above. The ceiling rises by the same 7,522.
    // The runtime timeline (#14439): +3,774 source bytes, the route's
    // declarations in src/contracts.ts (+1,799), schemas-src/route-queries.ts,
    // src/artifact-storage.ts, workers/config.ts and schemas-src/shared.ts
    // (+491), and the internal metadata route: its lookup in
    // src/runtime-metadata-receiver.ts (+1,154, one new module) and its
    // dispatch in workers/data-api.ts (+330). The receiver, its decoder and
    // its store stay out, and are named above. The ceiling rises by the same
    // 3,774.
    // The account-event alerts' claim (#14510): +24,600 source bytes. Four new
    // modules: src/alert-events.ts (+11,411), src/alert-event-store.ts
    // (+1,948), schemas-src/alert-event-wire.ts (+1,950), and
    // src/unindexed-event-kinds.ts (+4,811), which says which kinds an alert
    // may not take. The rest is the route in workers/data-api.ts (+2,458), its
    // query in src/alert-state-pg.ts (+952), src/alert-triggers.ts (+695) and
    // src/chain-firehose-topics.ts (+375). The claim's own SQL
    // (src/db/state-alert-events.ts) stays out, behind the store. The ceiling
    // rises by the same 24,600.
    // Each live answer names its own source (#14514): +2,508 source bytes, the
    // names in src/field-provenance.ts, one at each call in
    // workers/request-handlers/analytics.ts and analytics-routes.ts, and their
    // description in schemas-src/envelope.ts. No new module. The ceiling rises
    // by the same 2,508.
    // No yearly yield that is mostly compounding (#14516): +4,633 source bytes.
    // The rule and its evidence are in src/stake-capital-store.ts (+1,976) and
    // schemas-src/stake-capital.ts (+1,442). The rest carries them in
    // src/account-portfolio.ts, src/metagraph-neurons.ts and
    // src/validator-operator-directory.ts with its schema. No new module. The
    // ceiling rises by the same 4,633.
    // The EVM receipt repair route: +8,302 source bytes, the parser and
    // answers of src/chain-core-evm-receipts.ts (+7,169) and its handler in
    // workers/data-api.ts (+1,133). Its SQL is the store's, outside this
    // graph. The ceiling rises by the same 8,302.
    // The route for call arguments too long for their row (#14536): +1,337
    // source bytes, its lookup in src/chain-blobs-receiver.ts (+1,047, one new
    // module) and its dispatch in workers/data-api.ts (+290). The receiver and
    // its store stay out, and are named above. The ceiling rises by the same
    // 1,337.
    // An older epoch's bonds whole, and the rule a refused body failed
    // (#14540): +1,914 source bytes, in schemas-src/state-sync.ts (+912),
    // schemas-src/state-history.ts (+719) and src/state-sync-route.ts (+283).
    // No new module. The ceiling rises by the same 1,914.
    // The contract-state history family: its wire contract in
    // schemas-src/state-history.ts, which the data-api route parses. The
    // writer in src/db/state-history.ts stays out, behind the store. Measured
    // at 5,358,021 first-party bytes, so the ceiling rises to 5,358,022.
    // One capacity refusal for the pool and the internal call slots (#14572):
    // +191 source bytes, src/pg-admission.ts (+389) less what it replaces in
    // workers/data-api.ts (-198). No new module; the refusal log stays out, in
    // src/refusal-log.ts. The proxied routes share the read path's check for
    // it, +307 in workers/data-api-tier.ts. That makes 5,358,508, so the
    // ceiling is 5,358,509.
    // The block a balance was read at (#14596): +44 source bytes, the route's
    // description in src/contracts.ts. Its loader and schema are outside this
    // graph. That makes 5,358,552, so the ceiling is 5,358,553.
    // Refusing an alert that nothing watches (#14590): +687 source bytes, the
    // two checks and their answers in workers/data-api.ts. No new module. The
    // ceiling rises by the same 687.
    // How far the emission changes feed has observed (#14602): +936 source
    // bytes. The four fields' schema and descriptions in
    // schemas-src/routes/emission-gate-changes.ts, the one loader the three
    // surfaces share in src/emission-gate-changes.ts, and the marks read in
    // src/db/state-census-reads.ts. No new module. That makes 5,360,175, so
    // the ceiling is 5,360,176.
    // Several accounts' balances at one block (#14604): +2,348 source bytes.
    // The route, its artifact and its summary in src/contracts.ts, the route
    // query in schemas-src/route-queries.ts, the loader and the list parser in
    // src/account-balance.ts, the store's one statement in
    // src/db/state-balance-days.ts and the cap in src/route-limits.ts. No new
    // module in this graph. That makes 5,362,523, so the ceiling is 5,362,524.
    // The stored subnet settings and the network limits (#14612), over the
    // insider score text that left (#14610): +144 source bytes, all of it the
    // two summaries in src/contracts.ts. No new module in this graph. That
    // makes 5,362,667, so the ceiling is 5,362,668.
    // The holds, freezes and pending proxy calls of an account (#14614): +402
    // source bytes, all of it the two summaries in src/contracts.ts. No new
    // module in this graph. That makes 5,363,069, so the ceiling is 5,363,070.
    // The collateral miners hold on a subnet (#14616): +1,913 source bytes.
    // The route, its artifact and its summary in src/contracts.ts, the route
    // query in schemas-src/route-queries.ts, the artifact path in
    // src/artifact-storage.ts and the cache class in workers/config.ts. No new
    // module in this graph. That makes 5,364,982, so the ceiling is 5,364,983.
    // The weight commits the chain holds for a subnet (#14618): +2,023 source
    // bytes. The route, its artifact and its summary in src/contracts.ts, the
    // route query in schemas-src/route-queries.ts, the artifact path in
    // src/artifact-storage.ts and the path pattern in workers/config.ts. No new
    // module in this graph. That makes 5,367,005, so the ceiling is 5,367,006.
    const firstParty = Object.entries(graph)
      .filter(([k]) => /^(src|workers|schemas-src|generated)\//.test(k))
      .reduce((sum, [, v]) => sum + v.bytes, 0);
    assert.ok(
      firstParty < 5_367_006,
      `first-party source in data-api's bundle is ${firstParty} bytes; ` +
        `something large was re-imported. See the named checks above.`,
    );
  });
});

test("websocket worker bundles without Node compatibility", () => {
  const graph = inputs("workers/wss-lb.ts", true);
  assert.ok(graph["workers/wss-lb.ts"]);
});
