import { shortKey } from "@/lib/metagraphed/resolve-address";
import { useMemo } from "react";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { metagraphedQueryInvalidationTarget } from "@/hooks/use-api-base";
import { useHashAnchor } from "@/hooks/use-hash-anchor";
import {
  AnalyticsPage,
  AnalyticsSection,
  DataTable,
  EntityHero,
  Fact,
  FactSentence,
  FilterField,
  FilterSelect,
  RankedRails,
  Raw,
  type DataTableColumn,
  type FactCells,
  type RawRow,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { SubnetNavigation } from "@/components/metagraphed/family-nav/family-navigation";
import { RouterLink } from "@/components/metagraphed/router-link";
import { CommitmentsEvidence } from "@/components/metagraphed/subnet-detail/commitments";
import { ServicesEvidence } from "@/components/metagraphed/subnet-detail/services";
import { EmptyState } from "@/components/metagraphed/states";
import { scoreStr, taoCompact } from "@/components/metagraphed/neuron-format";
import {
  ROLE_LABELS,
  coldkeyConcentration,
  filterNeurons,
  summarizeMetagraph,
} from "@/components/metagraphed/subnet-metagraph/metagraph-logic";
import {
  NEURON_ROLES,
  type NeuronRole,
} from "@/components/metagraphed/subnet-metagraph/neuron-roles";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { subnetMetagraphQuery } from "@/lib/metagraphed/queries";
import { formatNumber, formatPct } from "@/lib/metagraphed/format";
import { API_BASE } from "@/lib/metagraphed/config";
import type { MetagraphNeuron } from "@/lib/metagraphed/types";
import { Route } from "./subnets.$netuid_.metagraph";

const SECTIONS = [
  { id: "neurons", name: "Neurons" },
  { id: "incentive", name: "Incentive" },
  { id: "owners", name: "Owners" },
  { id: "services", name: "Services" },
  { id: "commitments", name: "Commitments" },
] as const;

function ApiSources({ paths }: { paths: string[] }) {
  useRegisterApiSource(paths);
  return null;
}

/**
 * The emission field is per TEMPO and alpha-denominated outside root, where
 * it is TAO: the unit follows the netuid rather than the field's legacy name.
 */
function columnsFor(netuid: number): DataTableColumn<MetagraphNeuron>[] {
  const unit = netuid === 0 ? "τ" : "α";
  const score = (
    key: keyof MetagraphNeuron,
    label: string,
    definition: string,
    demote = false,
  ): DataTableColumn<MetagraphNeuron> => ({
    key: String(key),
    label,
    kind: "number",
    sortable: true,
    demote,
    definition,
    value: (row) => {
      const value = row[key];
      return typeof value === "number" ? value : null;
    },
    format: (value) => (typeof value === "number" ? scoreStr(value) : "—"),
  });
  return [
    { key: "uid", label: "UID", kind: "number", sortable: true, value: (row) => row.uid },
    {
      key: "hotkey",
      label: "Hotkey",
      kind: "link",
      lead: true,
      sortable: true,
      value: (row) => row.hotkey ?? null,
      format: (value) => shortKey(typeof value === "string" ? value : null),
      href: (row) =>
        row.hotkey
          ? row.validator_permit
            ? `/validators/${row.hotkey}`
            : `/accounts/${row.hotkey}`
          : undefined,
    },
    {
      key: "coldkey",
      label: "Coldkey",
      kind: "link",
      sortable: true,
      value: (row) => row.coldkey ?? null,
      format: (value) => shortKey(typeof value === "string" ? value : null),
      href: (row) => (row.coldkey ? `/accounts/${row.coldkey}` : undefined),
    },
    {
      key: "role",
      label: "Role",
      kind: "status",
      sortable: true,
      value: (row) => (row.validator_permit ? "validator" : "miner"),
    },
    {
      key: "stake_tao",
      label: "Stake weight",
      kind: "number",
      sortable: true,
      definition:
        "Voting weight: alpha stake plus the TAO-weighted root stake behind the hotkey. Not delegated principal.",
      value: (row) => row.stake_tao ?? null,
      format: (value) => (typeof value === "number" ? taoCompact(value) : "—"),
    },
    score("incentive", "Incentive", "This UID's share of the miner emission, 0 to 1."),
    score("dividends", "Dividends", "This UID's share of the validator emission, 0 to 1."),
    {
      key: "emission_tao",
      label: `Emission (${unit}/tempo)`,
      kind: "number",
      sortable: true,
      definition: `Emission per tempo (one epoch, usually 360 blocks), in ${netuid === 0 ? "TAO" : "the subnet's alpha"}.`,
      value: (row) => row.emission_tao ?? null,
      format: (value) => (typeof value === "number" ? taoCompact(value) : "—"),
    },
    score(
      "consensus",
      "Consensus",
      "The stake-weighted median weight validators set on this UID.",
      true,
    ),
    score(
      "validator_trust",
      "Validator trust",
      "How closely this validator's weights agree with consensus.",
      true,
    ),
    {
      key: "rank",
      label: "Rank",
      kind: "number",
      sortable: true,
      demote: true,
      value: (row) => row.rank ?? null,
      format: (value) => (typeof value === "number" ? scoreStr(value) : "—"),
    },
    {
      key: "active",
      label: "Active",
      kind: "status",
      sortable: true,
      demote: true,
      value: (row) => (row.active === true ? "active" : row.active === false ? "inactive" : null),
    },
    {
      key: "immunity",
      label: "Immune",
      kind: "status",
      sortable: true,
      definition: "Inside its immunity period: it cannot be deregistered yet.",
      value: (row) => (row.is_immunity_period === true ? "immune" : null),
    },
    {
      key: "registered_at_block",
      label: "Registered at",
      kind: "number",
      sortable: true,
      demote: true,
      value: (row) => row.registered_at_block ?? null,
      format: (value) => (typeof value === "number" ? `#${formatNumber(value)}` : "—"),
    },
    {
      key: "axon",
      label: "Axon",
      kind: "identifier",
      demote: true,
      value: (row) => row.axon ?? null,
    },
  ];
}

export function SubnetMetagraphPage() {
  useHashAnchor();
  const { netuid } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const { data: result } = useSuspenseQuery(subnetMetagraphQuery(netuid));
  const metagraph = result.data;
  const neurons = metagraph.neurons;

  const paths = useMemo(() => [`/api/v1/subnets/${netuid}/metagraph`], [netuid]);
  const columns = useMemo(() => columnsFor(netuid), [netuid]);
  const summary = useMemo(() => summarizeMetagraph(neurons), [neurons]);
  const owners = useMemo(() => coldkeyConcentration(neurons), [neurons]);
  const filtered = filterNeurons(neurons, { q: search.q, role: search.role });
  const filtersActive = Boolean(search.q.trim()) || search.role !== "all";
  const unit = netuid === 0 ? "τ" : "α";
  const setSearch = (next: Partial<typeof search>) =>
    void navigate({ search: (prev) => ({ ...prev, ...next }), replace: true });

  const topMiners = neurons
    .filter(
      (n) => n.validator_permit !== true && typeof n.incentive === "number" && n.incentive > 0,
    )
    .sort((a, b) => (b.incentive ?? 0) - (a.incentive ?? 0))
    .slice(0, 15);

  const cells: FactCells = [
    { label: "UIDs", value: formatNumber(summary.uids) },
    {
      label: "Validators / Miners",
      value: `${formatNumber(summary.validators)} / ${formatNumber(summary.miners)}`,
    },
    { label: "Earning miners", value: formatNumber(summary.earningMiners) },
    {
      label: `Emission per tempo`,
      value:
        summary.emissionPerTempo == null ? "—" : `${taoCompact(summary.emissionPerTempo)} ${unit}`,
    },
    { label: "Distinct coldkeys", value: formatNumber(summary.coldkeys) },
    {
      label: "Top 10 miners' incentive",
      value:
        summary.topTenIncentiveShare == null ? "—" : formatPct(summary.topTenIncentiveShare, 1),
    },
  ];

  const rawRows: RawRow[] = [
    ...paths.map((path) => ({
      label: "metagraph",
      value: `${API_BASE}${path}`,
      href: `${API_BASE}${path}`,
    })),
    {
      label: "metagraph (CSV)",
      value: `${API_BASE}/api/v1/subnets/${netuid}/metagraph?format=csv`,
      href: `${API_BASE}/api/v1/subnets/${netuid}/metagraph?format=csv`,
    },
    ...(metagraph.block_number != null
      ? [{ label: "block", value: String(metagraph.block_number) }]
      : []),
  ];

  return (
    <AppShell>
      <ApiSources paths={paths} />
      <AnalyticsPage
        sections={SECTIONS}
        hero={
          <>
            <EntityHero
              className="mg-hero--entity"
              crumbs={[
                { label: "Subnets", href: "/subnets" },
                { label: `SN${netuid}`, href: `/subnets/${netuid}` },
                { label: "Metagraph" },
              ]}
              name={`SN${netuid} metagraph`}
              sentence={
                <FactSentence>
                  Every UID on the subnet, as the chain holds it.{" "}
                  <Fact>{formatNumber(summary.uids)} UIDs</Fact>{" "}
                  <Fact>{formatNumber(summary.active)} active</Fact>{" "}
                  <Fact>{formatNumber(summary.immune)} in immunity</Fact>{" "}
                  {metagraph.block_number != null ? (
                    <Fact>at block #{formatNumber(metagraph.block_number)}</Fact>
                  ) : null}
                </FactSentence>
              }
              cells={cells}
              live={{
                updatedAt: metagraph.captured_at ?? result.meta?.generated_at ?? null,
                source: "chain-direct metagraph",
                onRefresh: () =>
                  void queryClient.invalidateQueries(metagraphedQueryInvalidationTarget()),
              }}
            />
            <SubnetNavigation netuid={netuid} />
          </>
        }
      >
        <AnalyticsSection
          id="neurons"
          name="Neurons"
          question="Find a UID."
          className="mg-directory-section mg-directory-section--table-first"
          visual={
            <DataTable
              // Keyed on the role, never the query: the search box is the
              // table's own, so a remount per keystroke would drop its focus.
              key={search.role}
              rows={filtered}
              columns={columns}
              rowKey={(row) => String(row.uid)}
              caption={
                filtersActive
                  ? `${formatNumber(filtered.length)} of ${formatNumber(neurons.length)} UIDs`
                  : `SN${netuid} metagraph`
              }
              captionCount={filtersActive ? null : neurons.length}
              search={{
                value: search.q,
                onChange: (q) => setSearch({ q }),
                placeholder: "UID, hotkey, coldkey or axon",
              }}
              filters={
                <FilterField label="Role">
                  <FilterSelect
                    className="min-h-11 appearance-auto!"
                    value={search.role}
                    onChange={(event) => setSearch({ role: event.target.value as NeuronRole })}
                  >
                    {NEURON_ROLES.map((role) => (
                      <option key={role} value={role}>
                        {ROLE_LABELS[role]}
                      </option>
                    ))}
                  </FilterSelect>
                </FilterField>
              }
              link={RouterLink}
              // At most 256 rows: one bounded viewport, with no page a
              // narrowing search could leave the reader stranded past.
              paginate={false}
              mobile="cards"
              source={`sn-${netuid}-neuron`}
              storageKey="subnet-metagraph-columns"
              empty={
                filtersActive ? (
                  <EmptyState
                    title="No UIDs match"
                    description="Clear the search or pick another role."
                  />
                ) : (
                  <EmptyState
                    title="No metagraph yet"
                    description="This subnet's metagraph has not been read yet."
                  />
                )
              }
            />
          }
          footnote={`stake weight, scores and emission per UID · captured ${metagraph.captured_at ?? "time unavailable"} · chain-direct`}
        />
        <AnalyticsSection
          id="incentive"
          name="Incentive"
          question="Which miners the subnet pays."
          visual={
            topMiners.length > 0 ? (
              <RankedRails
                items={topMiners.map((n) => ({
                  key: String(n.uid),
                  label: `UID ${n.uid}`,
                  value: n.incentive ?? 0,
                  href: n.hotkey ? `/accounts/${n.hotkey}` : undefined,
                  detail: [
                    { key: "hotkey", label: "Hotkey", value: shortKey(n.hotkey) },
                    {
                      key: "emission",
                      label: `Emission/tempo`,
                      value: `${taoCompact(n.emission_tao)} ${unit}`,
                    },
                  ],
                }))}
                formatValue={(value) => formatPct(value, 2)}
                columns={{ value: "Incentive", name: "Miner", track: "Share of miner incentive" }}
                ariaLabel={`Subnet ${netuid} miners by incentive`}
                source={`sn-${netuid}-neuron`}
              />
            ) : (
              <p className="mg-section-empty">No miner has incentive in this snapshot.</p>
            )
          }
          footnote={
            <>
              the {formatNumber(topMiners.length)} highest of {formatNumber(summary.earningMiners)}{" "}
              earning miners ·{" "}
              <Link
                to="/subnets/$netuid/distribution"
                params={{ netuid }}
                search={{ metric: "incentive" }}
                className="mg-section-more mg-tap-target"
              >
                How every field spreads
              </Link>
            </>
          }
        />
        <AnalyticsSection
          id="owners"
          name="Owners"
          question="Who holds several UIDs."
          visual={
            owners.length > 0 ? (
              <RankedRails
                items={owners.map((owner) => ({
                  key: owner.coldkey,
                  label: shortKey(owner.coldkey),
                  value: owner.uids.length,
                  href: `/accounts/${owner.coldkey}`,
                  detail: [
                    {
                      key: "uids",
                      label: "UIDs",
                      value:
                        owner.uids.length > 12
                          ? `${owner.uids.slice(0, 12).join(", ")} …`
                          : owner.uids.join(", "),
                    },
                  ],
                }))}
                formatValue={(value) => `${formatNumber(value)} ${value === 1 ? "UID" : "UIDs"}`}
                columns={{ value: "UIDs", name: "Coldkey", track: "UIDs held" }}
                ariaLabel={`Subnet ${netuid} coldkeys holding several UIDs`}
                source={`sn-${netuid}-coldkey`}
              />
            ) : (
              <p className="mg-section-empty">Every UID belongs to a different coldkey.</p>
            )
          }
          footnote={`${formatNumber(summary.coldkeys)} distinct coldkeys over ${formatNumber(summary.uids)} UIDs`}
        />
        <ServicesEvidence netuid={netuid} />
        <CommitmentsEvidence netuid={netuid} />
        <Raw rows={rawRows} title={`SN${netuid} metagraph API`} />
      </AnalyticsPage>
    </AppShell>
  );
}
