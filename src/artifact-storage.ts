import { OG_IMAGE_FILE_NAMES } from "./og-card-version.ts";

export type ArtifactStorageTier = "dual" | "git" | "r2";

export const ARTIFACT_STORAGE_TIERS: Record<
  ArtifactStorageTier,
  ArtifactStorageTier
> = {
  dual: "dual",
  git: "git",
  r2: "r2",
};

export const R2_STAGING_RELATIVE_ROOT = "dist/metagraph-r2/metagraph";

export const R2_ONLY_PATTERNS: RegExp[] = [
  // Identifier resolution (metagraphed-infra#362) is a PURE FUNCTION of the
  // query -- there is nothing to bake, and a baked copy would be a file that
  // never changes yet still has to be published.
  /^search\/resolve\.json$/,
  /^adapters\/[^/]+\.json$/,
  /^candidates\.json$/,
  /^candidates\/(?:\d+|\{netuid\})\.json$/,
  /^endpoint-incidents\.json$/,
  /^endpoint-pools\.json$/,
  // Global cross-subnet incident ledger, computed live from the store at
  // /api/v1/incidents — never written as a file.
  /^incidents\.json$/,
  // Global validator/operator leaderboard, computed live from the neurons store.
  /^validators\.json$/,
  // Browser-sized operator projection of the same live validator scan. This is
  // computed on request for SSR and is never a publishable static artifact.
  /^validators\/operators\.json$/,
  // Site-wide accounts leaderboard (#4324/5.3), computed live from the neurons
  // store tier — the collection-level counterpart to validators.json above.
  /^accounts\.json$/,
  // Website-sized holder rankings derived live from that same neuron snapshot.
  /^accounts\/directory\.json$/,
  // Balance-based top-holder leaderboard (#6741/#6743): computed live from
  // the chain-derived state tables, the coldkey/balance-centric counterpart
  // to accounts.json above.
  /^top-holders\.json$/,
  // metagraphed's own uptime (#8318): computed live from the self_health_*
  // Postgres tier the indexer box's poller writes. Never a file -- a status
  // page served from a build-time artifact would keep reporting the health
  // the site had when it last built, which is the one moment it must not.
  /^self-health\.json$/,
  // Cross-subnet validator detail (#4334/7.1): computed live from the neurons store.
  /^validators\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{hotkey\})\.json$/,
  // Validator nominator list (#4334/7.2): computed live from account_events.
  /^validators\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{hotkey\})\/nominators\.json$/,
  // Validator staked-over-time + rewards history (#4334/7.3): computed live
  // from the neuron_daily rollup.
  /^validators\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{hotkey\})\/history\.json$/,
  // #13163: one validator's Root basket fund with holdings/targets, computed
  // live from the Root basket capture store -- a baked copy would freeze a
  // capture the lane supersedes.
  /^validators\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{hotkey\})\/basket\.json$/,
  // #12020: one validator's basket history and returns, computed live from
  // the market store's samples -- a baked copy would freeze the windows.
  /^validators\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{hotkey\})\/basket\/history\.json$/,
  // #13163: every validator's Root basket fund at the newest completed
  // capture, computed live from the same store.
  /^chain\/baskets\.json$/,
  // #12020: every fund's return over one shared period and the basket
  // history's backfill report, computed live from the market store.
  /^chain\/baskets\/returns\.json$/,
  /^chain\/baskets\/coverage\.json$/,
  // #12021: the funds holding and targeting one subnet, computed live from
  // the market store.
  /^subnets\/(?:\d+|\{netuid\})\/baskets\.json$/,
  // #13164: the chain-wide Gamma state, computed live from the Gamma store --
  // a baked copy would freeze a state the engine has yet to fill.
  /^chain\/gamma\.json$/,
  // #13164: the chain's Gamma deposits, computed live from the deposits
  // store, same reasoning.
  /^gamma\/deposits\.json$/,
  // The chain's admin actions (ADR 0029 phase 5), computed live from the
  // state store -- a baked copy would freeze a list every block extends.
  /^admin-actions\.json$/,
  // The chain's gamma spend totals, computed live from the state store.
  /^gamma\/spends\.json$/,
  // MET-7365: every subnet's emission split, computed live from the state
  // store -- a baked copy would freeze a split the chain moves.
  /^chain\/emission-splits\.json$/,
  // The chain's sampled economics, computed live from the market store.
  /^chain\/economics\.json$/,
  // The runtime's own answers at the finalized head (src/runtime-api-reads.ts),
  // read live from the chain per request -- a quote or a fee is a function of
  // its arguments and the block, so there is nothing to bake.
  /^chain\/stake-fee\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/swap-quote\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/baskets\.json$/,
  /^validators\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{hotkey\})\/basket-live\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/lending\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/lending\.json$/,
  /^endpoints\.json$/,
  /^endpoints\/(?:\d+|\{netuid\})\.json$/,
  /^evidence\/(?:\d+|\{netuid\})\.json$/,
  /^overview\/(?:\d+|\{netuid\})\.json$/,
  /^health\/badges\/(?:\d+|\{netuid\})\.json$/,
  /^health\/history\/(?:\d{4}-\d{2}-\d{2}|\{date\})\.json$/,
  /^health\/latest\.json$/,
  /^health\/summary\.json$/,
  /^health\/subnets\/(?:\d+|\{netuid\})\.json$/,
  // Health trends are computed live from the store by the Worker, never written as a
  // file. Marked R2-only so the contract maps a schema to the route without the
  // build expecting a committed/staged artifact.
  /^health\/trends\.json$/,
  /^health\/trends\/(?:\d+|\{netuid\})\.json$/,
  // AI-4 analytics: also computed live from D1, never written as files.
  /^health\/percentiles\/(?:\d+|\{netuid\})\.json$/,
  /^health\/incidents\/(?:\d+|\{netuid\})\.json$/,
  // One subnet's registration-cost series (#9402), served from the store rows the
  // capture cron writes -- never a file. A baked series would freeze at build time,
  // which is the opposite of what a series is for.
  /^subnets\/(?:\d+|\{netuid\})\/burn-history\.json$/,
  // Subnet registration/deregistration timeline (#10263): computed live from
  // the subnet_lifecycle Neon table, never written as a file. Without this the
  // path falls through to the default-git tier -- the #998 mis-tiering that
  // publishes a stale committed copy of a live route.
  /^subnets\/(?:\d+|\{netuid\})\/lifecycle\.json$/,
  // The network-wide counterpart, same table, same reasoning.
  /^chain\/delegation-returns\.json$/,
  /^chain\/subnet-screener\.json$/,
  /^chain\/subnet-changes\.json$/,
  /^chain\/watchlist-changes\.json$/,
  /^chain\/subnet-lifecycle\.json$/,
  // One subnet's alpha holder leaderboard (#9557), computed live from the D1
  // positions ledger joined to the proven pool totals. A baked ranking would
  // freeze a leaderboard whose whole value is that it is current, and would also
  // outlive the completeness gate that decides whether it may be served at all.
  /^subnets\/(?:\d+|\{netuid\})\/holders\.json$/,
  // The cross-subnet holder ranking (#9607), computed live from the same two
  // store tables -- a baked ranking would freeze exactly the fact it reports.
  /^chain\/holders\.json$/,
  // The probe failure-reason mix (#9622), computed live from the daily rollup
  // -- a baked copy would stop the day it built, on a route whose subject is
  // whether the mix is CHANGING.
  /^health\/failure-reasons\.json$/,
  // Block-indexing latency (#9620), computed live from chain_detail_blocks --
  // the whole point is how current the lane is RIGHT NOW, which a baked file
  // would freeze at build time.
  /^chain\/indexer-lag\.json$/,
  // The network-wide concentration series (#9628), read live from the daily
  // rollup -- a baked copy would stop the day it built, on a route whose whole
  // subject is whether concentration is CHANGING.
  /^chain\/concentration\/history\.json$/,
  /^chain\/subnet-price-share-composition\.json$/,
  // One subnet's emission-pipeline series (#9625), read live from the daily
  // snapshot rollup -- a baked copy would stop the day it built, on a route
  // whose subject is how the pipeline MOVED.
  /^subnets\/(?:\d+|\{netuid\})\/emission-pipeline\/history\.json$/,
  // One subnet's deregistration-rank series (#10296), REPLAYED live from the
  // daily lane's stored inputs. A baked copy would freeze one version of the
  // pallet rule into the artifact, which is the one thing that lane's
  // store-the-inputs design exists to prevent.
  /^subnets\/(?:\d+|\{netuid\})\/deregistration-ranking\/history\.json$/,
  // The attribution sweep's review queue (#11227), read live from the store
  // table the lane writes. A baked copy would freeze the queue at build time,
  // on a surface whose entire subject is what has arrived since a human last
  // looked -- and it would bake the LISTING RULE's output rather than the rule,
  // so a change to the cap would not reach the history.
  /^review\/attribution-candidates\.json$/,
  // The emission-gate change log (#9615), read live from three append-on-change
  // store tables -- a baked copy would stop recording the moment it built.
  /^chain\/governance\/emission-changes\.json$/,
  // The TAO/USD index (#9609): a live store read of a table written once a minute.
  // A baked copy would be stale before it published.
  /^network\/tao-usd\.json$/,
  // One subnet's surface audit trail (#9612), read live from the registry's
  // own history table -- a baked copy would stop recording the moment it built.
  /^subnets\/(?:\d+|\{netuid\})\/surface-history\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/trajectory\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/uptime\.json$/,
  // Stake/emission concentration (#2106): computed live from the neurons store.
  /^subnets\/(?:\d+|\{netuid\})\/concentration\.json$/,
  // Per-day concentration history: computed live from the neuron_daily rollup.
  /^subnets\/(?:\d+|\{netuid\})\/concentration\/history\.json$/,
  // Reward distribution & score spread: computed live from the neurons store.
  /^subnets\/(?:\d+|\{netuid\})\/performance\.json$/,
  // Per-day performance history: computed live from the neuron_daily rollup.
  /^subnets\/(?:\d+|\{netuid\})\/performance\/history\.json$/,
  // Idle-stake rollup (#6789): computed live from the neurons store.
  /^subnets\/(?:\d+|\{netuid\})\/idle-stake\.json$/,
  // Validator-set / registration turnover: computed live from neuron_daily.
  /^subnets\/(?:\d+|\{netuid\})\/turnover\.json$/,
  // Net stake flow: computed live from account_events.
  /^subnets\/(?:\d+|\{netuid\})\/stake-flow\.json$/,
  // Rolling 24h buy/sell alpha volume (#4339/8.1): computed live from the same
  // account_events stream as stake-flow.
  /^subnets\/(?:\d+|\{netuid\})\/volume\.json$/,
  // OHLC price/volume candlesticks (#5655, Phase 1 of #5304): bucketed in pure
  // JS from the same account_events stream as volume/stake-flow, never a file.
  /^subnets\/(?:\d+|\{netuid\})\/ohlc\.json$/,
  // Constant-product stake/unstake slippage quote (#5235): computed live from
  // the economics-tier AMM pool reserves.
  /^subnets\/(?:\d+|\{netuid\})\/stake-quote\.json$/,
  // Validator entry economics (#9323, #9327): derived per request from the neurons
  // tier against live pool reserves and the two sudo-settable governance
  // parameters. Never a file — a committed floor would be stale the moment either
  // parameter moved, and both are sudo-settable.
  /^subnets\/(?:\d+|\{netuid\})\/validator-economics\.json$/,
  // Cross-subnet cost-to-validate ranking (#9324): derived per request from one
  // neuron scan against live reserves and the governance parameters. Never a file.
  /^validators\/economics\.json$/,
  // Observed validator-economics series (#9326): folded per request from the
  // daily rollups, never a file.
  /^subnets\/(?:\d+|\{netuid\})\/validator-economics-history\.json$/,
  // Validator weight-setting activity: computed live from the account_events WeightsSet stream.
  /^subnets\/(?:\d+|\{netuid\})\/weights\.json$/,
  // #13162: one subnet's mechanism registry, computed live from the mechanisms
  // store -- a baked copy would freeze a registry the engine has yet to fill.
  /^subnets\/(?:\d+|\{netuid\})\/mechanisms\.json$/,
  // #13163: one subnet's pending dividend accrual, computed live from the
  // dividends store -- a baked copy would freeze an accrual the engine has
  // yet to fill.
  /^subnets\/(?:\d+|\{netuid\})\/alpha-dividends\.json$/,
  // #9391: one subnet's weight-vector similarity, computed live from
  // state.weights -- a baked copy would freeze a reading that moves every
  // weight-setting epoch.
  /^subnets\/(?:\d+|\{netuid\})\/weights\/similarity\.json$/,
  // One subnet's weight matrix, computed live from state.weights, same
  // reasoning.
  /^subnets\/(?:\d+|\{netuid\})\/weight-matrix\.json$/,
  // #13164: one subnet's Gamma card and its capture series, computed live
  // from the Gamma store -- a baked copy would freeze a state the engine has
  // yet to fill.
  /^subnets\/(?:\d+|\{netuid\})\/gamma\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/gamma\/history\.json$/,
  // #13164: one subnet's on-chain service-URL registry, computed live from
  // the services store, same reasoning.
  /^subnets\/(?:\d+|\{netuid\})\/services\.json$/,
  // MET-7365: one subnet's emission split and lifecycle state, computed live
  // from the state store, same reasoning.
  /^subnets\/(?:\d+|\{netuid\})\/emission-split\.json$/,
  // One subnet's sampled pool storage and weight delegations, computed live
  // from the market and state stores.
  /^subnets\/(?:\d+|\{netuid\})\/pool\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/weight-delegates\.json$/,
  // MET-7365: a subnet's on-chain commitments and one hotkey's, computed live
  // from the state store -- a baked copy would freeze what miners re-commit.
  /^subnets\/(?:\d+|\{netuid\})\/commitments\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/commitments\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{hotkey\})\.json$/,
  // A subnet's hotkey alpha pools, one pool's holders and its share history,
  // computed live from the state schema's stake families -- a baked copy
  // would freeze pools that move every epoch.
  /^subnets\/(?:\d+|\{netuid\})\/alpha-pools\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/alpha-pools\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{hotkey\})(?:\/history)?\.json$/,
  // A subnet owner's keys and linked accounts, computed live from the state
  // schema and the chain core -- a baked copy would freeze links the chain
  // keeps adding.
  /^subnets\/(?:\d+|\{netuid\})\/owner-links\.json$/,
  // A subnet's timeline, read live from the state schema -- a baked copy
  // would freeze a record the history walk and the state lanes keep adding to.
  /^subnets\/(?:\d+|\{netuid\})\/timeline\.json$/,
  // A subnet's insider score, computed live from the insider signals.
  /^subnets\/(?:\d+|\{netuid\})\/insider-score\.json$/,
  // A subnet's insider score by day and every subnet's newest, replayed from
  // the insider daily lane's rows.
  /^subnets\/(?:\d+|\{netuid\})\/insider-score\/history\.json$/,
  /^chain\/insider-scores\.json$/,
  // A subnet's insider signals, computed live from the state schema and the
  // chain core.
  /^subnets\/(?:\d+|\{netuid\})\/insider-signals\.json$/,
  // Who a subnet's emission was paid to, over live epochs and links.
  /^subnets\/(?:\d+|\{netuid\})\/emission-recipients\.json$/,
  // #13165: one subnet's balancer Swap state and AlphaAssets accounting,
  // computed live from their stores -- a baked copy would freeze a state the
  // engine has yet to fill.
  /^subnets\/(?:\d+|\{netuid\})\/swap\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/alpha-assets\.json$/,
  // One subnet's miner collateral, computed live from stored chain state.
  /^subnets\/(?:\d+|\{netuid\})\/collateral\.json$/,
  // One subnet's weight commits, computed live from stored chain state.
  /^subnets\/(?:\d+|\{netuid\})\/weight-commits\.json$/,
  // #13165: one subnet's LimitOrders order book, computed live from the
  // limit-orders store, same reasoning.
  /^subnets\/(?:\d+|\{netuid\})\/limit-orders\.json$/,
  // Per-subnet weight-setter leaderboard: computed live from the account_events WeightsSet stream.
  /^subnets\/(?:\d+|\{netuid\})\/weights\/setters\.json$/,
  // Axon-serving announcement activity: computed live from the account_events AxonServed stream.
  /^subnets\/(?:\d+|\{netuid\})\/serving\.json$/,
  // Prometheus-endpoint serving activity: computed live from the account_events PrometheusServed stream.
  /^subnets\/(?:\d+|\{netuid\})\/prometheus\.json$/,
  // Stake-movement (re-delegation) activity: computed live from the account_events StakeMoved stream.
  /^subnets\/(?:\d+|\{netuid\})\/stake-moves\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/stake-transfers\.json$/,
  // Neuron-registration activity: computed live from the account_events NeuronRegistered stream.
  /^subnets\/(?:\d+|\{netuid\})\/registrations\.json$/,
  // Axon-removal activity: computed live from the account_events AxonInfoRemoved stream.
  /^subnets\/(?:\d+|\{netuid\})\/axon-removals\.json$/,
  // Neuron-deregistration activity: DERIVED from UID reuse in the NeuronRegistered
  // stream (#9307) -- NeuronDeregistered has never been emitted by the runtime.
  /^subnets\/(?:\d+|\{netuid\})\/deregistrations\.json$/,
  // Per-UID emission yield distribution: computed live from the neurons snapshot.
  /^subnets\/(?:\d+|\{netuid\})\/yield\.json$/,
  // Per-day yield-distribution history: computed live from the neuron_daily rollup.
  /^subnets\/(?:\d+|\{netuid\})\/yield\/history\.json$/,
  // Per-day emission split by recipient class: computed live from the same rollup.
  /^subnets\/(?:\d+|\{netuid\})\/emission-split\/history\.json$/,
  // Miner-fairness card: computed live from the same rollup.
  /^subnets\/(?:\d+|\{netuid\})\/miner-fairness\.json$/,
  // Treasury readings: computed live from the treasury_readings store.
  /^subnets\/(?:\d+|\{netuid\})\/treasury\.json$/,
  // Cost to participate: computed live from compute_declarations plus the
  // burn and validator-economics tiers.
  /^subnets\/(?:\d+|\{netuid\})\/cost-to-participate\.json$/,
  // Owner-capture index (L1 + L2): computed live from the same rollup.
  /^subnets\/(?:\d+|\{netuid\})\/owner-capture\.json$/,
  // Cross-subnet movers leaderboard: computed live from neuron_daily.
  /^subnets\/movers\.json$/,
  // Per-UID metagraph (#1303/#1304/#1305): computed live from the neurons store
  // tier at /api/v1/subnets/{netuid}/metagraph, /neurons/{uid}, /validators —
  // never written as files.
  /^subnets\/(?:\d+|\{netuid\})\/metagraph\.json$/,
  // Subnet hyperparameters (#4303/1.4): computed live from the
  // subnet_hyperparams store tier, refreshed daily — never written as a file.
  /^subnets\/(?:\d+|\{netuid\})\/hyperparameters\.json$/,
  // Historical hyperparameter change tracking (#4309/1.6): computed live from
  // the subnet_hyperparams_history D1 tier — never written as a file.
  /^subnets\/(?:\d+|\{netuid\})\/hyperparameters\/history\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/neurons\/(?:\d+|\{uid\})\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/neurons\/(?:\d+|\{uid\})\/history\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/history\.json$/,
  // On-chain identity timeline (#1647): computed live from subnet_identity_history D1.
  /^subnets\/(?:\d+|\{netuid\})\/identity-history\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/validators\.json$/,
  // Per-subnet chain-event stream (#1345): account_events filtered by netuid at
  // /api/v1/subnets/{netuid}/events — live D1, never written as a file.
  /^subnets\/(?:\d+|\{netuid\})\/events\.json$/,
  // Per-subnet event summary: computed live from account_events.
  /^subnets\/(?:\d+|\{netuid\})\/event-summary\.json$/,
  // Account entity tiers (#1347): computed live from account_events + neurons at
  // /api/v1/accounts/{ss58}(/events|/subnets) — never written as files.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/events\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/history\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/extrinsics\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/transfers\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/counterparties\.json$/,
  // One account's first funders and recent recipients, computed live from
  // the chain core's transfer spans.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/funding\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/stake-flow\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/stake-moves\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/weight-setters\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/registrations\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/serving\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/axon-removals\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/prometheus\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/deregistrations\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/subnets\.json$/,
  // Cross-subnet neuron portfolio, computed live from the neurons store at
  // /api/v1/accounts/{ss58}/portfolio — never a file.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/portfolio\.json$/,
  // Nominator-side (coldkey) position reconstruction (#5233), computed live
  // from nominator_positions joined against the neurons store at
  // /api/v1/accounts/{ss58}/positions — never a file.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/positions\.json$/,
  // Per-account, per-subnet position history (#4329/6.2), computed live from the
  // account_position_daily store rollup tier at
  // /api/v1/accounts/{ss58}/subnets/{netuid}/history — never a file.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/subnets\/(?:\d+|\{netuid\})\/history\.json$/,
  // Live TAO balance query (#1818): computed from RPC at request time, never a static file.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/balance\.json$/,
  // One account's balance by UTC day, computed live from the state schema's
  // balance days -- a baked copy would freeze a balance the chain moves.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/balance\/history\.json$/,
  // One account valued over a window, reconciled per request.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/performance\.json$/,
  // Live root-claim current state (#7229): computed from RPC at request time,
  // never a static file.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/root-claim\.json$/,
  // #13163: one account's conviction-lock state, computed live from the locks
  // store -- a baked copy would freeze a state the engine has yet to fill.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/locks\.json$/,
  // One account's autostake, computed live from the state schema's storage
  // values and the event stream -- a baked copy would freeze destinations an
  // account can move any block.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/autostake\.json$/,
  // #13166: the chain-wide pending v2 coldkey-swap list and the per-account
  // swap/lineage card, computed live from the coldkey-swaps store -- a baked
  // copy would freeze a state the engine has yet to fill.
  /^accounts\/pending-coldkey-swaps\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/coldkey-swap\.json$/,
  // #13166: one account's Proxy-pallet delegation state and multisig
  // membership, computed live from the proxies/multisigs stores -- a baked
  // copy would freeze a state the engine has yet to fill.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/proxies\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/multisigs\.json$/,
  // One account's relations over time (ADR 0029 phase 5), computed live from
  // the state store, same reasoning.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/relations\.json$/,
  // One account's gamma deposits and spend totals, computed live from the
  // state store -- a baked copy would freeze balances the chain moves.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/gamma\.json$/,
  // Live child-hotkey delegation graph (#6723): computed from RPC at request
  // time, never a static file.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/children\.json$/,
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/parents\.json$/,
  // Personal chain identity (epic #4301/5.4), computed live from the
  // account_identity store tier at /api/v1/accounts/{ss58}/identity — never a file.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/identity\.json$/,
  // Personal chain identity diff-tracking history (epic #4301/5.2), computed
  // live from the account_identity_history D1 tier at
  // /api/v1/accounts/{ss58}/identity-history — never a file.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/identity-history\.json$/,
  // Reverse entity-label lookup (#6740): computed live from the entities.json
  // artifact + chain_events SubnetOwnerChanged stream — never a file.
  /^accounts\/(?:[1-9A-HJ-NP-Za-km-z]{47,48}|\{ss58\})\/entities\.json$/,
  // Current Sudo::Key holder (#4310/2.4): computed from RPC at request time,
  // never a static file.
  /^sudo\/key\.json$/,
  // Live global Subtensor protocol/governance parameters (#6343): computed
  // from RPC at request time, never a static file.
  /^network\/parameters\.json$/,
  // Live drand randomness-beacon status (#6730/#6731): computed from RPC at
  // request time, never a static file.
  /^network\/randomness\.json$/,
  // Live H160 -> SS58 address mapping (#6725/#6728): computed from RPC at
  // request time, never a static file.
  /^evm\/address\/(?:0x[0-9a-fA-F]{40}|\{h160\})\.json$/,
  // The EVM transaction explorer, read live from the chain core: the feed
  // grows every block and a transaction's receipt fills in after it.
  /^evm\/transactions\.json$/,
  /^evm\/transactions\/(?:0x[0-9a-fA-F]{64}|\{hash\})\.json$/,
  // Live cumulative TAO recycled for registration on one subnet (#4339/8.4):
  // computed from RPC at request time, never a static file.
  /^subnets\/(?:\d+|\{netuid\})\/recycled\.json$/,
  // #10447: one subnet's revenue coverage and the cross-subnet table. Both are
  // composed live from the economics capture, the subnet's own declarations and
  // the tao-usd index -- nothing to commit, so R2-only like every other
  // COMPUTED_LIVE artifact.
  /^subnets\/(?:\d+|\{netuid\})\/revenue\.json$/,
  /^chain\/revenue-coverage\.json$/,
  // #10488: the money map, composed live from the registry + chain the same way.
  /^subnets\/(?:\d+|\{netuid\})\/wallets\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\/owner-cut\.json$/,
  // Live current registration/burn cost for one subnet (#6321): computed
  // from RPC at request time, never a static file.
  /^subnets\/(?:\d+|\{netuid\})\/burn\.json$/,
  // Subnet ownership-change history (#6637): served live from the
  // the chain_events lakehouse tier, never a static file.
  /^subnets\/(?:\d+|\{netuid\})\/ownership-history\.json$/,
  // Subnet conviction leaderboard (#6638): served live from the Postgres-
  // backed all-events tier + a live RPC rate lookup, never a static file.
  /^subnets\/(?:\d+|\{netuid\})\/conviction\.json$/,
  // Live subnet-lease state (#6719): computed from RPC at request time,
  // never a static file.
  /^subnets\/(?:\d+|\{netuid\})\/lease\.json$/,
  // Lease-lifecycle history (#6719): served live from the Postgres-backed
  // all-events tier (ADR 0013), never a static file.
  /^subnets\/(?:\d+|\{netuid\})\/lease\/history\.json$/,
  // Live Crowdloan-pallet state (#8696): computed from RPC at request time,
  // never a static file. Same tier rationale as subnet lease above.
  /^crowdloans\.json$/,
  /^crowdloans\/(?:\d+|\{crowdloan_id\})\.json$/,
  // Block-explorer tiers (#1345): computed live from the blocks store tier at
  // /api/v1/blocks (recent feed) + /api/v1/blocks/{ref} (numeric block_number or
  // 0x block_hash) — never written as files.
  /^blocks\.json$/,
  // Block-production analytics summary, computed live from the blocks store tier at
  // /api/v1/blocks/summary — never a file.
  /^blocks\/summary\.json$/,
  // Per-network capability matrix (#8699): derived at request time from the
  // router's own mainnet-only predicate at /api/v1/networks — never a file.
  /^networks\.json$/,
  // Spec-version transition timeline (#4316/3.1), computed live from the blocks
  // store tier at /api/v1/runtime — never a file.
  /^runtime\.json$/,
  // One runtime version, computed live at /api/v1/runtime/{spec_version} from
  // the same store -- never a file.
  /^runtime\/(?:\d+|\{spec_version\})\.json$/,
  /^blocks\/(?:\d+|0x[0-9a-fA-F]{64}|\{ref\})\.json$/,
  // Per-block extrinsics sub-resource (#1845): computed live from the extrinsics
  // store tier at /api/v1/blocks/{ref}/extrinsics — never written as a file.
  /^blocks\/(?:\d+|0x[0-9a-fA-F]{64}|\{ref\})\/extrinsics\.json$/,
  // Per-block events sub-resource (#1852): computed live from the account_events
  // store tier at /api/v1/blocks/{ref}/events — never written as a file.
  /^blocks\/(?:\d+|0x[0-9a-fA-F]{64}|\{ref\})\/events\.json$/,
  // Block-explorer extrinsic tiers (#1345 second slice): computed live from the
  // extrinsics store tier at /api/v1/extrinsics (recent feed) + /api/v1/extrinsics/{hash}
  // (0x extrinsic_hash or composite block-index ref) — never written as files.
  /^extrinsics\.json$/,
  /^extrinsics\/(?:0x[0-9a-fA-F]{64}|\d+-\d+|\{hash\})\.json$/,
  // Sudo-call feed (#4310/2.2): the extrinsics feed hardcoded to
  // call_module='Sudo' — computed live from the same store tier, never a file.
  /^sudo\.json$/,
  // AdminUtils config-change feed (#4310/2.3): the extrinsics feed hardcoded
  // to call_module='AdminUtils' — computed live from the same store tier, never
  // a file.
  /^governance\/config-changes\.json$/,
  // Chain analytics (#1987-#1990): network-activity / call-mix / signer-leaderboard
  // / fee-market aggregates computed live from the extrinsics + blocks store tiers at
  // /api/v1/chain/* — never files.
  /^chain\/activity\.json$/,
  /^chain\/calls\.json$/,
  /^chain\/signers\.json$/,
  /^chain\/fees\.json$/,
  /^chain\/transfers\.json$/,
  /^chain\/transfer-pairs\.json$/,
  // Native-TAO transfers per UTC day, computed live from the chain core's
  // transfer spans at /api/v1/chain/transfers/daily -- a baked copy would
  // freeze a series that gains a day every midnight.
  /^chain\/transfers\/daily\.json$/,
  // Network-wide cross-subnet capital flow, computed live from the account_events
  // stake stream at /api/v1/chain/stake-flow — never a file.
  /^chain\/stake-flow\.json$/,
  // The v440 emission decomposition (#8744): reconstructed live from the
  // economics tier's pinned per-subnet inputs at /api/v1/chain/emission-pipeline
  // — never a file. A committed copy would be worse than none here, since every
  // share in it is only interpretable against the block it was pinned to.
  /^chain\/emission-pipeline\.json$/,
  // The deregistration order (#10285): computed live from the same pinned
  // economics tier at /api/v1/chain/deregistration-ranking — never a file.
  // A committed copy would be worse than none, because immunity is judged
  // against the block the reads were pinned to; served from a stale file, a
  // subnet that has since left its immunity window still reads as protected.
  /^chain\/deregistration-ranking\.json$/,
  // TAO's supply, emission and halving schedule: computed live from the
  // economics capture's issuance at /api/v1/chain/tokenomics -- never a file.
  // A committed copy would freeze the issuance it derives the halving from.
  /^chain\/tokenomics\.json$/,
  // The AI-native layer (#9092), all three computed live and never files:
  // a grounded answer over retrieved surfaces (/api/v1/ask), embedding-ranked
  // discovery (/api/v1/search/semantic), and a catalog-resolved probe of one
  // registered surface (/api/v1/surfaces/{surface_id}/verify). Each response is
  // specific to its request -- a committed copy would answer someone else's
  // question.
  /^ai\/ask\.json$/,
  /^ai\/search-semantic\.json$/,
  /^surfaces\/[^/]+\/verify\.json$/,
  // The two per-CALLER record routes documented by #9967: one webhook
  // subscription and one alert trigger. Same argument as the three above, and
  // a stronger one -- these are not merely request-specific, they are
  // caller-specific and token-authenticated. A committed copy would be
  // someone else's subscription baked into a public file.
  /^webhooks\/subscriptions\/[^/]+\.json$/,
  /^alerts\/triggers\/[^/]+\.json$/,
  // Network-wide rolling 24h buy/sell alpha-volume leaderboard, computed live from the
  // account_events stake stream at /api/v1/chain/alpha-volume — never a file.
  /^chain\/alpha-volume\.json$/,
  // Network-wide validator weight-setting activity across every subnet, computed live from
  // the account_events WeightsSet stream at /api/v1/chain/weights — never a file.
  /^chain\/weights\.json$/,
  // Network-wide weight-setter leaderboard, computed live from the account_events WeightsSet
  // stream at /api/v1/chain/weights/setters — never a file.
  /^chain\/weights\/setters\.json$/,
  // Every subnet's live registration/burn cost, ranked (#9399), computed from ONE
  // state_queryStorageAt against the chain at /api/v1/chain/burn — never a file. A
  // build-time bake would serve a price the registration auction has already moved,
  // which is the whole reason the live route caches for only 120s.
  /^chain\/burn\.json$/,
  // Network-wide axon-serving announcement activity across every subnet, computed live from
  // the account_events AxonServed stream at /api/v1/chain/serving — never a file.
  /^chain\/serving\.json$/,
  // Network-wide Prometheus-endpoint serving activity across every subnet, computed live from
  // the account_events PrometheusServed stream at /api/v1/chain/prometheus — never a file.
  /^chain\/prometheus\.json$/,
  // Network-wide axon-removal activity across every subnet, computed live from
  // the account_events AxonInfoRemoved stream at /api/v1/chain/axon-removals — never a file.
  /^chain\/axon-removals\.json$/,
  // Network-wide neuron-registration activity across every subnet, computed live from
  // the account_events NeuronRegistered stream at /api/v1/chain/registrations — never a file.
  /^chain\/registrations\.json$/,
  // Network-wide neuron-deregistration activity across every subnet, DERIVED from UID
  // reuse in the NeuronRegistered stream by a scheduled projection (#9307) at
  // /api/v1/chain/deregistrations — never a file.
  /^chain\/deregistrations\.json$/,
  // Network-wide stake-movement (re-delegation) activity across every subnet, computed live from
  // the account_events StakeMoved stream at /api/v1/chain/stake-moves — never a file.
  /^chain\/stake-moves\.json$/,
  // Network-wide stake-transfer (between-coldkeys) activity across every subnet, computed live from
  // the account_events StakeTransferred stream at /api/v1/chain/stake-transfers — never a file.
  /^chain\/stake-transfers\.json$/,
  // Network-wide concentration aggregated across every subnet's neurons, computed
  // live from the neurons store at /api/v1/chain/concentration — never a file.
  /^chain\/concentration\.json$/,
  // Every subnet RANKED by one lens of its distribution (#9717), computed live
  // from the same neurons store read the aggregate above performs — never a file.
  /^chain\/concentration\/subnets\.json$/,
  // Network-wide reward distribution & score spread, computed live from the
  // neurons store tier at /api/v1/chain/performance — never a file.
  /^chain\/performance\.json$/,
  // Network-wide idle-stake rollup (#6789), computed live from the neurons store
  // tier at /api/v1/chain/idle-stake — never a file.
  /^chain\/idle-stake\.json$/,
  // Network-wide recent subnet-identity-change feed, computed live from the
  // subnet_identity_history store tier at /api/v1/chain/identity-history — never a file.
  /^chain\/identity-history\.json$/,
  // Network-wide emission yield (return rate), computed live from the neurons store
  // tier at /api/v1/chain/yield — never a file.
  /^chain\/yield\.json$/,
  // Network-wide validator-set turnover across every subnet, computed live from the
  // neuron_daily store rollup at /api/v1/chain/turnover — never a file.
  /^chain\/turnover\.json$/,
  // the chain core's events: the recent-events feed, the
  // per-block all-events list, and the activity-stats aggregate are served live
  // by the dedicated data Worker at /api/v1/chain-events* — never written as
  // files. R2-only so the contract maps a schema without the build expecting a
  // committed/staged artifact (mirrors the sibling live D1 routes).
  /^chain-events\.json$/,
  // The bulk export (#11600). Same reader, same rows, same never-written
  // status: computed per request from the lakehouse, so it tiers R2-only for
  // exactly the reason its free twin above does.
  /^export\/chain-events\.json$/,
  /^chain-events\/stats\.json$/,
  /^blocks\/(?:\d+|0x[0-9a-fA-F]{64}|\{ref\})\/chain-events\.json$/,
  // Network-wide economics time series (#1307): aggregated live per UTC day from
  // the subnet_snapshots store rollup at /api/v1/economics/trends — never a file.
  /^economics\/trends\.json$/,
  /^registry\/leaderboards\.json$/,
  // Cross-subnet comparison (#1664), composed live from registry projections +
  // the economics tier + D1 at /api/v1/compare — never written as a file. R2-only
  // like its sibling live routes so the contract maps a schema to the route
  // without the build expecting a committed/staged artifact.
  /^compare\.json$/,
  // Validator-side comparison (#6325), composed live from the neurons tier at
  // /api/v1/compare/validators — never written as a file. Same R2-only
  // reasoning as its subnet-side sibling above.
  /^compare\/validators\.json$/,
  // Several accounts' balances at one block, read live from typed state at
  // /api/v1/accounts/balances. Never written as a file.
  /^accounts\/balances\.json$/,
  // Per-domain rollup overview (#6749), composed live from the subnets index
  // + economics tier at /api/v1/domains — never written as a file. Same
  // R2-only reasoning as /api/v1/compare above.
  /^domains\.json$/,
  // Per-domain rollup for one tag (#6749), composed live at
  // /api/v1/domains/{tag}/summary — never written as a file. Matches both a
  // resolved tag and the literal `{tag}` template, mirroring the
  // `(?:\d+|\{netuid\})` dual-pattern convention used throughout this list.
  /^domains\/(?:[a-z-]+|\{tag\})\/summary\.json$/,
  // RPC reverse-proxy usage analytics (B3), computed live from the store telemetry at
  // /api/v1/rpc/usage — never written as a file.
  /^rpc\/usage\.json$/,
  // Per-subnet agent capability catalog (full service detail) — large, built.
  /^agent-catalog\/(?:\d+|\{netuid\})\.json$/,
  /^metagraph\/latest\.json$/,
  /^profiles\/(?:\d+|\{netuid\})\.json$/,
  /^providers\/[^/]+\.json$/,
  /^providers\/[^/]+\/endpoints\.json$/,
  /^review-queue\.json$/,
  /^review\/enrichment-evidence\.json$/,
  /^review\/enrichment-targets\.json$/,
  /^review\/gaps\/(?:\d+|\{netuid\})\.json$/,
  /^rpc\/pools\.json$/,
  /^rpc-endpoints\.json$/,
  /^schemas\/(?!index\.json$).+\.json$/,
  // Per-surface captured live fixtures (issue #352) — R2-only like the schema
  // detail. The fixtures.json INDEX is R2-only too: it's only ever populated by
  // the production capture step, so a committed/dual copy is always the empty
  // no-capture build — and dual artifacts serve ASSETS-first, so the populated R2
  // index was never read (the index served fixture_count:0 while the R2 bodies
  // served fine). R2-only makes the index serve from R2 like the bodies.
  /^fixtures\/.+\.json$/,
  /^fixtures\.json$/,
  /^source-health\.json$/,
  /^source-snapshots\.json$/,
  /^subnets\/(?:\d+|\{netuid\})\.json$/,
  /^surfaces\/(?:\d+|\{netuid\})\.json$/,
  /^verification\/latest\.json$/,
  /^verification\/subnets\/(?:\d+|\{netuid\})\.json$/,
  // High-churn data moved out of git (ADR 0001): derived from committed inputs +
  // live enrichment, built to dist/, served from R2 + edge cache, never
  // committed. ~4.3 MB of per-refresh churn eliminated. Their readers are
  // tier-aware (artifactFilePath / kv-publish) or tolerate a null (sync-summary).
  // (build-summary/r2-manifest and subnets/coverage stay dual — they feed
  // ci-verify/publish against a committed baseline.)
  // changelog.json (#1003): a diff-against-self "what changed since last publish"
  // feed. Committing it made bulk seed-refreshes non-reproducible (#998 v2) —
  // its content is a diff of the (live-enriched, non-deterministic) data seeds,
  // so a fresh rebuild never matched the committed copy. Now R2-only: built to
  // dist/, served from R2; its diff baseline is still the committed subnets/
  // coverage seeds (unchanged), and dispatch-webhooks reads it tier-aware.
  /^changelog\.json$/,
  // Agent-facing data indexes moved out of git (#1003, ADR-0006 end state): the
  // capability catalog, the AI-resources index, and the cross-network lineage
  // map. Live-data/registry-derived and served tier-aware from R2; only the
  // reproducible contract (openapi/types/contracts/api-index/schemas-index) and
  // the prober's operational-surfaces list (DUAL — see below) stay committed.
  /^agent-catalog\.json$/,
  /^agent-resources\.json$/,
  /^lineage\.json$/,
  // The live-data seeds (#1003): the chain-snapshot subnet index + the coverage
  // rollup. Non-reproducible (live-enriched), so they drove the bulk-refresh
  // reproducibility wall (#998). Now R2-only; the changelog's "since last
  // publish" diff is computed at publish time against the previous R2 publish
  // (scripts/build-changelog.ts), not a committed baseline.
  /^subnets\.json$/,
  /^coverage\.json$/,
  /^coverage-depth\.json$/,
  // #1009: per-subnet validator/economic entity. Pure chain-state (stake,
  // emission share, registration cost) that changes every block — republished
  // each sync, never a committed seed.
  /^economics\.json$/,
  // Build STATS digest (#1003): machine-derived counts/sizes/inventory — not
  // infra-critical (nothing requires it committed); served at /api/v1/build from
  // R2. (r2-manifest.json stays committed as publish infrastructure — the
  // upload/kv/verify pipeline reads it like a lockfile.)
  /^build-summary\.json$/,
  /^curation\.json$/,
  // Community-contributable entity labels (#6737/#6738): built from
  // registry/entities/<ss58>.json at deploy time, same R2-only tier as
  // providers.json above.
  /^entities\.json$/,
  /^evidence-ledger\.json$/,
  /^freshness\.json$/,
  /^gaps\.json$/,
  /^profiles\.json$/,
  /^providers\.json$/,
  /^registry-summary\.json$/,
  /^review\/adapter-candidates\.json$/,
  /^review\/curation\.json$/,
  /^review\/enrichment-queue\.json$/,
  /^review\/gap-priorities\.json$/,
  /^review\/maintainer-decisions\.json$/,
  // Per-subnet completeness scores + gaps (#1010): build-generated, large
  // (350 KB–1 MB), high-churn — R2-only like its review/ siblings above. It was
  // mis-tiered as git (committed) only because it was absent from BOTH pattern
  // lists, so the reproducibility gate treated its rebuild as an unexpected
  // committed change and rejected the refresh (#998 v1). Now R2-only: built to
  // dist/ + served from R2, never committed.
  /^review\/profile-completeness\.json$/,
  /^schema-drift\.json$/,
  /^search\.json$/,
  // Slim companion to search.json: the same documents without the per-document
  // `tokens` keyword blobs, for fast browser typeahead/listing. Derived from the
  // same live-enriched registry data as search.json, so it is R2-only too.
  /^search-index\.json$/,
  /^surface-aliases\.json$/,
  /^surfaces\.json$/,
  // The rendered Open Graph card (#6502): built at publish time
  // (scripts/refresh-og-image.ts, Node context) from the same live stats as
  // registry-summary.json above, so it's R2-only too -- served by the live
  // Worker's /og.png route via a plain binary R2 read (src/og-image.ts).
  ...OG_IMAGE_FILE_NAMES.map(
    (name) => new RegExp(`^${name.replaceAll(".", "\\.")}$`),
  ),
];

