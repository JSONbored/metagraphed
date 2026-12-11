# REST x402 payments

The registry and ordinary reads remain available under their anonymous limits.
Eligible routes accept an optional payment for additional rate and quota
headroom. Each `GET /api/v1/export/chain-events` spends 60 units from the
caller's data rate budget and any applicable daily quota. The shared anonymous
data budget is 60 units over 60 seconds. The route-family policy lives in
`src/x402-pricing.ts`. OpenAPI describes each operation's payment behavior.

The API never holds a wallet key. It quotes a price, asks the configured
facilitator to verify a payment the payer signed, and asks the same facilitator
to settle it. Nothing in this service can sign, create or move a payment on its
own.

## Settings

The native API process reads these settings (`src/native-runtime-settings.ts`).
The shipped defaults take test payments on Base Sepolia only.

- `X402_PAY_TO` (default: the reviewed EVM recipient): where EVM payments
  settle. Absent means no payments at all.
- `X402_NETWORK` (default `eip155:84532`, Base Sepolia): the EVM leg's CAIP-2
  network.
- `X402_MAINNET_ENABLED` (default `false`): exactly `true` admits a mainnet leg,
  which is real money. Any other value keeps every mainnet network out of
  quotes, discovery and settlement.
- `X402_FACILITATOR_URL` (default unset, meaning
  `https://x402.org/facilitator`, which settles test networks): the facilitator
  base URL. A mainnet leg requires it to be set explicitly. It must be a plain
  `https` URL; anything else disables payments.
- `X402_PAY_TO_SOLANA` (default: the reviewed Solana recipient): where Solana
  payments settle.
- `X402_SOLANA_ENABLED` (default `false`): exactly `true` offers the Solana leg.
- `X402_NETWORK_SOLANA` (default Solana devnet): the Solana leg's CAIP-2
  network.

A mainnet leg (`eip155:8453`, `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`)
resolves only when `X402_MAINNET_ENABLED=true` and `X402_FACILITATOR_URL` are
both set. Naming a mainnet network alone selects nothing.

## Enabling Base mainnet through PayAI

Set, on the API process:

```sh
X402_NETWORK=eip155:8453
X402_MAINNET_ENABLED=true
X402_FACILITATOR_URL=https://facilitator.payai.network
```

Base mainnet native USDC is `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, with
the EIP-712 domain `USD Coin`, version `2`. The existing recipient is
unchanged.

PayAI's public facilitator settles Base mainnet `exact` v2 payments with no
account or API key while the receiving wallet has free credits (1,000 to start;
each Base settlement costs its published per-network rate in credits, a little
over one credit at the time of writing). When a wallet's free credits run out,
PayAI stops settling for it until credits are bought. This integration never
buys credits, sends PayAI credentials or creates an account: with credits
exhausted, a presented payment stays unsettled and its request answers `503
x402_settlement_pending` until the facilitator settles it. Buying credits is a
spending decision for the wallet owner. The public
`GET https://facilitator.payai.network/free-credits?payTo=<address>&network=eip155:8453`
reports whether a wallet still has free credits.

Before issuing a quote, the API reads the facilitator's `/supported` document
with a bounded body, a timeout and a short cache, and offers only the exact-v2
networks that lane supports without an API key. Solana's `feePayer` comes from
that response, never from a committed signer address.

Solana stays off (`X402_SOLANA_ENABLED=false`). Enabling it requires the
receiving wallet's native USDC associated token account to exist; PayAI does
not create it. Never request a wallet seed.

## Client flow and retries

1. Request the operation without a payment to use its anonymous budget.
   The export accepts the same filters as the paginated chain-event feed.
2. To buy additional headroom, check `/.well-known/x402` for the deployment's
   active payment networks. A rejected payment receives HTTP 402 with a direct
   JSON quote, also encoded as base64 JSON in `PAYMENT-REQUIRED`. Copy one
   entry from `accepts` unchanged into the v2 payment's `accepted` field and
   send the signed authorization as base64 JSON in `PAYMENT-SIGNATURE`.
3. On success, read the base64 JSON `PAYMENT-RESPONSE` settlement receipt.
   A receipt authorizes one paid operation. It is not a reusable access token.

Before submitting settlement, the API binds a verified signed-payment identity
to the exact HTTP method, full URL including query, and body bytes in its
PostgreSQL journal. It keeps the original facilitator URL and envelope so an
uncertain attempt is reconciled with the same bytes after a provider, network
or capability change. A conditional update grants paid execution once.
Consumed attempts keep the receipt permanently and discard the envelope.
An explicit payment returns `503` when settlement or its journal is
unavailable. An unpaid export still uses the anonymous budget.

| Response                        | Client action                                                                                                                                       |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400 malformed payment           | Correct the encoding or request before signing again.                                                                                               |
| 402 rejected payment            | Read the new quote and its error before preparing a replacement.                                                                                    |
| 409 `x402_payment_conflict`     | The same payment was bound to another request; do not reuse it for this operation.                                                                  |
| 409 `x402_payment_consumed`     | Read the saved receipt; the API will not execute the operation again.                                                                               |
| 429 `x402_payment_rate_limited` | Too many payment attempts from this address. After `Retry-After`, retry the identical request with the identical payment payload.                   |
| 503 `x402_settlement_pending`   | After `Retry-After`, retry the identical request with the identical payment payload. Do not create another payment while the outcome is unresolved. |
| 503 `x402_unavailable`          | Payment discovery, storage or a dependency is unavailable. Retry after the indicated delay.                                                         |

No pending or consumed response supplies a replacement quote. A network error
after settlement may leave a payment consumed without a delivered operation;
the saved receipt supports reconciliation, but the API does not promise
exactly-once result delivery or automatic refunds. It prioritizes preventing
another charge or repeated paid work on a replay.

## Storage and rollout

`migrations/postgres/0096_x402_payment_attempts.sql` creates
`app.x402_payment_attempts`, the private attempt journal. It is applied in the
native-bootstrap phase; the serving process writes it, and refuses to start
until its login holds the relation (`src/native-source-manifest.ts`). It is
internal settlement state and is never exported.

Passive checks may inspect `/.well-known/x402`, facilitator capabilities and
the unpaid export. They must not submit `/settle`, sign a payment, create a
receiving token account or buy credits. A real mainnet settlement is a
separate wallet-owner action and is not implied by a passing test.
