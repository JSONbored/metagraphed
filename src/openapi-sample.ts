// Deterministic, schema-valid example generator for the OpenAPI contract.
//
// Produces a minimal-but-realistic instance for any component/response schema so
// every operation can ship a worked `example` WITHOUT depending on live data —
// keeping public/metagraph/openapi.json reproducible from contracts + schemas
// alone (validate:contract-drift regenerates it offline). Values are seeded by
// field name + format + pattern so the examples read like real metagraphed
// responses rather than bare placeholders. Validity is enforced downstream by
// scripts/validate-openapi-examples.ts (ajv against each operation's schema).

import { LIVE_CRON_PROBER } from "./field-provenance.ts";
export type Schema = Record<string, unknown>;
type Sample = Record<string, unknown>;

// Top levels show optional fields (informative); deeper levels stay required-only
// so examples don't explode. MAX_DEPTH bounds recursion on self-referential schemas.
const OPTIONAL_DEPTH = 3;
const MAX_DEPTH = 8;
const ISO = "2026-06-01T00:00:00.000Z";
const DATE_ONLY = "2026-06-01";
const CURSOR2 = "123.4";
const CURSOR3 = "100.123.4";
const HEX64 = "a3f1".repeat(16); // 64 hex chars, matches ^[a-f0-9]{64}$
const SAMPLE_SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";
const SAMPLE_COUNTERPARTY_SS58 =
  "5D7FVSM1fJM56zHJuMBuQ5LH32mkLni52JonoeppFrezvyHy";

