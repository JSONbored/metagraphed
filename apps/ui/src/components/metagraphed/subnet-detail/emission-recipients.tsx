import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AnalyticsSection,
  ChartTooltip,
  DataTable,
  RangeControl,
  SeriesPaletteRegistry,
  Skeleton,
  StackedColumns,
  useActiveEntity,
  type DataTableColumn,
  type SeriesPalette,
} from "@jsonbored/ui-kit";
import {
  subnetEmissionRecipientsQuery,
  subnetEmissionSplitQuery,
  type RecipientWindow,
} from "@/lib/metagraphed/queries";
import {
  formatAbsoluteTime,
  formatAmount,
  formatAtomicAmount,
  formatCompact,
  formatNumber,
  formatPct,
  formatSignedPct,
  formatTao,
  formatTaoPerAlpha,
  formatUsd,
} from "@/lib/metagraphed/format";
import { useHydrated } from "@/hooks/use-hydrated";
import { ROOT_NETUID } from "@/lib/metagraphed/bittensor";
import { ErrorState } from "@/components/metagraphed/states";
import { Account, Block } from "../subnet-change";
import {
  openingSlot,
  recipientColumns,
  recipientRows,
  recipientSentence,
  SERIES_KEYS,
  slotSpan,
  SWATCH,
  type EmissionRecipients,
  type OpenSlot,
  type RecipientAccount,
  type RecipientRow,
} from "./emission-recipients-logic";
import { emissionSplitEmptyReason, sectionEmpty } from "./subnet-detail-logic";
import { TreasurySources, TreasuryPolicy } from "./treasury";

const WINDOWS = (["1d", "7d", "30d"] as const).map((value) => ({ value, label: value }));
const SLOTS = [
  { value: "miners", label: "Miners" },
  { value: "validators", label: "Validators" },
] as const;

/** The daily columns in the bars' colours, whatever ramp slot a key takes. */
class RecipientPalette extends SeriesPaletteRegistry {
  constructor() {
    super();
    this.assign(SERIES_KEYS);
  }
  override palette(): SeriesPalette {
    const ramp = super.palette();
    return {
      ...ramp,
      colorOf: (key) => (key in SWATCH ? SWATCH[key as keyof typeof SWATCH] : ramp.colorOf(key)),
    };
  }
}

/** The bars' row is half a gap wider than the plot on each side. The scroller
 * holds both halves, or a chart whose days all fit still scrolls by them: its
 * first column is cut, under a cue for days that are not there. */
const DAILY_CLASS =
  "[&_.mg-stack-scroll]:[margin-inline:calc(var(--mg-stack-gap)/-2)] [&_.mg-stack-scroll]:[padding-inline:calc(var(--mg-stack-gap)/2)]";

/** A segment this wide holds its label on a phone. */
const LABELLED = 0.15;

const alpha = (value: number | null) => formatAmount(value, "α");

/** The wide segments' names, over or under the bar they line up with. */
function Labels({ rows }: { rows: RecipientRow[] }) {
  const whole = rows.reduce((sum, row) => sum + row.share, 0);
  return (
    <div className="flex min-w-0 gap-0.5 text-11 text-ink" aria-hidden="true">
      {rows
        .filter((row) => row.share > 0)
        .map((row) => (
          <span
            key={row.key}
            className="min-w-0 flex-[var(--weight)_1_0%] truncate pr-1"
            style={{ "--weight": String(row.share / whole) } as CSSProperties}
          >
            {row.share / whole >= LABELLED
              ? `${row.short} ${formatPct(row.share).replace(".0%", "%")}`
              : null}
          </span>
        ))}
    </div>
  );
}

/** One bar whose segments share their rows' marks, so either lights the other. */
function Bar({ rows, source, label }: { rows: RecipientRow[]; source: string; label: string }) {
  const { active, set, clear } = useActiveEntity();
  const whole = rows.reduce((sum, row) => sum + row.share, 0);
  const lit = active && rows.some((row) => row.key === active.key) ? active.key : null;
  return (
    <div
      className="mg-composition-bar"
      role="img"
      aria-label={`${label}: ${rows.map((row) => `${row.label} ${formatPct(row.share)}`).join(", ")}`}
    >
      {rows
        .filter((row) => row.share > 0)
        .map((row) => (
          <i
            key={row.key}
            data-entity={row.key}
            data-active={lit === row.key ? "true" : undefined}
            data-dim={lit && lit !== row.key ? "true" : undefined}
            onPointerEnter={(event) => {
              if (event.pointerType === "touch") return;
              set({
                key: row.key,
                source,
                element: event.currentTarget,
                data: {
                  title: row.label,
                  total: formatPct(row.share),
                  note: row.alphaDay === null ? undefined : `${alpha(row.alphaDay)} a day`,
                },
              });
            }}
            onPointerLeave={(event) => {
              if (event.pointerType !== "touch") clear();
            }}
            style={
              { "--weight": String(row.share / whole), "--swatch": row.swatch } as CSSProperties
            }
          />
        ))}
    </div>
  );
}