// Committed to git (and mirrored to R2): the low-churn, consumer-facing API
// contract plus the small coverage "shop window". These only change when the
// API/schema changes — exactly what belongs in version control.
export const DUAL_PATTERNS: RegExp[] = [
  /^api-index\.json$/,
  // r2-manifest.json: the publish MANIFEST (what's in R2 + per-artifact hashes),
  // read by the upload/kv/verify pipeline — kept committed as publish
  // infrastructure (like a lockfile). build-summary (build stats) + changelog
  // moved to R2-only (#1003); only the reproducible contract + this manifest
  // remain committed.
  /^r2-manifest\.json$/,
  /^contracts\.json$/,
  /^openapi\.json$/,
  /^schemas\/index\.json$/,
  /^types\.d\.ts$/,
  // The cron prober's own input list. It is deterministic (probe-enabled overlay
  // surfaces, sorted, with a fixed-epoch generated_at), so it is committable like
  // the contract files. #1017 made it R2-only, which created a SPOF: the prober
  // reads it ASSETS-first then R2, but with no committed copy the ASSETS read
  // 404s and the prober depends on the data publish's R2 latest/ surviving — so a
  // publish outage eventually freezes the *live* health tier too. DUAL (committed
  // + R2-mirrored) decouples the prober from the publish: its ASSETS read always
  // succeeds from the deployed bundle. #9096 added the hourly cron store in
  // front of both tiers, so the committed copy is now purely the cold-start
  // SEED it was always meant to be — the freshness of what the prober actually
  // probes no longer depends on this file moving.
  /^operational-surfaces\.json$/,
];