function valueForPattern(pattern: string, name = ""): string {
  const n = String(name || "").toLowerCase();
  // A JS RegExp's own `.source` ALWAYS backslash-escapes a literal `/`
  // (regardless of whether the regex was written as a /.../  literal or via
  // `new RegExp("...")` -- verified empirically), so a schemas-src/*.ts
  // `.regex(/.../ )` schema emits a JSON Schema `pattern` string with `\/`
  // where a hand-typed JSON component (no such escaping requirement) has a
  // bare `/`. Same regex, different string -- normalize before the
  // string-equality switch below so both representations match identically.
  const normalizedPattern = pattern.replace(/\\\//g, "/");
  switch (normalizedPattern) {
    case "^[a-f0-9]{64}$":
      return HEX64;
    case "^v1\\.[0-9a-f]{64}$":
      return `v1.${HEX64}`;
    case "^(start|v1\\.[0-9a-f]{64})$":
      return "start";
    case "^0x[0-9a-fA-F]{64}$":
      // The 0x-prefixed form (#8744's chain_state.block_hash) -- a block hash
      // is carried alongside the height so the pinning is exact, and a height
      // alone is ambiguous across a reorg.
      return `0x${HEX64}`;
    case "^\\d+$":
      // A rao count as a decimal string, because the value is a bigint and a
      // JSON number is the wrong type for one (the emission pipeline's
      // aggregate identity tolerance). 1000 rao is the real tolerance.
      return "1000";
    case "^(0|[1-9][0-9]{0,19})(\\.[0-9]{1,64})?$":
      return "0.75";
    case "^-?(0|[1-9][0-9]{0,28})(\\.[0-9]{1,32})?$":
      return "-0.25";
    case "^(0|-?[1-9][0-9]{0,38})$":
      return "-1000";
    case "^[1-9][0-9]{0,19}$":
      return "50400";
    case "^(0|[1-9][0-9]{0,19})$":
      // u64 parts of u64::MAX in canonical decimal (an emission split's slots
      // and gamma shares, MET-7365): 10%, SN3's real share to SN51's gamma.
      return "1844674407370955161";
    case "^(0|[1-9][0-9]*)$":
      // A u64 of alpha atomic units in canonical decimal (an alpha pool's
      // TotalHotkeyAlpha): 1,250 alpha.
      return "1250000000000";
    case "^(0|[1-9][0-9]*)(\\.[0-9]+)?$":
      // An exact decimal as the chain stores a SafeFloat (an alpha pool's
      // TotalHotkeySharesV2 or a holder's AlphaV2 shares).
      return "1187500000000.5";
    case "^0x[0-9a-f]{64}$":
      // A lowercase 0x-prefixed H256 (an EVM transaction hash or log topic).
      return `0x${HEX64}`;
    case "^0x[0-9a-f]{512}$":
      // A lowercase 0x-prefixed 2048-bit EVM logs bloom.
      return `0x${HEX64.repeat(8)}`;
    case "^0x[0-9a-f]{40}$":
      // A lowercase 0x-prefixed H160 (an EVM sender, recipient or contract).
      return `0x${HEX64.slice(0, 40)}`;
    case "^[A-Z][0-9]$":
      // An insider signal's id in its published method: a group letter and
      // its ordinal (C1 is the owner-linked share of validator stake).
      return "C1";
    case "^0x(?:[0-9a-f]{2})*$":
      // Whole bytes as 0x-prefixed lowercase hex (a commitment's Data field
      // or reveal, MET-7365): "hi", the shortest printable raw field.
      return "0x6869";
    case "^[1-9A-HJ-NP-Za-km-z]{47,48}$":
      return /counterparty|^to$|address/.test(n)
        ? SAMPLE_COUNTERPARTY_SS58
        : SAMPLE_SS58;
    case "^\\d{4}-\\d{2}-\\d{2}$":
      return "2026-06-01";
    case "^\\d+\\.\\d+$":
      return CURSOR2;
    case "^\\d+\\.\\d{9}$":
      // Lossless rao-precision TAO string (#2924) -- network-wide sums that
      // already exceed a JSON number's exact-double ceiling.
      return "327838334.635978200";
    case "^-?\\d+\\.\\d{9}$":
      // Signed variant (#5290) -- a boundary delta (end - start), which can be
      // negative when a network-wide total net-decreased over the window.
      return "-1234567.891234500";
    case "^\\d+\\.\\d+\\.\\d+$":
      return CURSOR3;
    case "^[a-z0-9][a-z0-9-]*$":
      return "example-subnet";
    case "^/metagraph/":
      return "/metagraph/example.json";
    case "^/api/v1":
      return "/api/v1/example";
    case "^/api/v1/feeds/":
      // A REAL feed path, not a placeholder: the contract's `feeds` block is
      // the catalog an agent reads to learn which feeds exist, and an example
      // that names a route nobody serves would be the wrong kind of sample.
      return "/api/v1/feeds/registry";
    case "^#/components/schemas/[A-Za-z0-9]+$":
      return "#/components/schemas/Example";
    case "^[Hh][Tt][Tt][Pp][Ss]?://":
      // http(s)-only guard (e.g. provider logo_url) — keep the sample a valid
      // absolute URL so it satisfies both the pattern and format: uri.
      return "https://api.metagraph.sh/example";
    case "^(?:[Hh][Tt][Tt][Pp][Ss]?|[Ww][Ss][Ss]?)://":
      // http(s)/ws(s) guard (Surface.url/schema_url — a surface may point at a
      // WebSocket RPC endpoint) — keep the sample a valid absolute URL.
      return "https://api.metagraph.sh/example";
    default:
      return "example";
  }
}

function seededString(name: unknown): string {
  const n = String(name || "").toLowerCase();
  if (/(^url$|_url$|href|endpoint|uri|repository|documentation|logo)/.test(n)) {
    return "https://api.metagraph.sh/example";
  }
  if (
    /(_at$|_time$|^last_|observed|checked|reviewed|verified|captured|published_|generated_|updated_|started_|ended_)/.test(
      n,
    )
  ) {
    return ISO;
  }
  if (/(^day$|^date$)/.test(n)) return "2026-06-01";
  if (/window/.test(n)) return "30d";
  if (n === "ss58" || n === "from") return SAMPLE_SS58;
  if (n === "counterparty" || n === "to") return SAMPLE_COUNTERPARTY_SS58;
  if (/slug/.test(n)) return "example-subnet";
  if (/(^name$|title|subnet_name|display_name)/.test(n))
    return "Example Subnet";
  if (/(description|^notes$|instructions|summary$)/.test(n)) {
    return "Example description.";
  }
  if (/version/.test(n)) return "2026-06-29.1";
  if (/(provider|operator)/.test(n)) return "example-provider";
  if (/(content_hash|_hash$|^hash$)/.test(n)) return HEX64;
  if (/health_source/.test(n)) return "probe-derived";
  if (/source$/.test(n)) return LIVE_CRON_PROBER;
  if (/status$/.test(n)) return "ok";
  if (/grade/.test(n)) return "A";
  if (/method/.test(n)) return "GET";
  if (/(surface_id|^id$|_id$)/.test(n)) return "example";
  return "example";
}

function seededNumber(name: unknown, schema: Schema): number {
  const n = String(name || "").toLowerCase();
  const isInt =
    schema.type === "integer" ||
    (Array.isArray(schema.type) && schema.type.includes("integer"));
  let value: number;
  if (/netuid/.test(n)) value = 7;
  else if (/(uptime_ratio|_ratio$)/.test(n)) value = 0.9966;
  else if (/score$/.test(n)) value = 100;
  else if (/latency/.test(n)) value = 120;
  else if (/block/.test(n)) value = 5000000;
  else if (/(_count$|count$|samples|^total$|returned|limit|cursor)/.test(n)) {
    value = 1;
  } else value = isInt ? 1 : 0.5;
  if (typeof schema.minimum === "number" && value < schema.minimum) {
    value = schema.minimum;
  }
  if (typeof schema.maximum === "number" && value > schema.maximum) {
    value = schema.maximum;
  }
  return isInt ? Math.round(value) : value;
}

function seededBoolean(name: unknown): boolean {
  return /(required|^enabled$|public_safe|^ok$|supported)/.test(
    String(name || "").toLowerCase(),
  );
}

function sampleAmount(value: unknown): number {
  const amount = typeof value === "number" ? value : Number(value);
  return Number.isFinite(amount) ? amount : 0;
}

function normalizeCounterpartyRelationshipSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !Array.isArray(out.transfers) ||
    !("counterparty" in out) ||
    !("total_sent_tao" in out) ||
    !("total_received_tao" in out) ||
    !("net_tao" in out)
  ) {
    return out;
  }

  let totalSent = 0;
  let totalReceived = 0;
  let transferCount = 0;
  for (const transfer of out.transfers as Sample[]) {
    if (!transfer || typeof transfer !== "object") continue;
    const amount = sampleAmount(transfer.amount_tao);
    if (transfer.direction === "sent") {
      totalSent += amount;
      transferCount += 1;
    } else if (transfer.direction === "received") {
      totalReceived += amount;
      transferCount += 1;
    }
  }

  out.total_sent_tao = totalSent;
  out.total_received_tao = totalReceived;
  out.net_tao = totalReceived - totalSent;
  out.transfer_count = transferCount;
  return out;
}

function normalizeAccountCounterpartiesSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !out.relationship ||
    typeof out.relationship !== "object" ||
    !Array.isArray(out.counterparties)
  ) {
    return out;
  }

  const relationship = normalizeCounterpartyRelationshipSample(
    out.relationship as Sample,
  );
  out.relationship = relationship;
  out.total_sent_tao = relationship.total_sent_tao;
  out.total_received_tao = relationship.total_received_tao;
  out.transfers_scanned = relationship.transfers_scanned;
  out.scan_capped = relationship.scan_capped;
  out.counterparties =
    relationship.transfer_count === 0
      ? []
      : [
          {
            address: relationship.counterparty,
            sent_tao: relationship.total_sent_tao,
            received_tao: relationship.total_received_tao,
            net_tao: relationship.net_tao,
            transfer_count: relationship.transfer_count,
            last_block: relationship.last_block,
          },
        ];
  out.counterparty_count = (out.counterparties as unknown[]).length;
  return out;
}

function normalizeSubnetYieldSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !("subnet_yield" in out) ||
    !("median_yield" in out) ||
    !("p25_yield" in out) ||
    !Array.isArray(out.neurons)
  ) {
    return out;
  }
  // A two-neuron, internally consistent worked example: a validator earning 0.2 and a
  // miner earning 0.4 emission-per-stake. The derived distribution (subnet aggregate
  // 4/15, mean 0.3, median/percentiles) and the per-UID vs-median labels all line up —
  // the generic per-field generator cannot satisfy yield = emission/stake on its own.
  out.neurons = [
    {
      uid: 1,
      hotkey: SAMPLE_SS58,
      role: "miner",
      stake_tao: 5,
      emission_tao: 2,
      yield: 0.4,
      vs_median: "above",
    },
    {
      uid: 0,
      hotkey: SAMPLE_SS58,
      role: "validator",
      stake_tao: 10,
      emission_tao: 2,
      yield: 0.2,
      vs_median: "below",
    },
  ];
  out.neuron_count = 2;
  out.validator_count = 1;
  out.miner_count = 1;
  out.total_stake_alpha = 15;
  out.total_emission_alpha = 4;
  out.subnet_yield = 0.266666667;
  out.mean_yield = 0.3;
  // Conventional median of the two yields [0.2, 0.4] -> (0.2 + 0.4) / 2.
  out.median_yield = 0.3;
  out.p25_yield = 0.2;
  out.p75_yield = 0.4;
  out.p90_yield = 0.4;
  return out;
}

function normalizeAccountStakeFlowSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    typeof out.gross_flow_tao !== "number" ||
    !Array.isArray(out.subnets) ||
    !("concentration" in out) ||
    !("dominant_netuid" in out)
  ) {
    return out;
  }
  // A single-subnet, internally consistent worked example: 2.0 TAO in, 0.5 out, so
  // net 1.5 / gross 2.5 / ratio 0.6 reads "accumulating", and the account totals, the
  // HHI concentration (one subnet -> 1), and the dominant subnet all line up. The
  // generic per-field generator cannot satisfy these cross-field invariants on its own.
  const staked = 2;
  const unstaked = 0.5;
  const net = staked - unstaked;
  const gross = staked + unstaked;
  const ratio = Math.round((net / gross) * 10000) / 10000;
  out.subnets = [
    {
      netuid: 1,
      staked_tao: staked,
      unstaked_tao: unstaked,
      net_flow_tao: net,
      gross_flow_tao: gross,
      flow_ratio: ratio,
      direction: "accumulating",
      stake_events: 3,
      unstake_events: 1,
    },
  ];
  out.total_staked_tao = staked;
  out.total_unstaked_tao = unstaked;
  out.net_flow_tao = net;
  out.gross_flow_tao = gross;
  out.flow_ratio = ratio;
  out.direction = "accumulating";
  out.stake_events = 3;
  out.unstake_events = 1;
  out.subnet_count = 1;
  out.concentration = 1;
  out.dominant_netuid = 1;
  return out;
}

function normalizeAccountStakeMovesSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    typeof out.total_movements !== "number" ||
    !Array.isArray(out.subnets) ||
    !("concentration" in out) ||
    !("dominant_netuid" in out)
  ) {
    return out;
  }
  // A single-subnet, internally consistent worked example: four StakeMoved events
  // on subnet 1, so total_movements, subnet_count, concentration, and the dominant
  // subnet agree. The generic per-field generator cannot infer those invariants.
  out.subnets = [
    {
      netuid: 1,
      movements: 4,
      first_moved_at: ISO,
      last_moved_at: ISO,
      // Price-at-tx enrichment (#4332/6.3): alpha price on the day of
      // last_moved_at, from the daily subnet_snapshots rollup.
      price_tao_at_last_move: 4.5,
    },
  ];
  out.total_movements = 4;
  out.address = SAMPLE_SS58;
  out.subnet_count = 1;
  out.concentration = 1;
  out.dominant_netuid = 1;
  return out;
}

function normalizeChainTransfersSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !("top_sender_share" in out) ||
    !Array.isArray(out.top_senders) ||
    !Array.isArray(out.top_receivers) ||
    typeof out.total_volume_tao !== "number"
  ) {
    return out;
  }
  // An internally consistent worked example: two senders moving 60 + 20 of a 100 total,
  // so top_sender_share = 80/100 = 0.8. The generic per-field generator cannot derive the
  // share from the leaderboard on its own.
  out.total_volume_tao = 100;
  out.transfer_count = 12;
  out.unique_senders = 5;
  out.unique_receivers = 7;
  out.top_sender_share = 0.8;
  out.top_senders = [
    { address: SAMPLE_SS58, volume_tao: 60, transfer_count: 3 },
    { address: SAMPLE_COUNTERPARTY_SS58, volume_tao: 20, transfer_count: 2 },
  ];
  out.top_receivers = [
    { address: SAMPLE_COUNTERPARTY_SS58, volume_tao: 55, transfer_count: 4 },
    { address: SAMPLE_SS58, volume_tao: 30, transfer_count: 2 },
  ];
  return out;
}

function normalizeChainTransferPairsSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !("top_pair_share" in out) ||
    !Array.isArray(out.pairs) ||
    typeof out.total_volume_tao !== "number"
  ) {
    return out;
  }
  // An internally consistent worked example: the highest-volume full-window
  // pair moved 80 of a 100 total, so top_pair_share = 0.8.
  out.total_volume_tao = 100;
  out.transfer_count = 10;
  out.unique_pairs = 2;
  out.pair_count = 1;
  out.top_pair_share = 0.8;
  out.pairs = [
    {
      from: SAMPLE_SS58,
      to: SAMPLE_COUNTERPARTY_SS58,
      volume_tao: 80,
      transfer_count: 5,
      last_block: 5000000,
      last_observed_at: ISO,
    },
  ];
  return out;
}

function normalizeChainWeightsSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !out.network ||
    typeof out.network !== "object" ||
    !("sets_per_setter" in out.network) ||
    !("weight_sets" in out.network) ||
    !Array.isArray(out.subnets)
  ) {
    return out;
  }
  // An internally consistent worked example: two subnets whose validators emit 40 and 30
  // WeightsSet events, so sets_per_setter reads 40/4 = 10 and 30/2 = 15; the network rollup uses
  // the true distinct setter count (5, below the 6 per-subnet sum because a setter validates on
  // both subnets), total events 40 + 30 = 70 give 70/5 = 14, and the distribution summarizes
  // [10, 15]. The generic per-field generator cannot satisfy these events/setters ratios itself.
  out.subnets = [
    { netuid: 1, distinct_setters: 4, weight_sets: 40, sets_per_setter: 10 },
    { netuid: 2, distinct_setters: 2, weight_sets: 30, sets_per_setter: 15 },
  ];
  out.network = { distinct_setters: 5, weight_sets: 70, sets_per_setter: 14 };
  out.subnet_count = 2;
  out.intensity_distribution = {
    count: 2,
    mean: 12.5,
    min: 10,
    p25: 10,
    p50: 10,
    p75: 15,
    p90: 15,
    max: 15,
  };
  return out;
}

function normalizeChainServingSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !out.network ||
    typeof out.network !== "object" ||
    !("announcements_per_server" in out.network) ||
    !("announcements" in out.network) ||
    !Array.isArray(out.subnets)
  ) {
    return out;
  }
  // An internally consistent worked example: two subnets whose servers emit 40 and 30 AxonServed
  // events, so announcements_per_server reads 40/4 = 10 and 30/2 = 15; the network rollup uses the
  // true distinct server count (5, below the 6 per-subnet sum because a server announces on both
  // subnets), total 40 + 30 = 70 give 70/5 = 14, and the distribution summarizes [10, 15]. The
  // generic per-field generator cannot satisfy these events/servers ratios itself.
  out.subnets = [
    {
      netuid: 1,
      distinct_servers: 4,
      announcements: 40,
      announcements_per_server: 10,
    },
    {
      netuid: 2,
      distinct_servers: 2,
      announcements: 30,
      announcements_per_server: 15,
    },
  ];
  out.network = {
    distinct_servers: 5,
    announcements: 70,
    announcements_per_server: 14,
  };
  out.subnet_count = 2;
  out.intensity_distribution = {
    count: 2,
    mean: 12.5,
    min: 10,
    p25: 10,
    p50: 10,
    p75: 15,
    p90: 15,
    max: 15,
  };
  return out;
}

function normalizeChainWeightSettersSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    "netuid" in out || // excludes the per-subnet SubnetWeightSettersArtifact sibling shape
    !("distinct_setters" in out) ||
    !("weight_sets" in out) ||
    !Array.isArray(out.setters)
  ) {
    return out;
  }
  // An internally consistent worked example: two setters whose WeightsSet counts (30 and 10) sum
  // to the network total of 40, so their shares read 30/40 = 0.75 and 10/40 = 0.25. The generic
  // per-field generator cannot satisfy this weight_sets/total ratio on its own.
  out.setters = [
    {
      hotkey: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      netuid: null,
      uid: 3,
      weight_sets: 30,
      share: 0.75,
      first_set_at: ISO,
      last_set_at: ISO,
    },
    {
      hotkey: null,
      netuid: 5,
      uid: 8,
      weight_sets: 10,
      share: 0.25,
      first_set_at: ISO,
      last_set_at: ISO,
    },
  ];
  out.distinct_setters = 2;
  out.weight_sets = 40;
  out.setter_count = 2;
  return out;
}

function normalizeChainAxonRemovalsSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !out.network ||
    typeof out.network !== "object" ||
    !("removals_per_remover" in out.network) ||
    !("removals" in out.network) ||
    !Array.isArray(out.subnets)
  ) {
    return out;
  }
  // An internally consistent worked example: two subnets whose removers emit 40 and 30
  // AxonInfoRemoved events, so removals_per_remover reads 40/4 = 10 and 30/2 = 15; the network
  // rollup uses the true distinct remover count (5, below the 6 per-subnet sum because a remover
  // removes an axon on both subnets), total 40 + 30 = 70 give 70/5 = 14, and the distribution
  // summarizes [10, 15]. The generic per-field generator cannot satisfy these events/removers ratios itself.
  out.subnets = [
    {
      netuid: 1,
      distinct_removers: 4,
      removals: 40,
      removals_per_remover: 10,
    },
    {
      netuid: 2,
      distinct_removers: 2,
      removals: 30,
      removals_per_remover: 15,
    },
  ];
  out.network = {
    distinct_removers: 5,
    removals: 70,
    removals_per_remover: 14,
  };
  out.subnet_count = 2;
  out.intensity_distribution = {
    count: 2,
    mean: 12.5,
    min: 10,
    p25: 10,
    p50: 10,
    p75: 15,
    p90: 15,
    max: 15,
  };
  return out;
}

function normalizeChainPrometheusSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !out.network ||
    typeof out.network !== "object" ||
    !("announcements_per_exporter" in out.network) ||
    !("announcements" in out.network) ||
    !Array.isArray(out.subnets)
  ) {
    return out;
  }
  // An internally consistent worked example: two subnets whose exporters emit 40 and 30
  // PrometheusServed events, so announcements_per_exporter reads 40/4 = 10 and 30/2 = 15; the
  // network rollup uses the true distinct exporter count (5, below the 6 per-subnet sum because an
  // exporter announces on both subnets), total 40 + 30 = 70 give 70/5 = 14, and the distribution
  // summarizes [10, 15]. The generic per-field generator cannot satisfy these events/exporters ratios itself.
  out.subnets = [
    {
      netuid: 1,
      distinct_exporters: 4,
      announcements: 40,
      announcements_per_exporter: 10,
    },
    {
      netuid: 2,
      distinct_exporters: 2,
      announcements: 30,
      announcements_per_exporter: 15,
    },
  ];
  out.network = {
    distinct_exporters: 5,
    announcements: 70,
    announcements_per_exporter: 14,
  };
  out.subnet_count = 2;
  out.intensity_distribution = {
    count: 2,
    mean: 12.5,
    min: 10,
    p25: 10,
    p50: 10,
    p75: 15,
    p90: 15,
    max: 15,
  };
  return out;
}

function normalizeChainRegistrationsSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !out.network ||
    typeof out.network !== "object" ||
    !("registrations_per_registrant" in out.network) ||
    !("registrations" in out.network) ||
    !Array.isArray(out.subnets)
  ) {
    return out;
  }
  // An internally consistent worked example: two subnets whose registrants emit 40 and 30
  // NeuronRegistered events, so registrations_per_registrant reads 40/4 = 10 and 30/2 = 15; the
  // network rollup uses the true distinct registrant count (5, below the 6 per-subnet sum because
  // a hotkey registers on both subnets), total 40 + 30 = 70 give 70/5 = 14, and the distribution
  // summarizes [10, 15]. The generic per-field generator cannot satisfy these events/registrants ratios itself.
  out.subnets = [
    {
      netuid: 1,
      distinct_registrants: 4,
      registrations: 40,
      registrations_per_registrant: 10,
    },
    {
      netuid: 2,
      distinct_registrants: 2,
      registrations: 30,
      registrations_per_registrant: 15,
    },
  ];
  out.network = {
    distinct_registrants: 5,
    registrations: 70,
    registrations_per_registrant: 14,
  };
  out.subnet_count = 2;
  out.intensity_distribution = {
    count: 2,
    mean: 12.5,
    min: 10,
    p25: 10,
    p50: 10,
    p75: 15,
    p90: 15,
    max: 15,
  };
  return out;
}

function normalizeChainDeregistrationsSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !out.network ||
    typeof out.network !== "object" ||
    !("deregistrations_per_hotkey" in out.network) ||
    !("deregistrations" in out.network) ||
    !Array.isArray(out.subnets)
  ) {
    return out;
  }
  // An internally consistent worked example: two subnets whose hotkeys emit 40 and 30
  // NeuronDeregistered events, so deregistrations_per_hotkey reads 40/4 = 10 and 30/2 = 15; the
  // network rollup uses the true distinct hotkey count (5, below the 6 per-subnet sum because a
  // hotkey is deregistered on both subnets), total 40 + 30 = 70 give 70/5 = 14, and the distribution
  // summarizes [10, 15]. The generic per-field generator cannot satisfy these events/hotkeys ratios itself.
  out.subnets = [
    {
      netuid: 1,
      distinct_deregistered_hotkeys: 4,
      deregistrations: 40,
      deregistrations_per_hotkey: 10,
    },
    {
      netuid: 2,
      distinct_deregistered_hotkeys: 2,
      deregistrations: 30,
      deregistrations_per_hotkey: 15,
    },
  ];
  out.network = {
    distinct_deregistered_hotkeys: 5,
    deregistrations: 70,
    deregistrations_per_hotkey: 14,
  };
  out.subnet_count = 2;
  out.intensity_distribution = {
    count: 2,
    mean: 12.5,
    min: 10,
    p25: 10,
    p50: 10,
    p75: 15,
    p90: 15,
    max: 15,
  };
  return out;
}

function normalizeChainStakeMovesSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !out.network ||
    typeof out.network !== "object" ||
    !("movements_per_mover" in out.network) ||
    !("movements" in out.network) ||
    !Array.isArray(out.subnets)
  ) {
    return out;
  }
  // An internally consistent worked example: two subnets whose movers emit 40 and 30 StakeMoved
  // events, so movements_per_mover reads 40/4 = 10 and 30/2 = 15; the network rollup uses the true
  // distinct mover count (5, below the 6 per-subnet sum because a coldkey moves stake out of both
  // subnets), total 40 + 30 = 70 give 70/5 = 14, and the distribution summarizes [10, 15]. The
  // generic per-field generator cannot satisfy these events/movers ratios itself.
  out.subnets = [
    {
      netuid: 1,
      distinct_movers: 4,
      movements: 40,
      movements_per_mover: 10,
    },
    {
      netuid: 2,
      distinct_movers: 2,
      movements: 30,
      movements_per_mover: 15,
    },
  ];
  out.network = {
    distinct_movers: 5,
    movements: 70,
    movements_per_mover: 14,
  };
  out.subnet_count = 2;
  out.intensity_distribution = {
    count: 2,
    mean: 12.5,
    min: 10,
    p25: 10,
    p50: 10,
    p75: 15,
    p90: 15,
    max: 15,
  };
  return out;
}

function normalizeChainStakeTransfersSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !out.network ||
    typeof out.network !== "object" ||
    !("transfers_per_sender" in out.network) ||
    !("transfers" in out.network) ||
    !Array.isArray(out.subnets)
  ) {
    return out;
  }
  // An internally consistent worked example: two subnets whose senders emit 40 and 30
  // StakeTransferred events, so transfers_per_sender reads 40/4 = 10 and 30/2 = 15; the network
  // rollup uses the true distinct sender count (5, below the 6 per-subnet sum because a coldkey
  // transfers stake out of both subnets), total 40 + 30 = 70 give 70/5 = 14, and the distribution
  // summarizes [10, 15]. The generic per-field generator cannot satisfy these events/senders ratios.
  out.subnets = [
    {
      netuid: 1,
      distinct_senders: 4,
      transfers: 40,
      transfers_per_sender: 10,
    },
    {
      netuid: 2,
      distinct_senders: 2,
      transfers: 30,
      transfers_per_sender: 15,
    },
  ];
  out.network = {
    distinct_senders: 5,
    transfers: 70,
    transfers_per_sender: 14,
  };
  out.subnet_count = 2;
  out.intensity_distribution = {
    count: 2,
    mean: 12.5,
    min: 10,
    p25: 10,
    p50: 10,
    p75: 15,
    p90: 15,
    max: 15,
  };
  return out;
}

// The per-subnet /chain/stake-transfers drill-in card (SubnetStakeTransfersArtifact) is a flat
// object (netuid + distinct_senders + transfers + transfers_per_sender), NOT a leaderboard — guard
// on the top-level netuid so this never matches the chain leaderboard's nested `network` block, and
// on the absence of `subnets`/`network`. The generic per-field generator emits transfers_per_sender
// independently of transfers/distinct_senders (e.g. 1/1 but 0.5), so pin a consistent worked example.
function normalizeSubnetStakeTransfersSample(out: Sample): Sample {
  if (
    !out ||
    typeof out !== "object" ||
    !("transfers_per_sender" in out) ||
    !("distinct_senders" in out) ||
    !("transfers" in out) ||
    !("netuid" in out) ||
    "network" in out ||
    Array.isArray(out.subnets)
  ) {
    return out;
  }
  // 2 senders emitting 3 StakeTransferred events -> 3 / 2 = 1.5 transfers per sender.
  out.distinct_senders = 2;
  out.transfers = 3;
  out.transfers_per_sender = 1.5;
  return out;
}

function normalizeHistoryWindowSample(out: Sample) {
  if (
    !("captured_from" in out) ||
    !("window_truncated" in out) ||
    !Array.isArray(out.points)
  ) {
    return;
  }
  // The sampler builds one point. Align the public window evidence with that
  // observation and keep the sparse and subdaily formats distinct.
  const [point] = out.points;
  if (!point || typeof point !== "object") return;
  if ("captured_to" in out) {
    out.window_truncated = null;
    out.change_tao = null;
    out.change_pct = null;
    return;
  }
  out.captured_from = DATE_ONLY;
  out.window_truncated = "carried" in point ? null : true;
  if ("day" in point) point.day = DATE_ONLY;
  if ("snapshot_date" in point) point.snapshot_date = DATE_ONLY;
  if ("oldest_day" in out) out.oldest_day = DATE_ONLY;
  if ("newest_day" in out) out.newest_day = DATE_ONLY;
  if ("coverage" in out) {
    for (const range of Object.values(out.coverage as Record<string, Sample>)) {
      range.oldest_day = DATE_ONLY;
      range.newest_day = DATE_ONLY;
    }
  }
  delete out.degraded;
}

function normalizeObjectSample(out: Sample): Sample {
  // The example shows a successful observation. A simultaneous
  // tier_unavailable marker would make that reading unusable.
  const firstPosition = (out.positions as Sample[] | undefined)?.[0];
  if (firstPosition?.quantity_basis === "pool_shares") {
    firstPosition.hotkey = SAMPLE_SS58;
    delete out.degraded;
  }
  normalizeHistoryWindowSample(out);
  normalizeCounterpartyRelationshipSample(out);
  normalizeAccountCounterpartiesSample(out);
  normalizeAccountStakeFlowSample(out);
  normalizeAccountStakeMovesSample(out);
  normalizeSubnetYieldSample(out);
  normalizeChainTransfersSample(out);
  normalizeChainTransferPairsSample(out);
  normalizeChainWeightsSample(out);
  normalizeChainWeightSettersSample(out);
  normalizeChainServingSample(out);
  normalizeChainPrometheusSample(out);
  normalizeChainAxonRemovalsSample(out);
  normalizeChainRegistrationsSample(out);
  normalizeChainDeregistrationsSample(out);
  normalizeChainStakeMovesSample(out);
  normalizeChainStakeTransfersSample(out);
  normalizeSubnetStakeTransfersSample(out);
  return out;
}

function pickType(type: unknown): unknown {
  if (Array.isArray(type)) {
    return type.find((entry) => entry !== "null") || type[0];
  }
  return type;
}

function resolveRef(ref: string, components: Record<string, Schema>): Schema {
  return components[ref.split("/").pop() as string];
}

function markActiveRef(
  activeRefsByDepth: Map<number, Set<string>>,
  depth: number,
  ref: string,
): boolean {
  let active = activeRefsByDepth.get(depth);
  if (!active) {
    active = new Set();
    activeRefsByDepth.set(depth, active);
  }
  if (active.has(ref)) return false;
  active.add(ref);
  return true;
}

