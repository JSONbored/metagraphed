# Root basket capture and contract (market store)

The Root basket routes (`/api/v1/chain/baskets`, `/api/v1/validators/{hotkey}/basket`,
`/api/v1/validators/{hotkey}/basket/history`, `/api/v1/chain/baskets/returns`, `/api/v1/chain/baskets/coverage`,
`/api/v1/subnets/{netuid}/baskets`) are served from the market
store (migration 0078, indexes 0103, capture receipts 0104). This page is the contract for that store: what it holds, how a capture is
taken, and what it does not claim. The `app.root_basket_*` receiver (migrations 0020, 0021, 0046,
[root-basket-capture-receiver.md](root-basket-capture-receiver.md)) stays a storage contract with no scheduled
producer; when a market store is bound the routes never read it.

## What the runtime provides

The capture reads finney at one finalized block hash per pass (the chain-gamma capture, `src/market-capture.ts`):

- `BetaBasketRuntimeApi.get_all_validator_baskets`: one call, no paging. Each fund is a hotkey, realizable and spot
  NAV, shares, lifetime deposits and redemptions (rao) and its holdings (netuid, alpha, spot and realizable rao).
- `BetaBasketRuntimeApi.get_all_beta_pricing`: paged, 255 funds a page, cursor-chained, at most 64 pages. Each mark
  is a U64F64 kept exactly as numeric (served as Q64.64 bits), with the fund's baseline `first_block` and
  provisional flag.
- `SubtensorModule.BasketTradingFrozen`: listed whole.
- The chain sample (`market.chain_samples`): block hash, runtime spec, root basket NAV and the bag and stake index
  levels with `BasketTradingEnabled`, at every pass.

The runtime in service (spec 497) exposes no target weights, so `targets_count` is null and `targeted` is an empty
list: no targets is a measurement of the runtime, held apart from no holdings (`holdings_count`, which is measured).

## A capture is whole or it is not written

`loadBaskets` returns no capture when any part of it did not read: the fund list, any pricing page, a cursor still
open at the page cap, or the frozen-fund listing. A partial read never becomes a complete-looking generation. The
fund samples and the holdings they value are written in one transaction (`writeBasketSamples` with its holdings),
so a capture's funds are never held without its holdings. Fund samples are hourly (`BASKET_SAMPLE_SPACING`, 300
blocks); a pass inside the hour writes neither.

## The receipt

Each capture records, on the chain sample that is its identity (`market.chain_samples`, migration 0104), the funds
the runtime listed, the fund samples it wrote, how many funds carried a pricing mark, the holdings the summaries listed,
the holding rows it wrote, and the pricing pages it followed. The receipt is written in the capture's own transaction,
so it exists only for a capture that committed whole, and every route's `capture.receipt` serves it with `complete`
(received equals expected for funds and holdings). A capture taken before the receipt existed serves `receipt: null`.

Every read of one capture names the same finalized hash, and the runtime's `specVersion` is read before the first and
after the last. A capture whose spec is unknown, or differs between the two reads, is refused. A timeout on any read
throws; the capture counts it and writes no basket sample.

## The 600-block index refresh

The bag and stake index levels the pricing marks are struck against are not computed per read. The runtime keeps a
published index snapshot (`BetaIndexSnapshot`) that a paged background sweep rebuilds: at most 256 rows of work per
block, and a new pass starts only when the published snapshot is absent or at least 600 blocks old
(`BETA_INDEX_REFRESH_INTERVAL_BLOCKS`, about two hours; subtensor `pallets/subtensor/src/staking/beta_pricing.rs`).
Every pricing page and position read marks against that one snapshot, so:

- the chain sample's `bag_index` and `stake_index` and every fund's marks at one capture come from the same snapshot;
- the levels move in steps, once per completed pass, so an hourly sample usually repeats the previous level and a step
  appears up to 600 blocks plus one pass after the pool moves that caused it;
- a fund stamped or retired during a pass may miss that period's relative; the runtime treats this as benign, because
  the snapshot is display state and never moves money;
- the capture's own 600-block `stale` bound is a separate rule: it measures how far the served capture is behind the
  chain sampler, not the age of the runtime's index snapshot.

## Returns: fixed, custom and shared periods

A return is the ratio of one series sampled at two blocks, as the runtime defines it (subtensor
`beta_pricing.rs`): the root staker's is `BasketTwr(t1) / BasketTwr(t0) - 1`, the basket holder's
`display_price(t1) / display_price(t0) - 1`. Deposits and redemptions mint and burn at NAV, so they move NAV, shares
and the `deposited`/`redeemed` watermarks but neither series; a dividend compounds `BasketTwr` only; an alpha
repricing moves the display price only, because the TWR is locked at deposit-time pricing. A revived fund starts a
new life at par with a new `first_block`, and no return spans two lives. `tests/validator-basket-history.test.ts`
holds a golden fixture for each of these.