/**
 * The two joined bars: the whole emission, and one slot of it opened to the
 * full width under the segment it comes from.
 */
function Picture({
  rows,
  slot,
  onSlot,
  netuid,
}: {
  rows: RecipientRow[];
  slot: OpenSlot;
  onSlot: (slot: OpenSlot) => void;
  netuid: number;
}) {
  const slots = rows.filter((row) => row.of === null);
  const opened = rows.filter((row) => row.of === slot && row.share > 0);
  const { from, to } = slotSpan(rows, slot);
  const source = `sn-${netuid}-recipients`;
  return (
    <div className="relative grid min-w-0 gap-1">
      <Labels rows={slots} />
      <Bar rows={slots} source={source} label={`Subnet ${netuid} emission by recipient`} />
      <svg
        className="block h-6 w-full fill-(--layer)"
        viewBox="0 0 100 24"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        {opened.length > 0 ? <polygon points={`${from},0 ${to},0 100,24 0,24`} /> : null}
      </svg>
      {opened.length > 0 ? (
        <>
          <Bar rows={opened} source={source} label={`Subnet ${netuid} ${slot} by recipient`} />
          <Labels rows={opened} />
        </>
      ) : (
        <p className="mg-section-empty">The split pays {slot} nothing in this period.</p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-11 text-ink-muted">
        <span>Second bar</span>
        <RangeControl options={SLOTS} value={slot} onChange={onSlot} label="Slot opened" />
      </div>
      <ChartTooltip top="mark" />
    </div>
  );
}

function Links({ account }: { account: RecipientAccount }) {
  return (
    <ul className="mt-1 grid gap-1 text-ink-muted">
      {account.links.map((link) => (
        <li key={`${link.relation}-${link.block_number}`}>
          {link.transfers === null ? (
            <>
              Coldkey swap,{" "}
              <a className="underline" href={link.source_url}>
                block {formatNumber(link.block_number)}
              </a>
            </>
          ) : (
            <>
              {formatNumber(link.transfers)} direct{" "}
              {link.relation === "stake-from-owner" ? "stake" : "TAO"}{" "}
              {link.transfers === 1 ? "transfer" : "transfers"} from the owner&apos;s account
              {link.amount_rao === null
                ? ", amount not summed"
                : `, ${formatAtomicAmount(link.amount_rao, "τ")}`}
              {", first in "}
              <a className="underline" href={link.source_url}>
                block {formatNumber(link.block_number)}
              </a>
              {link.last_block !== null && link.last_block !== link.block_number ? (
                <>
                  {", newest in "}
                  <Block height={link.last_block} />
                </>
              ) : null}
            </>
          )}
          {link.observed_at ? ` · ${formatAbsoluteTime(link.observed_at)}` : ""}
        </li>
      ))}
    </ul>
  );
}

/** The accounts under a part, each with its UIDs, pay and events. */
function Accounts({ accounts }: { accounts: RecipientAccount[] }) {
  return (
    <ul className="grid gap-3">
      {accounts.map((account) => (
        <li key={account.coldkey} className="min-w-0">
          <Account ss58={account.coldkey} /> · UID {account.uids.join(", ")} ·{" "}
          {formatPct(account.share, 2)}
          {account.alpha_day === null ? "" : ` · ${alpha(account.alpha_day)} a day`}
          {account.links.length > 0 ? <Links account={account} /> : null}
        </li>
      ))}
    </ul>
  );
}

function Gamma({ netuid }: { netuid: number }) {
  const { data } = useQuery({ ...subnetEmissionSplitQuery(netuid), retry: 0 });
  const targets = data?.data.split?.gamma_shares ?? [];
  return (
    <p>
      The split converts this alpha into the gamma of other subnets.
      {targets.length > 0
        ? ` Now: ${targets.map((row) => `SN${row.target_netuid} ${formatPct(row.share)}`).join(", ")}.`
        : null}
    </p>
  );
}

/** What stands behind one row. */
function Evidence({ row, data }: { row: RecipientRow; data: EmissionRecipients }): ReactNode {
  const split = data.splits[0];
  const listed = data.accounts.filter((account) => account.part === row.part);
  switch (row.part) {
    case "owner":
      return (
        <p>
          The owner slot of the subnet&apos;s split, paid outside the UIDs
          {data.owner_coldkey ? (
            <>
              {" to "}
              <Account ss58={data.owner_coldkey} />
            </>
          ) : null}
          .{split ? ` The split in force now sets ${formatPct(split.owner)}.` : ""}
        </p>
      );
    case "validators":
      return (
        <p>
          The validator slot of the subnet&apos;s split, divided by each validator&apos;s dividends.
          Most of it goes to the accounts staked behind a validator.
        </p>
      );
    case "other_validators":
      return (
        <p>
          Every validator the owner&apos;s keys do not hold. Each keeps its take, and the rest goes
          to the accounts staked behind it.
        </p>
      );
    case "owner_validators": {
      const kept = data.owner_validator_split;
      return (
        <>
          <p>
            Paid to validators the owner&apos;s keys hold, not to the owner.{" "}
            {kept
              ? `By their take and stake now, ${formatPct(kept.take)} of the emission is their take, ${formatPct(kept.own_stake)} goes to the owner's own stake and ${formatPct(kept.stakers)} to their other stakers.`
              : "Their take or stake is not recorded, so what their stakers receive is unknown."}
          </p>
          <Accounts accounts={listed} />
        </>
      );
    }
    case "miners":
      return (
        <>
          <p>
            The miner slot of the subnet&apos;s split, divided by each UID&apos;s incentive over
            every mechanism. {formatNumber(data.miners_paid)} accounts besides the owner&apos;s hold
            incentive.
            {split && split.miners === 0 ? (
              <>
                {" The split has paid miners nothing since "}
                <Block height={split.valid_from} />.
              </>
            ) : null}
          </p>
          <TreasurySources netuid={data.netuid} />
        </>
      );
    case "treasury":
      return (
        <>
          <p>
            {row.share > 0
              ? `Received ${formatPct(row.share)} of the emission in this period.`
              : "Receives nothing in this period, because the split pays miners nothing or no incentive reached it."}{" "}
            The name is the project&apos;s own, from a reviewed record of its published policy.
          </p>
          <Accounts accounts={listed} />
          <TreasuryPolicy netuid={data.netuid} />
        </>
      );
    case "same_owner":
      return (
        <>
          <p>A coldkey swap on chain links these accounts to the owner&apos;s.</p>
          <Accounts accounts={listed} />
        </>
      );
    case "paid_by_owner":
      return (
        <>
          <p>
            The owner&apos;s account sent these accounts TAO or stake directly. A transfer proves
            only itself and can be an ordinary payment. Paths through other accounts are not read.
          </p>
          <Accounts accounts={listed} />
        </>
      );
    case "largest_miners":
      return row.account ? <Accounts accounts={[row.account]} /> : null;
    case "other_miners":
      return (
        <p>
          Every miner no other row names.
          {data.paid_beside_many
            ? ` The owner's account also paid ${formatNumber(data.paid_beside_many)} miners directly, in a period of 30 days in which it paid 25 accounts or more. Such a payment says nothing about one of them, so they are not set apart.`
            : ""}
          {data.owner_links_read
            ? ""
            : " The owner's transfers could not be read, so miners it paid may be among them."}
        </p>
      );
    case "withheld":
      return (
        <>
          <p>
            Miner incentive on UIDs the owner&apos;s keys hold. The chain burns or recycles it
            instead of paying it.
          </p>
          <Accounts accounts={listed} />
        </>
      );
    case "gamma":
      return <Gamma netuid={data.netuid} />;
    case "burned":
    case "recycled":
      return (
        <p>
          The {row.part === "burned" ? "burn" : "recycle"} slot of the subnet&apos;s split. No
          account receives it.
        </p>
      );
    case "validators_not_attributed":
    case "miners_not_attributed":
      return (
        <p>
          The split sets this aside, and no registered account was seen to be paid it: no UID earned
          from it in some epochs, or the UID&apos;s holder is not recorded.
        </p>
      );
    default:
      return null;
  }
}

/** Each column has a width, or the table gives a name no more room than a number.
 * A name keeps to two lines and fits a phone beside its share. The rest scrolls
 * in, and no figure is cut. */
const COLUMNS: DataTableColumn<RecipientRow>[] = [
  {
    key: "recipient",
    label: "Recipient",
    lead: true,
    width: 248,
    value: (row) => (row.account ? row.account.coldkey : row.label),
    render: (row) => (
      <span
        className={
          row.of
            ? "inline-flex items-center gap-2 pl-4 text-left text-13 whitespace-normal"
            : "inline-flex items-center gap-2 text-left text-13 font-semibold whitespace-normal"
        }
      >
        <i className="mg-swatch shrink-0" style={{ "--swatch": row.swatch } as CSSProperties} />
        {/* The cell is the row's button, so the account's link is in the evidence. */}
        {row.label}
      </span>
    ),
  },
  {
    key: "share",
    label: "Share",
    kind: "number",
    width: 84,
    value: (row) => row.share,
    format: (_, row) => formatPct(row.share),
  },
  {
    key: "alpha",
    label: "Alpha a day",
    kind: "number",
    width: 112,
    value: (row) => row.alphaDay,
    format: (_, row) => (row.alphaDay === null ? "—" : formatCompact(row.alphaDay)),
  },
  {
    key: "tao",
    label: "TAO a day",
    kind: "number",
    width: 100,
    value: (row) => row.taoDay,
    format: (_, row) => formatTao(row.taoDay),
  },
  {
    key: "usd",
    label: "USD a day",
    kind: "number",
    width: 112,
    value: (row) => row.usdDay,
    format: (_, row) => formatUsd(row.usdDay),
  },
  {
    key: "change",
    label: "Change",
    kind: "number",
    width: 100,
    value: (row) => row.change,
    format: (_, row) => formatSignedPct(row.change).replace("%", " pts"),
  },
];

/** The period, blocks and prices behind every figure. */
function Basis({ data }: { data: EmissionRecipients }) {
  const { epochs, price, splits } = data;
  const oldest = data.points.at(-1);
  const changed = splits.slice(0, -1);
  return (
    <div className="grid gap-1 text-11 text-ink-muted">
      {epochs ? (
        <p>
          Paid on chain over {formatNumber(epochs.count)} epochs, blocks{" "}
          {formatNumber(epochs.first_block)} to {formatNumber(epochs.last_block)}. Shares are of the
          whole emission.
          {data.points.length > 1 && oldest
            ? ` Change compares ${data.points[0]!.day} with ${oldest.day}, in percentage points.`
            : ""}
        </p>
      ) : null}
      {splits[0] ? (
        <p>
          Split declared on chain since <Block height={splits[0].valid_from} />: owner{" "}
          {formatPct(splits[0].owner)}, validators {formatPct(splits[0].validators)}, miners{" "}
          {formatPct(splits[0].miners)}, burned {formatPct(splits[0].burned)}, recycled{" "}
          {formatPct(splits[0].recycled)}, gamma {formatPct(splits[0].gamma)}.
          {changed.length > 0
            ? ` It changed ${changed.length === 1 ? "once" : `${formatNumber(changed.length)} times`} in this period, so the shares above mix both sides of a change.`
            : ""}
        </p>
      ) : null}
      {price ? (
        <p>
          TAO and USD are at the prices of {formatAbsoluteTime(price.observed_at)}:{" "}
          {formatTaoPerAlpha(price.alpha_price_tao)} an alpha
          {price.tao_usd === null
            ? ". No current USD price is held."
            : ` and ${formatUsd(price.tao_usd)} a TAO.`}
        </p>
      ) : null}
    </div>
  );
}

/** The parts by day, in the bars' own colours. */
function Daily({ data }: { data: EmissionRecipients }) {
  const registry = useMemo(() => new RecipientPalette(), []);
  const { unit, columns } = recipientColumns(data);
  if (columns.length < 2) return null;
  return (
    <StackedColumns
      id={`sn-${data.netuid}-recipients-daily`}
      className={DAILY_CLASS}
      columns={columns}
      seriesOrder={SERIES_KEYS}
      registry={registry}
      other="Not attributed"
      formatValue={(value) => (unit === "alpha" ? alpha(value) : formatPct(value / 100))}
      ariaLabel={`Subnet ${data.netuid} emission by recipient and day`}
      columnSource={`sn-${data.netuid}-recipients-day`}
    />
  );
}

/** The days a period spans: its own, and the one it starts in. */
const DAYS: Record<RecipientWindow, number> = { "1d": 2, "7d": 8, "30d": 31 };

/** What stands under the bars, at its own size, so that nothing below the
 * section moves when the read arrives. */
function Pending({ netuid, window }: { netuid: number; window: RecipientWindow }) {
  return (
    <div className="mt-6 grid min-w-0 gap-6">
      <DataTable
        rows={[]}
        columns={COLUMNS}
        rowKey={(row) => row.key}
        caption={`SN${netuid} emission by recipient`}
        source={`sn-${netuid}-recipients`}
        dense
        mobile="scroll"
        loading
      />
      <Skeleton className="h-60 w-full lg:h-40" />
      <StackedColumns
        id={`sn-${netuid}-recipients-daily`}
        className={DAILY_CLASS}
        columns={[]}
        seriesOrder={SERIES_KEYS}
        ariaLabel={`Subnet ${netuid} emission by recipient and day`}
        loading
        loadingColumns={DAYS[window]}
      />
    </div>
  );
}

/**
 * Where a subnet's emission goes: one sentence, the whole emission over one
 * slot of it opened, a table that is the legend and the evidence, and the same
 * parts by day. All of it is one read (/emission-recipients).
 */
export function EmissionRecipientsSection({
  netuid,
  children,
}: {
  netuid: number;
  children?: ReactNode;
}) {
  const [window, setWindow] = useState<RecipientWindow>("7d");
  const [chosen, setSlot] = useState<OpenSlot | null>(null);
  const query = useQuery({ ...subnetEmissionRecipientsQuery(netuid, window), retry: 0 });
  const hydrated = useHydrated();
  const loading = !hydrated || query.isPending;
  const data = query.data?.data;
  const sentence = data ? recipientSentence(data) : null;
  const rows = useMemo(() => (data ? recipientRows(data) : []), [data]);

  return (
    <AnalyticsSection
      id="emission-split"
      name="Value flow"
      question="Where this subnet's emission goes, and who is paid from it."
      controls={
        <RangeControl
          options={WINDOWS}
          value={window}
          onChange={setWindow}
          label="Emission period"
        />
      }
      visual={
        loading ? (
          <div className="grid gap-6" role="status" aria-label="Loading where emission goes">
            <Skeleton className="h-36 w-full lg:h-12" />
            <Skeleton className="h-6 w-full" />
            <Skeleton className="h-6 w-full" />
          </div>
        ) : query.isError ? (
          <ErrorState
            error={query.error}
            onRetry={() => void query.refetch()}
            context={`${window} emission recipients`}
          />
        ) : data && sentence ? (
          <div className="grid min-w-0 gap-6">
            <p className="text-16 text-ink-strong">{sentence}</p>
            <Picture
              rows={rows}
              slot={chosen ?? openingSlot(data)}
              onSlot={setSlot}
              netuid={netuid}
            />
          </div>
        ) : null
      }
      empty={sectionEmpty(loading, emissionSplitEmptyReason(netuid))}
      after={
        <>
          {loading && netuid !== ROOT_NETUID ? <Pending netuid={netuid} window={window} /> : null}
          {!loading && data && sentence ? (
            <div className="mt-6 grid min-w-0 gap-6">
              <DataTable
                rows={rows}
                columns={COLUMNS}
                rowKey={(row) => row.key}
                caption={`SN${netuid} emission by recipient`}
                paginate={false}
                expand={(row) => (
                  // The table scrolls sideways on a phone; its evidence does not.
                  <div className="sticky left-0 grid min-w-0 max-w-[calc(100vw-4rem)] gap-3 whitespace-normal text-13 [overflow-wrap:anywhere]">
                    <Evidence row={row} data={data} />
                  </div>
                )}
                source={`sn-${netuid}-recipients`}
                dense
                mobile="scroll"
              />
              <Basis data={data} />
              <Daily data={data} />
            </div>
          ) : null}
          {children}
        </>
      }
    />
  );
}
