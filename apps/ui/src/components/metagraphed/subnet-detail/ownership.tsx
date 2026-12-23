import { FactStrip, RankedRails, SectionHead, type FactCells } from "@jsonbored/ui-kit";
import type { CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { formatCompact, formatDecimal, formatNumber } from "@/lib/metagraphed/format";
import { subnetConvictionQuery } from "@/lib/metagraphed/queries";
import type { SubnetControl, SubnetConviction } from "@/lib/metagraphed/types";
import { shortKey } from "@/lib/metagraphed/validator-operators";
import { ErrorState } from "../states";
import { Account, Block } from "../subnet-change";
import { LockActions } from "./lock-actions";

const statusLabel = {
  no_locks: "No active locks",
  owner_leads: "The current owner leads",
  age_restricted: "Registration too recent for a transfer",
  no_eligible_alpha: "No eligible alpha",
  below_threshold: "Challenger below the threshold",
  at_boundary: "Too close to the threshold to call",
  threshold_exceeded: "Threshold exceeded · transfer unconfirmed",
} satisfies Record<SubnetControl["status"], string>;

/** Why no standing is shown, in the API's terms. */
function withheldText(withheld: SubnetConviction["ownership_withheld"]) {
  return withheld?.reason === "unreviewed-runtime"
    ? `The chain runs runtime ${withheld.spec_version ?? "unknown"}, whose ownership rule has not been reviewed here yet. No standing is shown until it is. The timeline lists recorded changes.`
    : "Ownership evidence is incomplete. Check the timeline for recorded changes.";
}

function exactAlpha(raw: string) {
  const digits = raw.padStart(10, "0");
  return `${digits.slice(0, -9)}.${digits.slice(-9)} α`;
}

function compactAlpha(raw: number) {
  const amount = raw / 1e9;
  return `${amount >= 1000 ? formatCompact(amount) : formatNumber(amount)} α`;
}

function ThresholdBar({ control }: { control: SubnetControl }) {
  const leader = control.leader_percent;
  const required = control.threshold_percent;
  if (leader === null || required === null) return null;
  const leaderWidth = Math.min(100, Math.max(0, leader));
  const requiredPosition = Math.min(100, Math.max(0, required));
  return (
    <div className="grid gap-1">
      <div
        className="relative h-2 border-y border-rule"
        role="img"
        aria-label={`Leader share ${leader}% against required share ${required}%`}
      >
        <span
          className="absolute inset-y-0 left-0 bg-[var(--chart-3)]"
          style={{ width: `${leaderWidth}%` } as CSSProperties}
          aria-hidden="true"
        />
        <span
          className="absolute inset-y-[-2px] w-px bg-ink"
          style={{ left: `${requiredPosition}%` } as CSSProperties}
          aria-hidden="true"
        />
      </div>
      <p className="text-11 text-ink-muted">
        Leader share {formatNumber(leader)}% · required &gt; {formatNumber(required)}%
      </p>
    </div>
  );
}

function ConvictionRails({ board }: { board: SubnetConviction }) {
  if (board.leaderboard.length === 0) return null;
  return (
    <RankedRails
      items={board.leaderboard.map((row) => ({
        key: row.hotkey,
        label: shortKey(row.hotkey),
        value: row.conviction / 1e9,
        secondary: row.locked_mass / 1e9,
        href: `/accounts/${row.hotkey}`,
        detail: [
          { key: "locked", label: "Locked", value: compactAlpha(row.locked_mass) },
          { key: "conviction", label: "Conviction", value: compactAlpha(row.conviction) },
        ],
      }))}
      formatValue={(value) => compactAlpha(value * 1e9)}
      formatSecondary={(value) => compactAlpha(value * 1e9)}
      scale="sqrt"
      secondaryScale="own"
      columns={{ value: "Conviction", name: "Hotkey", track: "Relative", secondary: "Locked α" }}
      ariaLabel="Conviction by hotkey"
      source="subnet-conviction"
    />
  );
}

function Wallet({ label, address }: { label: string; address: string }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <dt className="text-ink-muted">{label}</dt>
      <dd>
        <Link
          to="/accounts/$ss58"
          params={{ ss58: address }}
          className="mg-focus-ring inline-block min-h-11 py-2 font-mono underline underline-offset-2"
          aria-label={`${label} ${address}`}
        >
          {shortKey(address)}
        </Link>
      </dd>
    </div>
  );
}

