# ADR 0025 — On-chain TAO/USD index: composed through ETH, read from chain state

- **Status:** Proposed
- **Supersedes:** [ADR 0024](0024-first-party-tao-usd-index.md) — same goal, different basis.
- **Date:** 2026-07-31
- **Amended:** 2026-12-03 (MET-7458) — a third, direct wTAO/USDC pool, a two-of-three quorum,
  and 30-minute TWAP reads. See [the amendment](#amendment-2026-12-03-met-7458); it overrides
  decisions 1, 3 and 4 where they differ.
- **Relates to:** #8598 / #8599 (the survey whose findings forced this),
  #8600–#8602 (the implementation chain), #8603 (monitoring),
  `src/price-at-tx.ts` (the `price_basis` convention this extends).

## Context

ADR 0024 decided to aggregate centralised-exchange tickers. #8599's survey then
established two facts that make that basis untenable, and one that makes a
better basis available.

**Every surveyed venue explicitly prohibits this use.** Not silence —
prohibition. Coinbase's Market Data Terms define "Derived Works" and bar
redistributing them absent written consent. Kraken's Global Terms §8–9 prohibit
automated extraction and commercial exploitation of "Our Content". KuCoin bars
derivative works and systematic collection for commercial interests. An API key
makes this worse rather than better: registering means affirmatively accepting
those terms.

**Two of the largest venues are unreachable anyway.** Binance and Bybit
geo-block US-hosted callers, and both our indexer box and a US Cloudflare edge
are US-hosted.

**Chain state has no terms of service.** Reading a public blockchain is
permissionless in a way no exchange API is, and it is first-party in exactly
the sense this project means everywhere else: our arithmetic over raw chain
data, verifiable by anyone who repeats the read.

## Decision

### 1. Basis: on-chain, composed through ETH

```
TAO/USD  =  (wTAO per WETH, from the deepest wTAO/WETH pool)
         ×  (WETH per USDC, from Uniswap v3 WETH/USDC)
```

**Why composed rather than direct.** The obvious route is a wTAO/USDC pool. It
is also the wrong one, measured 2026-07-31:

| path                                |        24h volume |
| ----------------------------------- | ----------------: |
| wTAO/USDC pools, all three combined |          \$81,000 |
| wTAO/WETH (deepest single pool)     |         \$361,684 |
| WETH/USDC (Uniswap v3 0.05%)        | **\$117,847,395** |

The ETH leg is **~1,455×** deeper than the entire USD-direct path. Composing
adds a second hop, and each hop is far better priced than the single hop it
replaces. The thin USDC pools also demonstrably misprice: the \$55k pool quoted
197.17 against a 195.5 consensus, +0.85%.

Verified end to end at the same instant: recomposition returns **195.68**
against a CEX range of 195.18–195.51 and a deep-USDC-pool print of 195.49.

### 2. Pool-selection criteria

Replaces ADR 0024's venue criteria entirely.

| #   | Criterion                 | Threshold                                           |
| --- | ------------------------- | --------------------------------------------------- |
| a   | Chain                     | Ethereum mainnet (where wTAO liquidity actually is) |
| b   | Pool liquidity            | **≥ \$250,000 TVL**                                 |
| c   | Pool 24h volume           | **≥ \$50,000**                                      |
| d   | Readable from chain state | reserves / `slot0`, no venue API                    |
| e   | Terms of service          | **not applicable — this is the point**              |

At the surveyed date this admits the wTAO/WETH pools at \$2.1M and \$297k, and
excludes the \$55k and \$296 dust pools that were mispricing.

### 3. Aggregation

**Liquidity-weighted median across qualifying wTAO/WETH pools**, then multiplied
by the ETH/USDC leg.

Weighting by **liquidity, not volume** — carried over from #8599's finding that
reported volume and real depth diverge badly, and reinforced here because pool
TVL is a directly observable on-chain quantity rather than a self-reported one.

Outlier rejection as ADR 0024 fixed it: reject a pool more than **2%** from the
unweighted median, name it in the payload, and never let rejection manufacture
a quorum.

### 4. Minimum-pool policy

**Two qualifying wTAO/WETH pools plus a healthy ETH leg.** Below that, publish
no value — `usd_per_tao: null`, `price_basis: "insufficient_pools"`.

Two rather than ADR 0024's three, because the population is different: there are
only two pools above the liquidity floor today, and the ETH leg is a single pool
so deep that its failure mode is "Ethereum is down", not "a venue is thin".

### 5. Cadence and staleness

Unchanged from ADR 0024: **60-second** cadence, **300-second** staleness
threshold, stale values still served with `stale: true` rather than withheld.

One addition: reads are taken **at a block height**, and that height is
published. A chain read is reproducible in a way an exchange ticker is not — a
reader can re-execute it against the same block and get the same number, which
is the strongest form of the honesty this project aims at.

### 6. wTAO is not TAO, and the index says so

The unavoidable cost of this basis. wTAO is a bridge-minted ERC-20 holding 1:1
parity by construction, not by arbitrage guarantee. A bridge incident would have
these pools confidently pricing a **different asset**.

Three mitigations, all required:

- `price_basis` is `wrapped_onchain_median` — never a bare "market price". A
  consumer is told the asset it was derived from.
- **Peg divergence is monitored** (#8603): a persistent gap between the
  wTAO-derived index and any independent reference is a bridge signal, and
  crossing a threshold marks the index `stale` rather than continuing to serve
  it as current.
- The disclaimer (decision 8) names the wrapping explicitly.

### 7. Honesty-label vocabulary

Extends `src/price-at-tx.ts`'s `price_basis` convention:

```ts
type FiatPriceBasis = "wrapped_onchain_median" | "insufficient_pools";

interface TaoUsdIndex {
  usd_per_tao: number | null; // null iff basis is "insufficient_pools"
  price_basis: FiatPriceBasis;
  block_number: number; // the height the read was taken at — reproducible
  observed_at: string; // ISO instant of observation, never of serving
  stale: boolean;
  pool_count: number; // qualifying pools that contributed
  pools_excluded: string[]; // pool addresses, named, never silently dropped
  eth_usd: number; // the anchor leg, published so the composition is checkable
}
```

`eth_usd` is published deliberately: the index is a product of two readings, and
a consumer that cannot see both cannot check either.

### 8. Disclaimer

> Informational index only. metagraphed's TAO/USD figure is computed from
> on-chain Uniswap pool state — wrapped TAO against ETH, composed with ETH
> against USDC — at a published block height. It prices **wrapped TAO**, not
> native TAO, and is not a settlement price, not a valuation, not investment
> advice, and not suitable as a pricing oracle.

Carried in the route description in `src/contracts.ts` (so it reaches OpenAPI,
the generated client, and the MCP tool description) and on any UI surface
displaying the figure.

### 9. The existing coinpaprika call

Unchanged from ADR 0024: **replaced by this index, then removed**, once the
index is live and has met decision 4's minimum for a sustained period. All three
consumers move in one change and `market.functions.ts` is deleted (#8602).

## Consequences

- **No terms-of-service exposure.** The index rests on public chain state, which
  nobody licenses.
- **No API keys, no rate-limit negotiation, no geo-blocks.** An Ethereum RPC is
  transport, not a data licence, and is replaceable — including by our own node.
- **Reproducible by a third party**, at a stated block height. This is stronger
  than anything the CEX basis could have offered.
- **We inherit bridge risk**, which the CEX basis did not have. Decision 6 is
  what keeps that honest rather than hidden.
- **Thinner than the CEX aggregate.** \$362k/day on the TAO leg against Kraken's
  \$308k book alone. The composition is what makes this acceptable; without the
  ETH leg it would not be.
- **#8599's venue survey is superseded as a venue list** but retained as the
  record of why the CEX basis was rejected.

## Open questions

- **An Ethereum RPC must be chosen** — public endpoint, provider, or our own
  node. It is transport rather than a data source, so it does not reopen the
  licensing question, but availability and rate limits are #8600's to settle.
- **Solana wTAO** (Wormhole Sunrise, May 2026) is a second venue for the TAO leg
  if its pools clear decision 2. Not included today: unmeasured, and younger
  than a 90-day history.
- **Historical backfill** — pool state is readable at any historical block, so
  unlike the CEX basis this index _can_ be backfilled. Whether it should be is
  #8600's call.

## Amendment 2026-12-03 (MET-7458)

### What failed

With only two pools above the floor, the quorum hung on the thinner one. The wTAO/WETH 0.3% pool
(`0x2982…`) held about \$250k: 759 wTAO and 71.3 WETH, valued in dollars, against a \$250,000
floor. On 2026-12-03 TAO and ETH drifted down and it crossed below at 05:26Z. The index then
published nothing on any tick until about 15:30Z: 0 of about 600, where every hour before had
priced. Its Mint/Burn logs show no liquidity moved across the crossing, so this was price drift,
and any fixed floor will be crossed again the same way. The pool had held \$297k at this ADR's
survey, with TAO near 195; on 2026-12-03 TAO was near 179.

Two more facts surfaced:

- **The two-pool median never used the second pool's price.** At 88% of the weight, the 1% pool's
  price was always the weighted median. The second pool only supplied the quorum.
- **The outlier rule could only stop publication, never reject one pool.** With two pools the
  median is their midpoint, so the rule could fire only when they were more than 4% apart, and
  then it removed both.

### Measured candidates, 2026-12-03

Every wTAO pool on Uniswap v3, Uniswap v2 and Sushi, read at the chain head:

| pool                       |         TVL | in-range depth, 2% move | 24h volume |  price | vs index |
| -------------------------- | ----------: | ----------------------: | ---------: | -----: | -------: |
| wTAO/WETH 1% `0x433a…`     | \$1,935,881 |               \$195,551 |     \$492k | 179.45 |        — |
| wTAO/WETH 0.3% `0x2982…`   |   \$250,716 |                 \$8,941 |     \$133k | 179.07 |   −0.21% |
| **wTAO/USDC 1% `0xf763…`** |   \$897,944 |                \$25,849 |     \$211k | 178.48 |   −0.54% |
| wTAO/USDC 0.3% `0x08c8…`   |   \$137,575 |                 \$3,735 |      \$83k | 178.12 |   −0.74% |

Every other pool (WETH 0.01% and 0.05%, the v2 WETH and USDC pairs, Sushi, USDT 1%) held under
\$25. Uniswap v4 pools were not enumerated.

### Decision 1, amended: the wTAO/USDC 1% pool is a direct-USD source

Decision 1 refused USDC pools because, on 2026-07-31, all three together traded \$81k a day and a
\$55k one mispriced by 0.85%. Neither fact describes the 1% pool today:

- its TVL is 3.6× the floor and its depth is 2.9× the 0.3% WETH pool's;
- its 24h volume is 4× criterion 2c's \$50k;
- its price sits 0.54% from the composed index, inside the 2% outlier band.

It is priced directly in USD (USDC = \$1, the anchor's own assumption), so it is also the one
source that does not share the ETH anchor's failure mode. The WETH pools are still composed
through the anchor, and the 0.3% USDC pool stays out: it is below the floor.

### Decisions 3 and 4, amended: two of three, with a true median

Each pool is priced in USD before aggregation, and the liquidity-weighted median and the 2%
outlier rule run on those USD prices. Publication needs two of the three pools.

- **Losing any one pool still prices.** The ETH anchor failing excludes both WETH pools, so the
  USDC pool alone is below quorum and nothing publishes.
- **An outlier is now rejected while the other two still price.** With three pools the
  unweighted median is a real pool's price rather than a midpoint.

### New decision 3a: every price is a 30-minute TWAP

Each pool's price, the anchor's included, is its own oracle's time-weighted mean tick over 1,800
seconds (`observe([1800, 0])`, rounded as Uniswap's OracleLibrary rounds it). `slot0` is no
longer read.

A spot read is the price at the end of the last block, which one block's trade can set. The
TWAP moves only by a price held against arbitrage for part of the window, and a push inside the
block being read contributes nothing.

A pool whose observation buffer cannot answer the whole window reverts (`OLD`). It is excluded
as `twap_unavailable` and is **never priced from spot**. No shorter window is substituted.

A pool writes at most one observation per block. With 12-second slots, a 1,800-second window
therefore needs at most 151 observations. Measured 2026-12-03:

- `slot0` at blocks 26,550,741 and 26,550,716;
- Swap, Mint and Burn logs over the 9,000 blocks before. These are the events that write an
  observation.

| pool                   | cardinality (next) | oldest observation | most writing blocks in any 150 |
| ---------------------- | -----------------: | -----------------: | -----------------------------: |
| anchor WETH/USDC 0.05% |          723 (723) |              3.3 h |             not needed (≥ 151) |
| wTAO/WETH 1%           |            60 (60) |        11.6–17.9 h |                             16 |
| wTAO/WETH 0.3%         |          128 (128) |             16.2 h |                             11 |
| wTAO/USDC 1%           |          300 (300) |             72.7 h |                             30 |

What the measurements show:

- **The anchor and the USDC pool always cover the window.** Each holds more than 151
  observations, so trading volume cannot exhaust it. In particular, a short buffer can never take
  out the anchor, and with it both WETH pools at once.
- **The two WETH pools are covered by a wide margin.** Their window runs out only if 60 (for the
  1% pool) or 128 (for the 0.3% pool) of 150 consecutive blocks write to them. The busiest
  30 minutes in 30 hours wrote 16 and 11.
- **No pool is spot-only**, so no fallback to a shorter window is built.
- Raising a pool's cardinality costs gas, so it is not done.

The per-pool `twap_unavailable` rate is measured over the first 24 hours live.

### Unchanged, and open

- The \$250k TVL floor stays.
- **Open:** a floor on in-range depth instead of `balanceOf` TVL. TVL counts liquidity outside
  the current range, which does not defend the price: the 0.3% WETH pool shows \$250k of TVL but
  \$8.9k moves it 2%. Deciding this needs depth history. The per-tick `pools` provenance holds
  each pool's TVL since 2026-08-02, but the API serves it only on `latest`, so measuring the
  history needs it served or otherwise readable.

## Links/resources

- [`docs/tao-usd-venue-survey.md`](../tao-usd-venue-survey.md) — the measurements
- Uniswap v3 WETH/USDC 0.05%: `0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640`
- wTAO/WETH (deepest): `0x433a00819C771b33FA7223a5B3499b24FBCd1bBC`
- wTAO/WETH 0.3%: `0x2982d3295a0e1a99e6e88ece0e93ffdfc5c761ae`
- wTAO/USDC 1% (amendment): `0xf763bb342eb3d23c02ccb86312422fe0c1c17e94`
