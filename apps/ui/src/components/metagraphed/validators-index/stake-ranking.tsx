import { DataTable, RankedRails, type DataTableColumn } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { formatDecimal, formatNumber, formatPct } from "@/lib/metagraphed/format";
import type { GlobalValidator } from "@/lib/metagraphed/types";
import { fmtStake, shortKey } from "./validators-index-logic";

/** A validator's display name: its declared identity, else its short hotkey. */
export function stakeRankingName(validator: GlobalValidator): string {
  const name = validator.coldkey_identity?.has_identity
    ? validator.coldkey_identity.name?.trim()
    : "";
  return name || shortKey(validator.hotkey);
}

/** Rows with a known stake, largest first; the API's own order breaks ties. */
export function stakeRankingRows(validators: readonly GlobalValidator[]): GlobalValidator[] {
  return validators
    .map((validator, index) => ({ validator, index }))
    .filter(({ validator }) => validator.total_stake_tao !== null)
    .sort(
      (a, b) =>
        (b.validator.total_stake_tao ?? 0) - (a.validator.total_stake_tao ?? 0) ||
        a.index - b.index,
    )
    .map(({ validator }) => validator);
}

const score = (value: unknown) => (typeof value === "number" ? formatDecimal(value, 3) : "—");
const share = (digits: number) => (value: unknown) =>
  typeof value === "number" ? formatPct(value, digits) : "—";

const COLUMNS: DataTableColumn<GlobalValidator>[] = [
  {
    key: "name",
    label: "Validator",
    kind: "link",
    lead: true,
    value: (row) => stakeRankingName(row),
    href: (row) => `/validators/${row.hotkey}`,
  },
  {
    key: "stake",
    label: "Stake",
    kind: "number",
    sortable: true,
    value: (row) => row.total_stake_tao,
    format: (value) => fmtStake(typeof value === "number" ? value : null),
  },
  {
    key: "root",
    label: "Root",
    kind: "number",
    sortable: true,
    value: (row) => row.root_stake_tao,
    format: (value) => fmtStake(typeof value === "number" ? value : null),
  },
  {
    key: "alpha",
    label: "Alpha (τ)",
    kind: "number",
    sortable: true,
    value: (row) => row.alpha_stake_tao,
    format: (value) => fmtStake(typeof value === "number" ? value : null),
  },
  {
    key: "share",
    label: "Share",
    kind: "number",
    sortable: true,
    value: (row) => row.stake_dominance,
    format: share(2),
  },
  {
    key: "nominators",
    label: "Nominators",
    kind: "number",
    sortable: true,
    value: (row) => row.nominator_count,
    format: (value) => (typeof value === "number" ? formatNumber(value) : "—"),
  },
  {
    key: "take",
    label: "Take",
    kind: "number",
    sortable: true,
    value: (row) => row.take,
    format: share(1),
  },
  {
    key: "apy",
    label: "Est. APY",
    kind: "number",
    sortable: true,
    value: (row) => row.apy_estimate,
    format: share(2),
  },
  {
    key: "subnets",
    label: "Subnets",
    kind: "number",
    sortable: true,
    value: (row) => row.subnet_count,
    format: (value) => formatNumber(Number(value)),
  },
  {
    key: "trust",
    label: "Avg trust",
    kind: "number",
    sortable: true,
    demote: true,
    value: (row) => row.avg_validator_trust,
    format: score,
    definition: "Validator trust",
  },
];

/** The largest validator hotkeys by their own pool-backed stake. */
export function StakeRanking({ validators }: { validators: readonly GlobalValidator[] }) {
  const rows = stakeRankingRows(validators);
  return (
    <div className="space-y-3">
      {rows.length > 0 ? (
        <RankedRails
          items={rows.slice(0, 10).map((row) => ({
            key: row.hotkey,
            label: stakeRankingName(row),
            value: row.total_stake_tao ?? 0,
            ...(row.alpha_stake_tao === null ? {} : { secondary: row.alpha_stake_tao }),
            href: `/validators/${row.hotkey}`,
            detail: [
              { key: "stake", label: "Stake", value: fmtStake(row.total_stake_tao) },
              { key: "root", label: "Root", value: fmtStake(row.root_stake_tao) },
              { key: "alpha", label: "Alpha", value: fmtStake(row.alpha_stake_tao) },
              {
                key: "share",
                label: "Share",
                value: formatPct(row.stake_dominance, 2),
              },
            ],
          }))}
          formatValue={fmtStake}
          formatSecondary={fmtStake}
          scale="sqrt"
          columns={{
            value: "Stake",
            name: "Validator",
            track: "Relative",
            secondary: "Alpha (τ)",
          }}
          ariaLabel="Largest validators by pool-backed stake"
          source="validator-stake-rails"
        />
      ) : null}
      <DataTable
        rows={rows}
        columns={COLUMNS}
        rowKey={(row) => row.hotkey}
        caption={`${formatNumber(rows.length)} largest validators`}
        rowHref={(row) => `/validators/${row.hotkey}`}
        link={RouterLink}
        source="validator-stake"
        mobile="cards"
        dense
        storageKey="validator-stake-columns"
      />
    </div>
  );
}
