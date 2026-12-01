import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./lib.ts";

// Parsed fixture/JSON bodies scanned below are arbitrary, untrusted third-
// party content (captured API responses) -- read only to test against the
// regex patterns, never trusted for control flow. Mirrors the
// readJson/readArtifactJson precedent in lib.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

interface SafetyPattern {
  name: string;
  regex: RegExp;
  allow?: RegExp;
  soft?: boolean;
  scanFixtureBody?: boolean;
}

const targetRoots = [
  "README.md",
  "docs",
  "registry",
  "schemas",
  "public",
  "dist/metagraph-r2",
  ".github",
  "workers",
  "wrangler.wss-lb.jsonc",
  // scripts/ and deploy/ were unscanned until a real internal box hostname +
  // container-name leak shipped in deploy/README.md and two
  // scripts/backfill-*-postgres.mjs files (redacted by hand, PR #5064) -- CI
  // never had a chance to catch it. apps/indexer-rs specifically (not all of
  // apps/) joins them: the Rust indexer is the other place this class of leak
  // has occurred (an RPC-URL log line, PR #5091) and, like scripts/ and
  // deploy/, is small and homogeneous enough to vet for false positives in one
  // pass. apps/ui is deliberately NOT included here -- it's a large, fast-
  // moving React/TSX codebase where the existing soft-terminology heuristics
  // ("coldkey"/"hotkey" wording) produce many false positives never tuned for
  // that syntactic context (JSX text, TS type members); doing that properly is
  // its own follow-up, not a same-PR add-on. See SKIPPED_DIR_NAMES below for
  // why walking these roots wholesale doesn't also walk node_modules/target.
  "scripts",
  "deploy",
];

// Directory NAMES skipped anywhere they occur under a target root -- every one
// of these is gitignored (root .gitignore + apps/indexer-rs/.gitignore +
// apps/ui/.gitignore), so nothing under them is ever actually committed/shipped;
// skipping them is purely about not wasting a scan pass on a contributor's local
// node_modules/target build output (which can be gigabytes and would otherwise
// be read as UTF-8 text file-by-file). Needed once `apps` joined targetRoots
// above -- none of the pre-existing roots (workers/, docs/, registry/, ...) ever
// contain a dependency/build-artifact tree, so this was previously moot.
const SKIPPED_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  "target",
  "dist",
  "dist-ssr",
  ".output",
  ".vinxi",
  ".tanstack",
  ".nitro",
  ".wrangler",
  "coverage",
  "coverage-tmp",
  ".vite",
  "test-results",
  "playwright-report",
  "__pycache__",
  ".design-sync",
  ".ds-sync",
  "ds-bundle",
  ".idea",
  ".vscode",
]);