// R2-preferred dual artifacts: served from the fresh published R2 copy, falling
// back to the committed baseline when R2 is cold (see workers/storage.ts).
//
// subnets/coverage were the original members and moved to plain R2-only (#1003),
// leaving this empty as an extension point. #8658 is the case it was kept for.
const R2_PREFERRED_DUAL_PATTERNS: RegExp[] = [
  // The committed index is a build seed. Read the published index alongside
  // the schema documents captured in the same run (#14196).
  /^schemas\/index\.json$/,
  // #8658: the prober's input list and `call_subnet_surface`'s resolution
  // catalog. ASSETS-first made these two artifacts disagree about what is
  // probe-enabled and callable:
  //
  //   * GET /api/v1/surfaces serves surfaces.json from R2, republished on every
  //     data publish, so it reflects the newest candidate discovery.
  //   * operational-surfaces.json was read ASSETS-first, i.e. the COMMITTED
  //     copy, refreshed only by the hourly sync-operational-surfaces bot PR
  //     from the committed inputs (that lane is retired — #9096 replaced it
  //     with the hourly Worker cron in src/operational-surfaces-sync.ts, which
  //     writes the `generated/operational-surfaces.json` R2 store the prober
  //     now reads before anything else).
  //
  // Between those two cadences the live registry advertised surfaces the
  // callable catalog had never heard of: 10 of them measured on 2026-07-29 --
  // all `probe.enabled: true`, `public_safe: true`, callable kinds -- which
  // were therefore never health-probed AND returned an error from
  // `call_subnet_surface`, while 4 that had left the registry were still being
  // probed. Both artifacts are built in the SAME `npm run build` and agree
  // exactly there (verified: 617 == 617, zero drift either way, enforced now by
  // scripts/validate-operational-surface-parity.ts). The divergence was purely
  // which COPY each reader got.
  //
  // This does NOT reintroduce the #1017 SPOF that made the file committed in
  // the first place. R2-preferred is not R2-only: workers/storage.ts falls back
  // to the ASSETS copy whenever the R2 read fails, so the prober still has a
  // guaranteed cold-start list from the deployed bundle during a publish
  // outage. It just prefers the current one when there is one.
  /^operational-surfaces\.json$/,
];

