import { FactStrip, SectionHead } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { formatNumber, formatPct } from "@/lib/metagraphed/format";
import type { ChainLending, EmissionPipelineChainState } from "@/lib/metagraphed/types";
import { asRao, raoToTao } from "@/lib/metagraphed/units";

const enabled = (on: boolean) => (on ? "Enabled" : "Disabled");
const rate = (bps: number) => formatPct(bps / 10_000, 2);

// Finney v508 post-state. Lending retains the short APR word for compatibility.
const MEASURED_SHORT_YIELD_FROM = 9_737_440;

function LendingTerms({
  terms,
  measuredShortYield,
  shortMultiplier,
  shortMinHold,
}: {
  terms: NonNullable<ChainLending["terms"]>;
  measuredShortYield: boolean;
  shortMultiplier: number;
  shortMinHold: string | null | undefined;
}) {
  const minimum = raoToTao(asRao(BigInt(terms.min_notional_rao)));
  return (
    <details className="mt-2 min-w-0 border-t border-rule">
      <summary className="mg-focus-ring min-h-11 cursor-pointer py-3">
        Rates, borrowing limits and duration
      </summary>
      <p className="mg-section-note">
        Minimum position size {minimum} TAO · Interest interval{" "}
        {formatNumber(terms.charge_interval_blocks)} blocks. Actual interest depends on the subnet
        and the position.
        {measuredShortYield && (
          <>
            {" "}
            Shorts use measured staker yield or, until the first measurement,{" "}
            {formatNumber(shortMultiplier)} × the root proportion. Higher utilization raises the
            rate toward the cap.
          </>
        )}
        {shortMinHold && shortMinHold !== "0" && (
          <>
            {" "}
            A new short closed within {BigInt(shortMinHold).toLocaleString("en-US")} blocks also
            pays the staker yield for the blocks left.
          </>
        )}
      </p>
      <div className="grid min-w-0 gap-4 py-2 md:grid-cols-2">
        {[
          {
            name: "Shorts",
            basis: measuredShortYield
              ? ["Rate basis", "Staker yield"]
              : ["APR floor", rate(terms.short_apr_bps)],
            cap: terms.short_rate_cap_bps,
            share: terms.max_short_share_bps,
            duration: terms.max_short_duration_blocks,
          },
          {
            name: "Longs and buy longs",
            basis: ["APR floor", rate(terms.long_apr_bps)],
            cap: terms.long_rate_cap_bps,
            share: terms.max_long_share_bps,
            duration: terms.max_long_duration_blocks,
          },
        ].map((side) => (
          <div className="min-w-0" key={side.name}>
            <h4 className="font-medium text-ink-strong">{side.name}</h4>
            <dl className="grid gap-1">
              {[
                side.basis,
                ["Rate cap", rate(side.cap)],
                ["Pool share limit", rate(side.share)],
                ["Maximum duration", `${formatNumber(side.duration)} blocks`],
              ].map(([label, value]) => (
                <div className="flex flex-wrap justify-between gap-x-2" key={label}>
                  <dt className="text-ink-muted">{label}</dt>
                  <dd className="tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>
    </details>
  );
}

export function ChainLendingEvidence({
  pending,
  state,
}: {
  pending: boolean;
  state?: EmissionPipelineChainState;
}) {
  const lending = state?.lending;
  const block = state?.block;
  return (
    <section id="lending" className="mg-section-evidence" aria-labelledby="lending-heading">
      <SectionHead
        id="lending-heading"
        name="Lending"
        question="Which positions can open on Finney?"
      />
      {pending ? (
        <p className="mg-section-note">Loading lending settings…</p>
      ) : !lending || !block || !/^0x[0-9a-f]{64}$/i.test(state?.block_hash ?? "") ? (
        <p className="mg-section-note">Finalized lending settings are unavailable.</p>
      ) : (
        <>
          <div className="mg-section-visual">
            <FactStrip
              cells={[
                { label: "Open positions", value: formatNumber(lending.total_positions) },
                { label: "Shorts", value: enabled(lending.shorting_enabled) },
                { label: "Longs", value: enabled(lending.longing_enabled) },
                { label: "Buy longs", value: enabled(lending.buy_longing_enabled) },
              ]}
            />
          </div>
          <p className="mg-section-note">
            All subnets ·{" "}
            <RouterLink href={`/blocks/${block}`} className="mg-focus-ring underline">
              Block {formatNumber(block)}
            </RouterLink>{" "}
            · Short funding for new positions uses{" "}
            {lending.short_funding === "lift" ? "pool reserves" : "newly minted alpha"}. Existing
            shorts keep their original funding method.
          </p>
          {lending.terms ? (
            <LendingTerms
              terms={lending.terms}
              measuredShortYield={
                state.spec_version == null
                  ? block >= MEASURED_SHORT_YIELD_FROM
                  : state.spec_version >= 508
              }
              shortMultiplier={lending.short_yield_multiplier}
              shortMinHold={state.short_min_hold_blocks}
            />
          ) : (
            <p className="mg-section-note">Rates and limits were unavailable at this block.</p>
          )}
        </>
      )}
    </section>
  );
}
