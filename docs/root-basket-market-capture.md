# Root basket capture and contract (market store)

The Root basket routes (`/api/v1/chain/baskets`, `/api/v1/validators/{hotkey}/basket`,
`/api/v1/validators/{hotkey}/basket/history`, `/api/v1/subnets/{netuid}/baskets`) are served from the market
store (migration 0078, indexes 0103). This page is the contract for that store: what it holds, how a capture is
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
- Rollback: the migrations are additive and forward-only. Rolling a reader back is a code revert; no capture data is
  rewritten, so a revert needs no data rollback.