export function isR2PreferredDualArtifactPath(
  artifactPath: string = "",
): boolean {
  const normalized = artifactRelativePath(artifactPath);
  if (
    artifactStorageTierForRelativePath(normalized) !==
    ARTIFACT_STORAGE_TIERS.dual
  ) {
    return false;
  }
  return R2_PREFERRED_DUAL_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function artifactRelativePath(artifactPath: string = ""): string {
  const value = String(artifactPath);
  const normalized = value.replace(/^\/+/, "");
  if (value.startsWith("/") && normalized.startsWith("metagraph/")) {
    return normalized.replace(/^metagraph\//, "");
  }
  return normalized;
}

export function isGeneratedPublicArtifactRelativePath(
  relativePath: string = "",
): boolean {
  const normalized = artifactRelativePath(relativePath);
  return DUAL_PATTERNS.some((pattern) => pattern.test(normalized));
}

// Friendly key segments for the non-default Bittensor networks. Their data lives
// under metagraph/{prefix}/... and is R2-only (never committed) — the mainnet
// (finney) registry stays unprefixed and keeps its existing dual/git/r2 tiers.
export const NETWORK_KEY_PREFIXES = ["testnet", "local"];

export function artifactStorageTierForRelativePath(
  relativePath: string = "",
): ArtifactStorageTier {
  const normalized = artifactRelativePath(relativePath);
  // Non-default network artifacts (testnet/…, local/…) are R2-only regardless of
  // what the unprefixed equivalent would be — secondary-network data is large and
  // sparse, so it is never committed to git.
  if (
    NETWORK_KEY_PREFIXES.some((prefix) => normalized.startsWith(`${prefix}/`))
  ) {
    return ARTIFACT_STORAGE_TIERS.r2;
  }
  if (R2_ONLY_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return ARTIFACT_STORAGE_TIERS.r2;
  }
  if (isGeneratedPublicArtifactRelativePath(normalized)) {
    return ARTIFACT_STORAGE_TIERS.dual;
  }
  return ARTIFACT_STORAGE_TIERS.git;
}

export function artifactStorageTierForPath(
  artifactPath: string = "",
): ArtifactStorageTier {
  return artifactStorageTierForRelativePath(artifactRelativePath(artifactPath));
}

export function schemaDetailArtifactRelativePath(
  artifactPath: string = "",
): string | null {
  const relativePath = artifactRelativePath(artifactPath);
  if (!relativePath || relativePath === "schemas/index.json") {
    return null;
  }
  if (!relativePath.startsWith("schemas/") || !relativePath.endsWith(".json")) {
    return null;
  }
  if (relativePath.includes("\\")) {
    return null;
  }
  const segments = relativePath.split("/");
  if (
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    return null;
  }
  return relativePath;
}

export function isR2OnlyArtifactPath(artifactPath: string = ""): boolean {
  return artifactStorageTierForPath(artifactPath) === ARTIFACT_STORAGE_TIERS.r2;
}