function unmarkActiveRef(
  activeRefsByDepth: Map<number, Set<string>>,
  depth: number,
  ref: string,
): void {
  activeRefsByDepth.get(depth)?.delete(ref);
}

// Sample a JSON-Schema (2020-12 subset used by the metagraphed contract) into a
// concrete, valid instance. `components` is the bundle's components.schemas map.
export function sampleFromSchema(
  schema: Schema | null | undefined,
  components: Record<string, Schema>,
  name = "",
  depth = 0,
  activeRefsByDepth: Map<number, Set<string>> | null = null,
): unknown {
  if (!schema || typeof schema !== "object") return null;
  const activeRefs = activeRefsByDepth ?? new Map<number, Set<string>>();
  if (schema.$ref) {
    // Bound self-referential schemas. The object and array branches grow
    // `depth` as they descend, but only the array branch had a MAX_DEPTH guard,
    // so a required self-referential property (a linked list / tree node)
    // recursed through $ref until the stack overflowed. A self-reference always
    // routes back through here, so guard at this chokepoint — without changing
    // `depth`, so non-cyclic schemas still sample exactly as before.
    //
    // Composition keywords (allOf/oneOf/anyOf) recurse at the same depth, so a
    // self-hop routed purely through them never advanced `depth` and overflowed.
    // Track active $refs per depth and cut non-advancing revisits.
    if (depth >= MAX_DEPTH) return null;
    const ref = schema.$ref as string;
    if (!markActiveRef(activeRefs, depth, ref)) return null;
    try {
      return sampleFromSchema(
        resolveRef(ref, components),
        components,
        name,
        depth,
        activeRefs,
      );
    } finally {
      unmarkActiveRef(activeRefs, depth, ref);
    }
  }
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.find((value) => value !== null) ?? schema.enum[0];
  }
  if (Array.isArray(schema.allOf)) {
    let merged: Sample = {};
    let scalar: unknown;
    for (const sub of schema.allOf as Schema[]) {
      const part = sampleFromSchema(sub, components, name, depth, activeRefs);
      if (part && typeof part === "object" && !Array.isArray(part)) {
        merged = { ...merged, ...(part as Sample) };
      } else if (part !== null && part !== undefined) {
        scalar = part;
      }
    }
    return Object.keys(merged).length > 0 ? merged : (scalar ?? merged);
  }
  const variants = (schema.oneOf || schema.anyOf) as Schema[] | undefined;
  if (Array.isArray(variants) && variants.length > 0) {
    const pick =
      variants.find((variant) => pickType(variant.type) !== "null") ||
      variants[0];
    return sampleFromSchema(pick, components, name, depth, activeRefs);
  }

  const type = pickType(schema.type);
  if (type === "null") return null;

  if (type === "object" || (!type && schema.properties)) {
    const out: Sample = {};
    const props = (schema.properties as Record<string, Schema>) || {};
    const required = new Set((schema.required as string[]) || []);
    const includeOptional = depth < OPTIONAL_DEPTH;
    for (const [key, propSchema] of Object.entries(props)) {
      if (!required.has(key) && !includeOptional) continue;
      out[key] = sampleFromSchema(
        propSchema,
        components,
        key,
        depth + 1,
        activeRefs,
      );
    }
    // Pure map object (additionalProperties is a schema, no named props): show
    // one representative entry so the shape is visible.
    if (
      Object.keys(props).length === 0 &&
      schema.additionalProperties &&
      typeof schema.additionalProperties === "object" &&
      depth < OPTIONAL_DEPTH
    ) {
      out.example = sampleFromSchema(
        schema.additionalProperties as Schema,
        components,
        "example",
        depth + 1,
        activeRefs,
      );
    }
    return normalizeObjectSample(out);
  }

  if (type === "array") {
    if (depth >= MAX_DEPTH) return [];
    return [
      sampleFromSchema(
        (schema.items as Schema) || {},
        components,
        name,
        depth + 1,
        activeRefs,
      ),
    ];
  }

  if (type === "string") {
    // format checked BEFORE pattern: Zod's z.iso.date()/.datetime() emit
    // BOTH an OpenAPI `format` keyword AND a strict verification `pattern`
    // regex for the exact same constraint (format is the authoritative,
    // well-known one; the pattern is redundant belt-and-suspenders). A
    // pattern-first check would route these through valueForPattern's
    // generic-regex fallback instead of the correct, format-aware sample.
    if (schema.format === "uri") return "https://api.metagraph.sh/example";
    if (schema.format === "date-time") return ISO;
    if (schema.format === "date") return DATE_ONLY;
    if (schema.pattern) return valueForPattern(schema.pattern as string, name);
    return seededString(name);
  }
  if (type === "integer" || type === "number")
    return seededNumber(name, schema);
  if (type === "boolean") return seededBoolean(name);
  return null;
}