function Standing({
  netuid,
  board,
  control,
}: {
  netuid: number;
  board: SubnetConviction;
  control: SubnetControl;
}) {
  const leader = board.leaderboard[0];
  const challenger = control.leader_coldkey && control.leader_coldkey !== control.owner_coldkey;
  const gap = control.gap_alpha;
  const ageMet = board.queried_at_block! >= control.eligible_at;
  const cells: FactCells = [
    {
      label: "Locked for leader",
      value: leader ? compactAlpha(leader.locked_mass) : "—",
    },
    {
      label: "Matured conviction",
      value: leader ? compactAlpha(leader.conviction) : "—",
    },
    {
      label: "Share of eligible supply",
      value: control.leader_percent == null ? "—" : `${formatNumber(control.leader_percent)}%`,
    },
    { label: "Required share", value: `> ${formatNumber(control.threshold_percent)}%` },
  ];
  return (
    <div className="grid min-w-0 gap-3">
      <div>
        <h3 className="font-medium">{statusLabel[control.status]}</h3>
        <dl className="flex flex-wrap gap-x-6">
          <Wallet label="Registered owner" address={control.owner_coldkey} />
          {challenger ? <Wallet label="Challenger" address={control.leader_coldkey!} /> : null}
        </dl>
      </div>
      {leader ? <FactStrip cells={cells} /> : null}
      <ThresholdBar control={control} />
      <ConvictionRails board={board} />
      <p>
        {challenger && gap != null && control.status !== "at_boundary" ? (
          <>
            The leader is {formatNumber(Math.abs(gap))} α of conviction{" "}
            {gap > 0 ? "below" : "above"} the threshold.{" "}
          </>
        ) : null}
        {ageMet ? (
          "This registration meets the age requirement."
        ) : (
          <>The age requirement first clears at block {formatNumber(control.eligible_at)}.</>
        )}
      </p>
      <p className="text-ink-muted">
        Holders lock alpha behind a hotkey. A challenger’s support matures over time. The owner’s
        hotkey gets full credit for its remaining locks. A transfer requires one hotkey to exceed
        the threshold at a successful epoch.
      </p>
      <details>
        <summary className="mg-focus-ring min-h-11 cursor-pointer py-2">
          Keys, supply and lock evidence
        </summary>
        <div className="grid min-w-0 gap-2 break-words">
          <p>
            Owner coldkey · <Account ss58={control.owner_coldkey} />
          </p>
          <p>
            Owner hotkey · <Account ss58={board.owner_hotkey!} />
          </p>
          {challenger ? (
            <p>
              Leading coldkey · <Account ss58={control.leader_coldkey!} />
            </p>
          ) : null}
          <p>
            Registered at <Block height={control.registered_at} />
          </p>
          <dl className="grid gap-1">
            {[
              ["Outstanding", control.alpha_out_raw],
              ["Less protocol holdings", control.protocol_alpha_raw],
              ["Less burned", control.burned_alpha_raw],
              ["Eligible supply", control.eligible_alpha_raw],
            ].map(([label, amount]) => (
              <div key={label} className="flex flex-wrap justify-between gap-x-2">
                <dt className="text-ink-muted">{label}</dt>
                <dd className="tabular-nums">{exactAlpha(amount!)}</dd>
              </div>
            ))}
          </dl>
          {leader ? (
            <ol>
              {board.leaderboard.map((row, i) => (
                <li key={row.hotkey} className="border-t border-rule py-2">
                  {i === 0 ? "Leading hotkey" : `Hotkey ${i + 1}`} · <Account ss58={row.hotkey} />
                  <p className="tabular-nums">
                    Locked {formatDecimal(row.locked_mass / 1e9, 9)} α · Estimated conviction{" "}
                    {formatDecimal(row.conviction / 1e9, 9)} α
                  </p>
                </li>
              ))}
            </ol>
          ) : null}
          <p>
            Estimates use the locks and rates at this block. Protocol holdings and burned alpha are
            excluded from eligible supply.
          </p>
          <p className="break-all font-mono text-11">
            Finney {control.spec_version} · {control.block_hash}
          </p>
        </div>
      </details>
      <p className="mg-section-note">
        Finalized · <Block height={board.queried_at_block!} /> ·{" "}
        <Link
          to="/subnets/$netuid/registrations"
          params={{ netuid }}
          hash="timeline"
          className="underline underline-offset-2"
        >
          See recorded ownership changes
        </Link>
      </p>
    </div>
  );
}

export function OwnershipSection({ netuid }: { netuid: number }) {
  const { ref, nearViewport } = useNearViewport<HTMLDivElement>();
  useRegisterApiSource(nearViewport ? [`/api/v1/subnets/${netuid}/conviction`] : []);
  const query = useQuery({
    ...subnetConvictionQuery(netuid),
    enabled: nearViewport,
    retry: 0,
  });
  const board = query.data?.data;
  const control = board?.ownership;
  return (
    <section id="ownership" className="mg-section-evidence" aria-labelledby="ownership-heading">
      <SectionHead
        id="ownership-heading"
        name="Ownership"
        question="Who controls the subnet and how close is a change?"
      />
      <div className="mg-section-visual" ref={ref}>
        {!nearViewport || query.isPending ? (
          <p role="status">Reading finalized ownership…</p>
        ) : query.isError ? (
          <ErrorState
            error={query.error}
            onRetry={() => void query.refetch()}
            context="ownership"
          />
        ) : board && control && Object.hasOwn(statusLabel, control.status) ? (
          <Standing netuid={netuid} board={board} control={control} />
        ) : (
          <p className="mg-section-empty">{withheldText(board?.ownership_withheld)}</p>
        )}
        <LockActions netuid={netuid} registeredAt={control?.registered_at} />
      </div>
    </section>
  );
}