- The history route's 1d/7d/30d windows end at the fund's newest sample. `?block_start` (and an optional
  `?block_end`) adds a `custom` window: each end is the newest sample at or before its target, within the
  600-block baseline tolerance, read through two primary-key lookups, so a custom window is not bounded by the
  points' 30-day span. Every window names `target_start_block` and `target_end_block` beside the samples it used.
- `/api/v1/chain/baskets/returns` is the shared benchmark: one start and one end sample block for every fund (the
  newest sampled blocks at or before each target), a 1d/7d/30d window before the end or a custom `block_start`.
  Every fund is sampled at every capture block, so a shared block is a real sample of each fund alive then. A fund
  without a sample at both is named (`not_sampled_at_start`, `not_sampled_at_end`) and never given a shorter
  period. Ranking on `rank_by` puts served returns on non-provisional ends first and provisional ones after them,
  flagged; a fund without a return is not ranked.

## The backfill report

`/api/v1/chain/baskets/coverage` is the store's own account of its history: the oldest sampled block (one index
probe), and over the history span before the newest capture (`span_from_block`, the 30-day window plus the baseline
tolerance) how many blocks it sampled and every hole wider than the baseline tolerance between consecutive sampled
blocks (newest first, 64 listed, the whole count and the widest beside them); with each fund at the newest capture
and its oldest sample (one primary-key probe each). One fund's lives and holes over the same span, beside its oldest
sample, are its history route's `coverage`. These are measured from the stored rows on every request, never written
down here, so the report cannot go stale. Every read is bounded by the span, the fund cap or one probe, so a request
costs the same however old the store or the fund is; both routes spend the caller's data budget before the store is
read.

Where history comes from, and what it costs:

- The head is the chain-gamma capture's, hourly. Older history is the private poller's archive walk: it reads the
  store's sampled range (`GET /api/v1/internal/market-sync/basket-samples`) and walks an archive node backward from
  the oldest sample, posting one basket sample per hourly block (`POST .../basket-samples`).
- One walked block costs the reads one capture makes at that block's hash: `get_all_validator_baskets` once, the
  pricing pages (255 funds a page, at most 64), `BasketTradingFrozen` listed whole, and the runtime spec read twice.
  No new product or paid service is involved: the archive node and the poller are the fleet's own.
- Nothing older than the runtime that first exposed `BetaBasketRuntimeApi` can be recovered, and no fund has a
  sample before its own first share mint (its `first_block`). Where the walk has not reached, or an archive read
  failed, the report shows the hole; the routes serve the sparse history that exists and say so in each window's
  status. Nothing is interpolated or fabricated.

## Staleness

Every route's `capture` names `newest_chain_block` (the newest chain sample) and `stale`: true when the served
capture is more than 600 blocks (two hourly samples) behind it. A capture that did not read whole leaves the previous
complete one serving, and `stale` says so instead of the routes going dark.

## Funds that leave, zero shares and positions

- Holdings are replaced whole per capture (stale sweep): a holding the runtime no longer lists is gone from the next
  capture. `state.basket_holdings` keeps each holding's validity range.
- A fund the runtime stops listing is absent from the newest capture; its samples stay in `market.basket_samples`
  and its history route still answers them. Zero shares are stored (`shares` admits 0).
- Fund life is the pricing baseline `first_block`; a changed baseline breaks a return window (`fund_life_changed`)
  instead of joining two lives. `'0'` is the provisional placeholder and is served as null.
- Holder positions are not captured (owner decision, 2026-12-03): they are read live per account
  (`/api/v1/accounts/{ss58}/baskets`, `src/runtime-api-reads.ts`) and cost no storage. `get_beta_portfolio` visits
  at most 256 of the account's staking relationships with no cursor, so the answer carries the account's
  `StakingHotkeys` count from the same block and `beta_positions_complete: false` past 256: an incomplete list is
  labelled, never presented as the whole portfolio. Position discovery beyond the account's own staking
  relationships is out of scope until the runtime offers a complete enumeration.

## Keys, indexes, retention and rollback

- Keys: `basket_samples (hotkey, block_number)`, `basket_holdings_latest (hotkey, netuid)`, `chain_samples
(block_number)`. Indexes: `basket_samples_block`, `basket_holdings_latest_netuid (netuid, spot_tao DESC, hotkey)`
  and `basket_holdings_latest_block` (0103).
- Retention: fund samples are kept (one row per fund per hour); the history route reads a 30-day span capped at
  1,500 points, and the funds list is capped at 2,048.
- Plans: every basket read walks an index, never a sequential scan of `basket_samples`: one fund's span, lives,
  holes and custom-window samples on the primary key; a shared period's blocks and rows and the store's sampled
  blocks (a loose index scan, one probe per block) on `basket_samples_block`. `tests/basket-reads.tsdb.ts` holds
  each plan to that on a synthetic store of a few hundred thousand rows in TimescaleDB.
- Rollback: the migrations are additive and forward-only. Rolling a reader back is a code revert; no capture data is
  rewritten, so a revert needs no data rollback.
