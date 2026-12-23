/**
 * The glossary behind every `<Definition term="…">` (#11606): one sentence
 * per term, the sentence a reader gets from the 16×16 "?" beside the term.
 * `definitions.test.ts` asserts every term used in TSX is defined here, so a
 * typo in a `term` prop fails the suite instead of rendering nothing.
 *
 * Keep each entry to one sentence, in plain words, ending with a full stop.
 */
export const DEFINITIONS = {
  // ── Summary-card labels (#11696) ──────────────────────────────────────────
  //
  // `FactCell` looks its label up here, so a term listed below grows a "?" on
  // every card that uses it, on every route, at once. Only the terms a reader
  // would actually stop at: a "?" beside "Providers" is noise, and noise is
  // what makes a help affordance get ignored where it matters.
  Nakamoto:
    "The fewest block authors who could halt the chain between them; higher is more decentralised.",
  "Head block": "The most recent block this indexer has seen.",
  "Block time": "How long the chain took between blocks over the window, at the median.",
  "Block time p50": "The median gap between blocks over the window; half were faster.",
  "Extrinsics per block": "How many signed calls the average block in this window carried.",
  Signers: "Distinct accounts that signed at least one extrinsic in the window.",
  "Top module": "The runtime pallet that submitted the most calls on this page.",
  "Most frequent": "The event kind the runtime emitted most often in the window.",
  "Est. APY": "Yield projected from recent rewards; it moves with emission and with stake.",
  Memberships: "Subnets this operator validates on; one hotkey can hold several.",
  "Memberships / permits":
    "Subnets this operator validates on, and how many of those carry a permit.",
  "Net flow": "Stake in minus stake out over the window; negative means the account is exiting.",
  "Permit floor": "The stake a hotkey needs right now to hold a validator permit here.",
  "Earning floor": "The stake a miner needs right now to earn anything on this subnet.",
  Slots: "UIDs in use against the subnet's cap; a full subnet deregisters to admit anyone new.",
  "Miners earning nothing":
    "The share of registered miners this subnet paid zero to over the window.",
  "Miners / Validators": "Registered neurons split by role; only permit-holders set weights.",
  Tempo: "Blocks between weight-setting rounds on this subnet.",
  "Pool liquidity": "TAO sitting in the subnet's alpha pool, backing its price.",
  "Chain buys": "Emission the chain itself spent buying alpha, rather than paying it out.",
  Paid: "Subnets the chain actually paid this block, against the number registered.",
  "RPC pools": "Managed endpoint pools a client can be routed to instead of one host.",
  "Degraded now": "Endpoints answering slowly or partially at the last probe, but still answering.",
  "Open incidents": "Probe failures the prober has not yet seen recover.",
  Healthy: "The share of PROBED surfaces that answered, not of the whole catalogue.",
  "Official or claimed":
    "Providers whose identity the registry has verified or the operator has claimed.",
  "Sources resolving": "Providers whose published source URL still answers.",
  "Adapter-backed": "Subnets with a typed adapter, the top rung of the curation ladder.",
  "Avg freshness": "How old the registry's data is on average across every tracked surface.",
  Moved: "Schemas whose contract changed between the last two captures.",
  "Not captured": "Surfaces that advertise a schema the registry could not fetch.",
  "Subnets with gaps": "Subnets missing at least one surface kind the registry expects.",
  Candidates: "Discovered surfaces queued for a human to accept or reject.",
  "Average completeness":
    "How much of the expected surface set the registry has found, across all subnets.",
  "Callable services": "Subnet surfaces an agent can call directly through this registry.",

  "Emission share": "The fraction of each block's TAO emission the chain directs to this subnet.",
  "Alpha price": "What one unit of this subnet's alpha token costs in TAO on its own pool.",
  "Gamma price": "The highest price, in TAO per alpha, at which this subnet's alpha mints gamma.",
  "Pending gamma": "Alpha emission set aside for gamma that has not been minted yet.",
  "Unconverted gamma": "Alpha minted for gamma that has not been converted yet.",
  "Swap fee":
    "The share of each swap this subnet's pool keeps, from the chain's rate in parts of 65,535.",
  "Staker yield":
    "What alpha stakers earned a year after validator take, as the chain measures it: a trailing average, not a forecast.",
  "Total stake": "All TAO and alpha staked to this subnet's validators, valued in TAO.",
  "Validator take": "The share of rewards a validator keeps before paying its nominators.",
  Nominators: "Wallets that stake to a validator and receive its rewards minus take.",
  "Registration cost":
    "TAO burned to register a neuron on this subnet right now; it moves with demand.",
  Health: "Whether the surface answered a probe recently and how fast; probe-derived only.",
  Coverage: "How much of the subnet's public surface the registry has found and verified.",
  Readiness: "How integration-ready a subnet is: documented, schema'd, healthy, callable.",
  Curation: "How far a subnet's registry entry has been reviewed beyond what machines found.",
  Concentration: "How much of a subnet's stake sits with its few largest holders.",
  Turnover: "How often neurons on this subnet are replaced by new registrations.",
  Yield: "Rewards earned per unit staked over the window, annualised.",
  Conviction: "Stake that has stayed put across the window rather than moving between subnets.",
  Burn: "TAO removed from circulation by registrations and recycling.",
  "Owner cut": "The share of a subnet's emission its owner keeps.",
  Trust: "How much validators agree on this neuron's weights.",
  Incentive: "The share of a subnet's miner emission this neuron earned last epoch.",
  Dividends: "The share of a subnet's validator emission this neuron earned last epoch.",
  Consensus: "The stake-weighted agreement of validators on a miner's value.",
  "Stake flow": "Net TAO staked minus unstaked on this subnet over the window.",
  "Idle stake": "Stake on a hotkey that is not currently validating or mining.",
  Extrinsic: "A signed transaction or inherent included in a block.",
  Surface: "Anything a subnet exposes publicly: an API, docs, a schema, a repo, a dashboard.",
  Provider: "The team or operator that runs a surface.",
  "Diff provenance":
    "Where the snapshot diff was derived from; open or copy these to verify the change against the source.",
  "Snapshot summary":
    "Derived from the published schema record; line-level diffs need snapshot history the registry does not keep.",
} as const satisfies Record<string, string>;

export type DefinitionTerm = keyof typeof DEFINITIONS;