const patterns: SafetyPattern[] = [
  {
    name: "local absolute path",
    regex: /\/Users\/|\/home\/|C:\\Users\\/,
    // deploy/docker-compose.yml's --chain flag points at a path INSIDE the
    // third-party subtensor Docker image (/home/subtensor/chainspecs/...),
    // not a contributor's own machine -- verified against that image's
    // documented layout. Allowlisted by this one exact, known-safe path
    // rather than broadening /home/ generally, which stays a real signal for
    // an actual leaked developer home directory.
    allow: /\/home\/subtensor\//g,
  },
  { name: "private key marker", regex: /BEGIN [A-Z ]*PRIVATE KEY/ },
  // Covers every GitHub token prefix, not just the personal-access ghp_: gho_
  // (OAuth), ghu_ (user-to-server), ghs_ (server-to-server / App installation),
  // and ghr_ (refresh) are all real, leakable credentials in the same family.
  {
    name: "github token",
    regex: /(?:gh[opsur]|github_pat)_[A-Za-z0-9_]+/,
  },
  // GitLab personal access token: the routable `glpat-` prefix + 20+ URL-safe
  // base64 chars. The GitLab analog of the github-token rule above and an equally
  // leakable credential; its distinctive fixed prefix is matched by none of the
  // other token rules (the `sk-`/`xox`/`gh` prefixes never start `glpat-`).
  {
    name: "gitlab personal access token",
    regex: /glpat-[A-Za-z0-9_-]{20,}/,
  },
  // npm access token: the fixed `npm_` prefix + 36 base62 chars is the documented
  // format for automation / granular / publish tokens. A leaked npm token grants
  // publish rights to a package (a supply-chain risk) and its distinctive prefix is
  // matched by none of the other token rules above (`gh`/`glpat-`/`sk-`/`xox`).
  {
    name: "npm access token",
    regex: /npm_[A-Za-z0-9]{36}/,
  },
  { name: "openai-style token", regex: /sk-[A-Za-z0-9]{20,}/ },
  { name: "slack-style token", regex: /xox[baprs]-[A-Za-z0-9-]+/ },
  // AWS access key id: AKIA (long-term) / ASIA (temporary STS) + 16 upper-alnum.
  // The signed-URL rule below catches request params, but a bare access key id
  // pasted into a doc/config is the more common leak and went undetected.
  { name: "aws access key id", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    name: "signed object-storage URL parameter",
    regex:
      /[?&](?:X-Amz-(?:Credential|Signature|Security-Token)|X-Goog-(?:Credential|Signature|Security-Token|SignedHeaders|Expires)|X-Oss-(?:Credential|Signature))=/i,
  },
  // Google API key: the fixed "AIza" prefix + 35 URL-safe chars. A distinctive,
  // unambiguous format that a leaked Maps/Cloud key takes; none of the URL/token
  // rules above catch a bare key value.
  { name: "google api key", regex: /AIza[0-9A-Za-z_-]{35}/ },
  // Telegram bot token: an 8-10 digit bot id, a colon, then a 35-char secret
  // (e.g. 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw). This repo actively
  // builds api.telegram.org/bot${token}/sendMessage requests (src/alert-
  // delivery.ts), so a leaked token is a real credential; the colon-joined
  // id:secret shape is unambiguous and no URL/token rule above catches a bare
  // literal of it.
  { name: "telegram bot token", regex: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/ },
  // Discord webhook URL: a Discord webhook URL is itself a bearer credential —
  // anyone holding it can post to that channel. This repo builds them in
  // src/alert-delivery.ts's buildDiscordDeliveryRequest. The fixed
  // /api/webhooks/{id}/{token} path is distinctive; the generic private/token
  // rules do not flag a public discord.com URL.
  {
    name: "discord webhook url",
    regex: /https:\/\/discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/,
  },
  {
    name: "private or loopback URL",
    // Includes link-local 169.254.0.0/16 — the cloud-metadata endpoint
    // (169.254.169.254) is the canonical SSRF/credential-theft target and is
    // classified unsafe by lib.ts isUnsafeUrl, so a leaked URL to it must be
    // flagged alongside the RFC1918 ranges. Also includes 100.64.0.0/10 (RFC
    // 6598 CGNAT) — the range Tailscale assigns tailnet device IPs from; a
    // leaked ws://100.x.x.x:9944-style URL is exactly the shape our own
    // archive-box RPC address takes (see the no-Tailscale-info house rule).
    regex:
      /(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|10\.\d+\.\d+\.\d+|169\.254\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[0-1])\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)/i,
    // The standard local subtensor RPC endpoint is documented setup guidance for
    // the `local` network surface (llms.txt / setup docs), not a leaked internal
    // URL. Scoped to the exact well-known endpoint; any other loopback URL on the
    // same line is still flagged (allowlisted spans are stripped before testing).
    // Deliberately narrow, not "any 127.0.0.1 at any port/path": a userinfo-
    // smuggling bypass like ws://127.0.0.1:9944@10.0.0.1/private uses a fake
    // loopback-shaped prefix to hide the REAL host (10.0.0.1, after the `@`) --
    // "flags local subtensor allowlist prefix bypass attempts" below tests
    // exactly this, and a broader allow would silently defeat it. The second
    // literal is the exact fixture apps/indexer-rs/src/main.rs's own
    // redact_rpc_url test uses (PR #5091) -- allowlisted by its exact text for
    // the same reason, not a general loopback-with-path exemption.
    allow:
      /wss?:\/\/127\.0\.0\.1:9944(?![A-Za-z0-9._~:/?#\]@!$&'()*+,;=%-])|ws:\/\/127\.0\.0\.1:9944\/path\b/gi,
  },
  {
    name: "Tailscale device identity",
    // MagicDNS hostnames (*.ts.net) and the device-auth flow URL. Deliberately
    // does NOT hardcode the actual tailnet name (see the no-Tailscale-info
    // house rule) -- the .ts.net suffix alone is a durable, tailnet-agnostic
    // signal that doesn't need updating if the tailnet is ever renamed.
    regex: /\b[a-z0-9-]+\.ts\.net\b|login\.tailscale\.com\/a\//i,
  },
  {
    name: "internal box or container identifier",
    // The exact naming convention behind the real leak this rule was added for
    // (redacted by hand, PR #5064, before apps/scripts/deploy were even
    // scanned): bare-metal box hostnames shaped meta-<role>-NN-<region> (role:
    // indexer/archive/rpc) and their docker container names shaped
    // metagraphed-<service>-<postgres|redis>-<n>. Scoped to this specific
    // two-shape convention rather than a blanket "metagraphed-" ban, which
    // would trip on the project's own name throughout ordinary public prose.
    // (Deliberately not spelling out a literal matching example here -- this
    // file is exempted from the SOFT patterns below via isSelfReferential, but
    // this is a HARD pattern and stays active against its own source, same as
    // a real github-token example would.)
    regex:
      /\bmeta-(?:indexer|archive|rpc)-\d{2}-[a-z]{2}-[a-z]+\d?\b|\bmetagraphed-(?:indexer|registry)-(?:postgres|redis)-\d\b/i,
  },
  {
    name: "token-like assignment",
    // Optional multi-segment prefix (client_, db_, google_oauth_client_) before the
    // keyword group: a leading \b has no boundary after an underscore inside
    // client_secret, so bare secret/password miss the most common credential names.
    regex:
      /\b(?:[a-z0-9]+(?:[_-][a-z0-9]+)*_)?(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{16,}/i,
    // Two narrow, exact allowances (not a shape/range relaxation, unlike the
    // loopback-URL rule above): a `= process.env.NAME` RHS is a reference to
    // an env var's NAME, never a literal secret VALUE, and legitimately trips
    // this pattern's 16+-char alnum/dot charset whenever the var name itself
    // is long (scripts/lib.ts's `const secret = process.env.REGISTRY_SYNC_SECRET`).
    // The second is the exact literal fixture string apps/indexer-rs/src/main.rs's
    // own redact_rpc_url test uses to verify credential-bearing URLs get
    // scrubbed (PR #5091) -- an obviously-synthetic placeholder value, not a
    // real credential shape, allowlisted by its exact text rather than a
    // broader pattern so it can't accidentally cover a real one.
    allow: /=\s*process\.env\.|api_key=SECRET_TOKEN_123\b/gi,
  },
  // `soft` patterns are terminology heuristics (not actual secrets). They are
  // skipped for mirrored third-party OpenAPI specs, where wording like "seed
  // phrase" or "validator hotkey" is public API documentation the subnet
  // published — not data we are leaking. The hard secret patterns above still
  // apply to those files.
  //
  // Tolerates hyphen/underscore/no-separator compound forms (seed-phrase,
  // seedphrase, private_key, privateKey — the last via the case-insensitive
  // flag), not just the two-word phrase with a literal space: matches
  // scripts/lib.ts's FIXTURE_SENSITIVE_KEY's own separator-tolerant design
  // for the identical reason (a different, unrelated matcher there —
  // redacting suspicious JSON *keys* before a fixture is committed, vs. this
  // rule scanning free text for suspicious *prose* — but the same class of
  // gap: requiring a literal space between the two words let a hyphenated or
  // camelCase spelling slip past undetected). Confirmed 2026-07-13 this was a
  // real, exploitable gap: "coldkey-only-seedphrase" only ever tripped the
  // scan because the separate Bittensor-key-terminology rule below happened
  // to also fire on "coldkey" in the same line — the SAME wording without a
  // "coldkey" on the line (e.g. a bare "walletpath" or "privatekey" mention)
  // would have passed silently. `\b` after the optional separator still
  // requires a real word boundary, so "privateKeyRef"/"seedphrases" (a
  // continuation into more identifier/word characters) are correctly NOT
  // matched — only the exact two-word concept, however it's spelled.
  {
    name: "wallet/key wording",
    regex:
      /\b(wallet[\s_-]?path|private[\s_-]?key|seed[\s_-]?phrase|mnemonic)\b/i,
    soft: true,
    scanFixtureBody: true,
  },
  {
    name: "Bittensor key terminology",
    regex: /\bcoldkey\b/i,
    // Bare "coldkey" as a public API field name (JSON property / required entry /
    // TS type member) is legitimate metagraph vocabulary (#1304) — an ss58 coldkey
    // is public on-chain data, not a secret. Also allow the field-pair phrase in
    // EITHER order -- "hotkey or coldkey", "coldkey or hotkey", "hotkey/coldkey",
    // "coldkey/hotkey" (account routes #1347 doc text + the generated MCP
    // server-card prose). It accepted only the hotkey-first order until #10219,
    // which is an arbitrary distinction the rule never meant to draw: the two
    // orders are the same legitimate vocabulary, and `ss58Schema()`'s own
    // sentence ("Coldkey or hotkey depending on the tool") tripped it the moment
    // a builder's prose started reaching the published spec. Widened rather than
    // reworded, so the next writer does not hit the same arbitrary wall.
    // Also allowed: generated CSV headers for public exports,
    // the "coldkey-only" behaviour descriptor (a coldkey-only ss58 address has no
    // hotkey-attributed rollup), and "coldkey" as a bare SQL/code identifier —
    // one comprehensive alternation covering the common ways a column/field
    // reference is followed in this codebase's actual query/type code (an
    // operator, a NULL check, an IN-list, SQL keywords like ORDER
    // BY/GROUP BY/AS, or a closing delimiter), rather than allowlisting each
    // operator one at a time as new call sites are written — the previous
    // narrower version (`coldkey\s*=` only) needed a follow-up patch the very
    // first time a query used `IS NOT NULL` instead (2026-07-13). Strip those
    // legitimate spans so only suspicious prose ("your coldkey seed phrase" —
    // still caught here and by the wallet/key-wording rule above) trips. The
    // "coldkey-only" exemption is the exact hyphenated phrase, NOT a blanket
    // `coldkey-` strip, so a hyphen can't be used to smuggle a secret
    // ("coldkey-seedphrase: …" still trips, and now so does bare
    // "seedphrase" via the strengthened rule above). Same rationale as the
    // isMirroredExternalSpec exemption, scoped to the safe forms so the guard
    // stays active everywhere else.
    //
    // Extended once scripts/, deploy/, and apps/indexer-rs joined targetRoots
    // (this PR) with four more code-identifier shapes real (non-leak) content
    // there actually takes: TS/JS optional-chaining access (coldkey?.ss58),
    // a Postgres column type declaration (coldkey TEXT,), a single-quoted
    // SQL/JSONB key literal ('coldkey', NEW.coldkey), and coldkey paired with
    // an arbitrary adjacent field name via a slash or hyphen in prose/comments
    // (coldkey/netuid, per-hotkey/per-coldkey) or followed by an explanatory
    // parenthetical (stored in coldkey (the account...)) -- both common in
    // Rust/SQL comments describing the data model, not suspicious wording.
    //
    // Extended for #10987: the vocabulary gate keys value sets as
    // sorted.join("|"), so its allowlist legitimately contains the exact
    // quoted string "coldkey|hotkey|netuid" (EVM ABI arg names vs a Neon
    // index). EXACT phrase, not a pipe-blanket -- "coldkey|<anything>" must
    // still trip, for the same reason "coldkey-only" is exact: a delimiter
    // must not become a smuggling syntax.
    //
    // Extended again (#6718): Rust's OWN field-access + method-call syntax
    // (ext.coldkey.is_some(), .coldkey.clone(), .coldkey.unwrap()) wasn't
    // covered by the coldkey?. optional-chaining case above -- that's TS/JS
    // syntax specifically, and Rust has no `?.` operator, so every Option-field
    // check on a real Ext/EventRow struct in apps/indexer-rs's own test code
    // (an extremely common idiom, not a one-off) false-positived. `coldkey\.` +
    // a lowercase identifier + `(` matches the method-call shape without
    // loosening the bare `\bcoldkey\b` trigger itself.
    //
    // Extended for #13166: "coldkey swap" / "coldkey-swap(s)" is the chain's
    // own vocabulary for the swap_coldkey machinery (the ColdkeySwap* storage
    // items and events; Taostats' accounts/pending-coldkey-swaps family), and
    // the serving slice's route path + descriptions legitimately name it.
    // EXACT phrase, same discipline as "coldkey-only": only the two-word
    // swap concept is stripped, however separated, so a hyphen or space
    // still cannot smuggle anything else ("coldkey-swap-seedphrase" leaves
    // "-seedphrase" behind for the wallet/key-wording rule above, and
    // "coldkey backup" still trips here).
    allow:
      /"coldkey"\s*:?|\bcoldkey\s*\??\s*:|\bcoldkey\?\.|\bcoldkey\.[a-z_]+\(|\b(?:hotkey(?:\s+or\s+|\s*\/\s*)coldkey|coldkey(?:\s+or\s+|\s*\/\s*)hotkey)\b|\bcoldkey-only(?![-A-Za-z0-9_])|\bcoldkey[\s-]swaps?\b|\bcoldkey\s*(?:=|!=|<>|IS\s+(?:NOT\s+)?NULL\b|IN\s*\()|\bcoldkey\s*(?:,|\)|\]|\}|;|`)|\bcoldkey\s+(?:ASC|DESC|AS\b|TEXT|VARCHAR|CHAR|INTEGER|BIGINT|NUMERIC|BOOLEAN)\b|'coldkey'|\bcoldkey\s*\/\s*[a-z_]+\b|\b[a-z_]+\s*\/\s*coldkey\b|"coldkey\|hotkey\|netuid"|\b[a-z]+-coldkey\b|\bcoldkey\s*\(/gi,
    soft: true,
  },
  {
    name: "sensitive hotkey wording",
    // Space/hyphen-tolerant (not underscore) for the modifier+hotkey
    // alternative specifically: unlike wallet-path/private-key/seed-phrase
    // above, `<role>_hotkey` (miner_hotkey, validator_hotkey) is extremely
    // common, benign snake_case Bittensor API field naming (confirmed live
    // 2026-07-13 -- registry/subnets/ridges.json's own "miner_hotkey" field
    // name, and several generated dist/ artifacts, all tripped a first,
    // too-broad `[\s_-]+` version of this fix), not suspicious prose the way
    // a hyphen/space-joined phrase can be. The hotkey+noun alternative still
    // tolerates underscore since "hotkey_seed_phrase"-style compounds are not
    // an established safe field-naming convention here the way `<role>_hotkey`
    // is.
    regex:
      /\b(?:private|secret|wallet|validator|miner)[\s-]+hotkey\b|\bhotkey[\s_-]+(?:path|private[\s_-]?key|seed[\s_-]?phrase|seed|mnemonic)\b/i,
    // A real HTTP custom-header name, e.g. "X-Validator-Hotkey" or
    // "X-Miner-Hotkey" (confirmed live 2026-07-22 against swarm124.com's and
    // adtao.io's own APIs, and stored verbatim in registry/subnets/*.json's
    // auth.names since that's the literal header the tool must send) -- this
    // is the hyphenated sibling of the already-exempted `<role>_hotkey`
    // snake_case field name above, just spelled the way HTTP header names
    // conventionally are. Deliberately case-SENSITIVE and requires the
    // leading "X-" + capitalized-word shape, unlike the case-insensitive main
    // regex: that's what distinguishes "this is a real header identifier"
    // from suspicious prose using the same words -- lowercase or
    // space-joined "x-validator-hotkey"/"validator hotkey" still trips the
    // rule untouched. Only "Hotkey" as the header's final segment is
    // exempted; "X-Validator-Seed-Phrase" or similar would still match the
    // main regex's other alternatives.
    allow: /\bX-[A-Z][A-Za-z]*-Hotkey\b/g,
    soft: true,
  },
];

// Per-surface schema artifacts, and some captured fixtures, embed upstream
// OpenAPI/Swagger specs or GitHub READMEs. Those are public docs the subnet
// published; the soft wording heuristics false-positive on their API terminology
// ("hotkey"/"wallet"/"coldkey" are core Bittensor vocabulary that nearly every
// subnet API documents). Keep this exemption scoped to the generated public/R2
// artifact directories so source schemas are still covered by the terminology
// guard. The hard secret patterns above still apply to these files. Captured
// fixture response bodies additionally get a structural HARD-secret scan below
// (parsed JSON string values, so a real key/token can't hide under a generic
// JSON key). Fixture body soft scans stay limited to security-sensitive
// wallet/key phrases because broad Bittensor terminology is legitimate upstream
// API vocabulary ("The miner hotkey to look up") and wedges publish.
function isMirroredExternalSpec(relativePath: string): boolean {
  return [
    /^public\/metagraph\/schemas\/(?!index\.json$)[^/]+\.json$/,
    /^dist\/metagraph-r2\/metagraph\/schemas\/(?!index\.json$)[^/]+\.json$/,
    // Adapter snapshots are machine-generated, live-fetched from each subnet's own
    // upstream API/repo each publish — the same "published docs" case as schemas:
    // legitimate wallet/key API vocabulary (e.g. Hippius SN75 documents "private
    // key"/"seed phrase") false-positives the SOFT terminology heuristic and
    // wedges the publish. Exempt the source snapshot + its R2 mirror from the soft
    // patterns only; the HARD secret-value patterns above still apply to them.
    /^registry\/adapters\/latest\/[^/]+\.json$/,
    /^dist\/metagraph-r2\/metagraph\/adapters\/[^/]+\.json$/,
    ...mirroredFixturePatterns,
  ].some((pattern) => pattern.test(relativePath));
}

const mirroredFixturePatterns = [
  /^public\/metagraph\/fixtures\/[^/]+\.json$/,
  /^dist\/metagraph-r2\/metagraph\/fixtures\/[^/]+\.json$/,
];

// This file's own source, and two siblings that define their own sensitive-
// key-name detectors (scripts/lib.ts's fixture-body key scanner, scripts/
// snapshot-adapters.ts's field-name redaction check), are all, by
// definition, where every soft terminology phrase and example identifier
// these rules look for is written out literally (in the regex source itself,
// and in the comments explaining why). None of the three needed this
// exemption while scripts/ was unscanned; once scripts/ joined targetRoots
// (this PR) each self-flags on every soft pattern otherwise. Only the soft
// heuristics are skipped -- the hard secret-value patterns above still apply,
// in case a real credential is ever pasted into a comment in any of them.
const SELF_REFERENTIAL_PATHS = new Set([
  "scripts/scan-public-safety.ts",
  "scripts/lib.ts",
  "scripts/snapshot-adapters.ts",
]);
function isSelfReferential(relativePath: string): boolean {
  return SELF_REFERENTIAL_PATHS.has(relativePath);
}

// `npm run types:workers` (TypeScript migration, metagraphed#7510/#7513) writes
// these three via `wrangler types` -- verbatim Cloudflare Workers runtime type
// declarations (Web Crypto's `CryptoKeyPair { publicKey; privateKey }`,
// `URLPattern`'s `{ username; password; ... }` component-result shape, ...),
// never hand-authored. Standard Web API vocabulary, not a real credential --
// same rationale as isMirroredExternalSpec, but these can't be scoped by a
// path-prefix regex the way a whole artifact directory can, since they live
// alongside hand-written `workers/*.mjs`/`.ts` source. Re-running `wrangler
// types` after a wrangler*.jsonc change can shift line numbers or add new
// standard-library interfaces; if that adds a new soft-pattern false positive,
// extend this set rather than loosen the underlying regex. Hard secret-value
// patterns still apply.
const GENERATED_WORKER_TYPES_PATHS = new Set([
  "workers/worker-configuration.d.ts",
  "workers/data-api.worker-configuration.d.ts",
  "workers/registry-sync-api.worker-configuration.d.ts",
]);
function isGeneratedWorkerTypes(relativePath: string): boolean {
  return GENERATED_WORKER_TYPES_PATHS.has(relativePath);
}

// scripts/worker-test.ts builds its entire private/loopback-URL content out of an
// explicit "these must be rejected" array of unsafe URLs
// (127.0.0.1/10.0.0.2/169.254.169.254 -- proof the proxy blocks them). The
// generalized loopback allow above already covers a local test server on
// 127.0.0.1; this exemption exists for the non-loopback ranges that allow cannot
// touch. Unlike that allow, this is a HARD-pattern file-level exemption -- narrower
// in scope (this ONE pattern, this ONE known file, not every pattern or every test
// file) rather than a shape/range relaxation, since a non-loopback private IP is
// still real signal everywhere else.
//
// deploy/wss-lb/test/*.test.ts was the second entry until the Railway service was
// deleted (#9353). Removed with it rather than left as a pattern matching nothing:
// a dead exemption is an exemption nobody re-derives before widening.
const UNSAFE_URL_REJECTION_FIXTURE_PATTERNS = [
  /^scripts\/worker-test\.ts$/,
  // The SSRF corpus (#10216). This file's whole purpose is to send loopback,
  // RFC1918, link-local metadata and file:// at the two outbound tools and
  // assert they REFUSE -- the addresses are the test, and obfuscating them
  // would make the one check that exercises this rule unreadable. Exempt for
  // the private-URL pattern only: every other rule, including the secret and
  // wallet-path ones, still applies to it.
  /^scripts\/check-adversarial-surface\.ts$/,
];
function isUnsafeUrlRejectionFixture(relativePath: string): boolean {
  return UNSAFE_URL_REJECTION_FIXTURE_PATTERNS.some((pattern) =>
    pattern.test(relativePath),
  );
}

function isMirroredExternalFixture(relativePath: string): boolean {
  return mirroredFixturePatterns.some((pattern) => pattern.test(relativePath));
}

const findings: string[] = [];

async function* walk(target: string): AsyncGenerator<string> {
  const fullPath = path.join(repoRoot, target);
  let stat;
  try {
    stat = await fs.stat(fullPath);
  } catch {
    return;
  }

  if (stat.isFile()) {
    yield fullPath;
    return;
  }

  let entries;
  try {
    entries = await fs.readdir(fullPath, { withFileTypes: true });
  } catch (err) {
    // Same TOCTOU race as the readFile guard below: the stat above can see a
    // directory that a concurrent rebuild removes before readdir gets to it.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw err;
  }
  for (const entry of entries) {
    if (entry.name === ".DS_Store") {
      continue;
    }
    const nested = path.join(target, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIR_NAMES.has(entry.name)) {
        continue;
      }
      yield* walk(nested);
    } else if (entry.isFile()) {
      yield path.join(repoRoot, nested);
    }
  }
}

// Guarded behind the CLI-entrypoint check below so importing this module (as
// tests/public-safety.test.ts does, to exercise it in-process) never
// side-effects a live repo-wide scan + process.exit -- that previously made
// the import's outcome depend on whatever transient state happened to be on
// disk the first time any test in the run imported this module.
async function runScan(): Promise<void> {
  findings.length = 0;
  for (const root of targetRoots) {
    for await (const filePath of walk(root)) {
      const relative = path.relative(repoRoot, filePath);
      if (isBinaryOrIgnored(relative)) {
        continue;
      }
      let content: string;
      try {
        content = await fs.readFile(filePath, "utf8");
      } catch (err) {
        // A file that existed when walk() listed its directory can vanish
        // before this read (e.g. a concurrent rebuild replacing the tree it's
        // walking) -- that's nothing to scan, not a scan failure, so skip it
        // rather than crashing the whole run on an ENOENT race. Any other
        // error (permissions, etc.) is a real problem and still propagates.
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        throw err;
      }
      const lines = content.split(/\r?\n/);
      const skipSoft =
        isMirroredExternalSpec(relative) ||
        isSelfReferential(relative) ||
        isGeneratedWorkerTypes(relative);

      if (isMirroredExternalFixture(relative)) {
        scanCapturedFixtureBody(relative, content);
      }

      for (const [index, line] of lines.entries()) {
        for (const pattern of patterns) {
          if (pattern.soft && skipSoft) {
            continue;
          }
          if (
            pattern.name === "private or loopback URL" &&
            isUnsafeUrlRejectionFixture(relative)
          ) {
            continue;
          }
          // "local absolute path"'s own regex source literally contains the
          // /Users/ and /home/ substrings it's written to detect, and this
          // file's comments explain the "private or loopback URL" and
          // "internal box or container identifier" rules using literal example
          // URLs/identifiers of the exact shape those rules match -- same
          // self-referential class as the soft patterns above, but these are
          // hard patterns, so they need an explicit skip here rather than
          // folding into skipSoft.
          if (
            isSelfReferential(relative) &&
            (pattern.name === "local absolute path" ||
              pattern.name === "private or loopback URL" ||
              pattern.name === "internal box or container identifier")
          ) {
            continue;
          }
          // "token-like assignment"'s regex can't distinguish a real quoted
          // secret literal from a bare TypeScript interface member whose type
          // reference name happens to be long enough -- a generated Web API
          // type declaration's `fieldName: SomeLongTypeName;` matches the
          // same shape, since the pattern's leading quote check is optional.
          // Narrowing the shared regex to require a quote would risk missing
          // a real unquoted secret elsewhere, so skip it only for these
          // specific generated files instead, same as the self-referential
          // skip above.
          if (
            isGeneratedWorkerTypes(relative) &&
            pattern.name === "token-like assignment"
          ) {
            continue;
          }
          // Strip allowlisted spans (e.g. the documented local subtensor RPC
          // endpoint) before testing, so a real leak elsewhere on the same line
          // is still caught.
          const probe = pattern.allow ? line.replace(pattern.allow, "") : line;
          if (pattern.regex.test(probe)) {
            findings.push(`${relative}:${index + 1}: ${pattern.name}`);
          }
        }
      }
    }
  }

  if (findings.length > 0) {
    console.error(`Public-safety scan found ${findings.length} issue(s):`);
    for (const finding of findings) {
      console.error(`- ${finding}`);
    }
    process.exit(1);
  }

  console.log("Public-safety scan passed.");
}

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) {
  await runScan();
}

function scanCapturedFixtureBody(relativePath: string, content: string): void {
  let fixture: Row;
  try {
    fixture = JSON.parse(content);
  } catch {
    return;
  }

  const body = fixture?.response?.body;
  if (body === undefined) {
    return;
  }

  // "openapi" and "subnet-api" fixture kinds are the subnet operator's own
  // curated, authored self-description (a formal OpenAPI spec, or a custom
  // discovery/quick-start doc) — confirmed false positives in production
  // (2026-07-20): a WalletCreate JSON-Schema's `private_key` property name
  // (and its sibling `required` array entry) is schema metadata, not prose,
  // and a quick-start's `Wallet.createRandom()` tutorial snippet demonstrates
  // generating a brand-new wallet, disclosing nothing. Neither is a
  // description/summary/title field, so isOpenApiDocumentationField below
  // doesn't reach them. "data-artifact" fixtures are deliberately excluded
  // from this broader exemption: they're live OPERATIONAL data (e.g. a
  // genomics subnet's per-miner submitted scores/logs) that can echo back
  // arbitrary third-party free text, not the operator's own curated docs, so
  // they keep the full wallet/key-wording re-check below.
  const isCuratedDocumentationKind =
    fixture?.kind === "openapi" || fixture?.kind === "subnet-api";

  for (const { valuePath, value, kind } of walkJsonStrings(body)) {
    for (const pattern of patterns) {
      // Keep broad Bittensor terminology exempt for mirrored fixture bodies, but
      // still scan security-sensitive wallet/key phrases that can appear under
      // generic live-response keys after sanitization.
      if (pattern.soft && !pattern.scanFixtureBody) {
        continue;
      }
      if (pattern.soft && isCuratedDocumentationKind) {
        continue;
      }
      // OpenAPI documentation fields (description/summary/title) are human API
      // docs the subnet published — a captured spec's parameter description can
      // legitimately read "Your wallet path…". Keep this SOFT wording exemption
      // scoped to OpenAPI-shaped paths so generic response fields named
      // description/summary/title are still scanned for wallet/key disclosures.
      // Hard secret patterns (keys/tokens) still scan these fields below.
      if (pattern.soft && isOpenApiDocumentationField(valuePath, body)) {
        continue;
      }
      if (pattern.regex.test(value)) {
        const location =
          kind === "key"
            ? `${relativePath}:response.body${valuePath} key`
            : `${relativePath}:response.body${valuePath}`;
        findings.push(`${location}: ${pattern.name}`);
      }
    }
  }
}

function isOpenApiDocumentationField(
  valuePath: string,
  body: unknown,
): boolean {
  const isDocumentationField =
    valuePath.endsWith(".description") ||
    valuePath.endsWith(".summary") ||
    valuePath.endsWith(".title");
  if (!isDocumentationField || !isOpenApiBody(body)) {
    return false;
  }

  return (
    valuePath.startsWith(".openapi.") ||
    valuePath.startsWith(".swagger.") ||
    valuePath.startsWith(".info.") ||
    valuePath.startsWith(".components.") ||
    valuePath.startsWith(".definitions.") ||
    valuePath.startsWith(".tags[") ||
    valuePath.startsWith(".externalDocs.") ||
    valuePath.startsWith(".paths.")
  );
}

function isOpenApiBody(body: unknown): boolean {
  return Boolean(
    body &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    (typeof (body as Row).openapi === "string" ||
      typeof (body as Row).swagger === "string" ||
      ((body as Row).paths &&
        typeof (body as Row).paths === "object" &&
        !Array.isArray((body as Row).paths))),
  );
}

interface JsonStringEntry {
  valuePath: string;
  value: string;
  kind?: "key";
}

function* walkJsonStrings(
  node: unknown,
  valuePath = "",
): Generator<JsonStringEntry> {
  if (typeof node === "string") {
    yield { valuePath, value: node };
    return;
  }
  if (Array.isArray(node)) {
    for (const [index, item] of node.entries()) {
      yield* walkJsonStrings(item, `${valuePath}[${index}]`);
    }
    return;
  }
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      const nestedPath = `${valuePath}.${key}`;
      yield { valuePath: nestedPath, value: key, kind: "key" };
      yield* walkJsonStrings(value, nestedPath);
    }
  }
}

function isBinaryOrIgnored(relativePath: string): boolean {
  return (
    relativePath.endsWith(".DS_Store") ||
    relativePath.endsWith(".png") ||
    relativePath.endsWith(".jpg") ||
    relativePath.endsWith(".jpeg") ||
    relativePath.endsWith(".gif") ||
    relativePath.endsWith(".webp") ||
    relativePath.endsWith(".ico")
  );
}
