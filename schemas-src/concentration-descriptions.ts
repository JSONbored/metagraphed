// One definition for REST artifacts, GraphQL operations and MCP discovery.
export const VOTING_WEIGHT_DESCRIPTION =
  "Stake measures metagraph voting weight. Outside Root it combines subnet alpha with weighted Root stake. The same Root stake can contribute on several subnets. For alpha ownership outside Root, use the subnet holders endpoint.";

export const EMISSION_UNIT_DESCRIPTION =
  "Emission measures one tempo in TAO on Root and in the subnet's own alpha elsewhere.";

export const NETWORK_EMISSION_DESCRIPTION =
  EMISSION_UNIT_DESCRIPTION +
  " The network distribution pools these raw numbers across assets and tempos without conversion. Its total has no common currency.";

export const GROUPING_DESCRIPTION =
  "Each subnet UID counts separately. Entity metrics group UIDs with matching coldkeys. Each UID without a reported address counts separately. Validator weight includes only UIDs with a validator permit.";

export const CONCENTRATION_METRICS_DESCRIPTION =
  "Only positive values count. The Nakamoto coefficient counts the fewest entries whose combined share exceeds 50%. Entropy uses bits. A null scorecard means no positive distribution could be measured.";

export const NETWORK_CONCENTRATION_DESCRIPTION =
  "Network-wide concentration by UID, controlling account and validator permit, including Gini, HHI and top shares. " +
  VOTING_WEIGHT_DESCRIPTION +
  " " +
  NETWORK_EMISSION_DESCRIPTION +
  " " +
  GROUPING_DESCRIPTION +
  " " +
  CONCENTRATION_METRICS_DESCRIPTION;

export const SUBNET_CONCENTRATION_DESCRIPTION =
  "Concentration within one subnet by UID, controlling account and validator permit, including Gini, HHI and top shares. " +
  VOTING_WEIGHT_DESCRIPTION +
  " " +
  EMISSION_UNIT_DESCRIPTION +
  " " +
  GROUPING_DESCRIPTION +
  " " +
  CONCENTRATION_METRICS_DESCRIPTION;

export const NETWORK_CONCENTRATION_BUILDERS =
  "Check builder_version before comparing days. Version 1 used floating-point accumulation for the Nakamoto threshold. Version 2 compares integer units, which prevents exact ties from rounding above half.";

export const NETWORK_CONCENTRATION_HISTORY_DESCRIPTION =
  "Daily network Gini, HHI, Nakamoto coefficient, entropy and top shares for stake, emission, entity_stake, entity_emission and validator_stake. Mainnet only. The last 7d, 30d (default) or 90d of completed UTC days appear oldest first. Missing days are absent. Check returned dates, subnet counts and builder_versions for coverage and comparability. " +
  NETWORK_CONCENTRATION_BUILDERS +
  " " +
  VOTING_WEIGHT_DESCRIPTION +
  " " +
  NETWORK_EMISSION_DESCRIPTION +
  " " +
  GROUPING_DESCRIPTION;

export const SUBNET_CONCENTRATION_HISTORY_DESCRIPTION =
  "Daily per-UID Gini, Nakamoto coefficient and top 10% share for one subnet over 7d, 30d (default) or 90d, newest first. Each day samples the distribution at its observation. " +
  VOTING_WEIGHT_DESCRIPTION +
  " " +
  EMISSION_UNIT_DESCRIPTION;

export const CONCENTRATION_LENS_DESCRIPTION =
  "Choose emission (default) or stake for per-UID distributions, entity_emission or entity_stake to group by controlling account, or validator_stake for permitted UIDs. Emission rankings exclude identified burn UIDs. " +
  VOTING_WEIGHT_DESCRIPTION +
  " " +
  EMISSION_UNIT_DESCRIPTION;

export const CONCENTRATION_WINDOW_DESCRIPTION =
  "Include observations since the UTC date `7d`, `30d` (default) or `90d` before today. Missing days are absent.";

export const CONCENTRATION_ORDER_DESCRIPTION =
  "Defaults to asc for gini, top_1pct_share and netuid, and desc for nakamoto_coefficient, holders and total. Unmeasured distributions sort last in either direction.";

export const ENTITY_COUNT_DESCRIPTION =
  "Distinct reported coldkeys plus one group per UID with no reported coldkey (controlling account). A person can control several coldkeys.";

export const UIDS_PER_ENTITY_DESCRIPTION =
  "UID count divided by the number of controlling account groups. Null when there are no groups.";

export const CONCENTRATION_FIELD_DESCRIPTIONS = {
  holders:
    "Number of positive entries in this distribution. The lens determines what each entry represents.",
  gini: "Inequality among positive entries. Zero for equal entries, including a single entry.",
  nakamoto_coefficient:
    "Minimum number of entries whose combined share strictly exceeds 50%.",
  entropy: "Shannon entropy of the shares in bits.",
  entropy_normalized:
    "Shannon entropy divided by log2(holders), a unitless fraction. Zero for a single entry.",
};

export const IDLE_NEURON_COUNT_DESCRIPTION =
  "Count of registered UIDs with a zero dividends score in the current snapshot. Missing scores are excluded.";

export const IDLE_WEIGHT_DESCRIPTION =
  "The legacy idle_stake_alpha field sums metagraph voting weight for UIDs with a zero dividends score in the current snapshot. Outside Root this includes subnet alpha and weighted Root stake. The score alone cannot establish delegated principal or actual payouts.";

export const SUBNET_IDLE_STAKE_DESCRIPTION =
  IDLE_WEIGHT_DESCRIPTION +
  " Check neuron_count and captured_at before interpreting zeros. An unavailable snapshot can return a zeroed card.";

export const NETWORK_IDLE_WEIGHT_DESCRIPTION =
  "The legacy total_idle_stake_alpha field sums those voting weights across subnet memberships. The same Root stake can contribute on several subnets, so the sum cannot measure unique capital.";

export const NETWORK_IDLE_STAKE_DESCRIPTION =
  "Rank subnets by idle_stake_alpha descending. " +
  IDLE_WEIGHT_DESCRIPTION +
  " " +
  NETWORK_IDLE_WEIGHT_DESCRIPTION +
  " An unavailable snapshot can return an empty ranking.";
