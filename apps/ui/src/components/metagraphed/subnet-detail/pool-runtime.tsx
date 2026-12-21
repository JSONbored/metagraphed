import { FactStrip } from "@jsonbored/ui-kit";
import { formatNumber, formatSignificantPct } from "@/lib/metagraphed/format";
import type { EmissionPipeline, EmissionPipelineSubnet } from "@/lib/metagraphed/types";
import { gateLabel } from "../chain-hub/chain-hub-logic";
import { signedTao } from "./subnet-detail-logic";

function halfLife(blocks: string | null | undefined, defaulted: boolean | null | undefined) {
  if (!blocks) return "unavailable";
  const count = Number.isSafeInteger(Number(blocks)) ? formatNumber(Number(blocks)) : blocks;
  const source = defaulted == null ? "" : defaulted ? " (runtime default)" : " (explicit setting)";
  return `${count} ${blocks === "1" ? "block" : "blocks"}${source}`;
}

// All inspection values come from the same verified pipeline. The yield itself
// comes from the page's separate economics query, so date only its setting here.
export function PoolRuntime({
  pipeline,
  subnet,
  pending,
}: {
  pipeline: EmissionPipeline | null;
  subnet?: EmissionPipelineSubnet;
  pending: boolean;
}) {
  if (pending) return <p className="mg-section-note">Loading yield and flow settings…</p>;
  const state = pipeline?.chain_state;
  const block = state?.block;
  const spec = state?.spec_version;
  if (
    !pipeline ||
    !state ||
    !block ||
    !Number.isSafeInteger(block) ||
    block < 0 ||
    !/^0x[0-9a-f]{64}$/i.test(state.block_hash ?? "") ||
    !spec
  ) {
    return <p className="mg-section-note">Yield timing and flow readings unavailable.</p>;
  }
  if (spec < 508) return null;
  const flow = spec >= 509 ? subnet?.credited_flow : null;
  const gate = spec >= 509 ? subnet?.emission_gate : null;
  const conflict = flow && gate && flow.flow_rank !== gate.flow_rank;
  const rank = conflict ? null : (flow?.flow_rank ?? gate?.flow_rank);
  return (
    <>
      <p className="mg-section-note">
        Staker yield tracks annualized dividends after validator take. At block{" "}
        {formatNumber(block)}, the averaging half-life was{" "}
        {halfLife(state.staker_yield_half_life_blocks, state.staker_yield_half_life_defaulted)}.
      </p>
      {flow || gate ? (
        <div className="mg-section-visual">
          <FactStrip
            cells={[
              { label: "Credited flow", value: signedTao(flow?.credited_rao) },
              { label: "Flow rank", value: rank === 0 ? "Unranked" : formatNumber(rank) },
              {
                label: "Effective τ/α",
                value: gate ? formatNumber(Number(gate.effective_price_tao)) : "—",
              },
              {
                label: "Final weight",
                value: gate ? formatSignificantPct(Number(gate.final_weight)) : "—",
              },
            ]}
          />
          <details className="mt-2 min-w-0">
            <summary className="mg-focus-ring min-h-11 cursor-pointer py-3">
              Flow and gates at block {formatNumber(block)} · {gateLabel(pipeline)}
            </summary>
            <p className="mg-section-note">
              Credited flow is decaying net traded TAO less unmatured flow, including pending
              covers.{" "}
              {spec >= 600
                ? "The chain divides credited flow by the square root of the pool’s TAO reserve before ranking."
                : "The chain ranks credited flow directly."}{" "}
              Ranks can appear even when the flow gate is off.
              {conflict ? " The two readings disagree on rank." : null}
              {!flow ? " Credited flow unavailable." : null}
              {!gate ? " Gate readings unavailable." : null}
            </p>
            <dl className="grid gap-x-4 gap-y-2 py-2 text-13 md:grid-cols-2">
              {[
                ["Decaying net flow (rao)", flow?.net_rao],
                ["Unmatured with covers (rao)", flow?.unmatured_rao],
                ["Credited flow (rao)", flow?.credited_rao],
                ["Unmatured liquid flow (rao)", gate?.unmatured_rao],
                ["Unmatured initial funding (rao)", gate?.initial_funding_rao],
                ["Moving price (τ/α)", gate?.raw_price_tao],
                ["Effective price (τ/α)", gate?.effective_price_tao],
                ["Price gate multiplier", gate?.price_gate_multiplier],
                ["Flow gate multiplier", gate?.flow_gate_multiplier],
                ["Final emission weight (fraction)", gate?.final_weight],
              ].map(([label, value]) =>
                value != null ? (
                  <div key={label} className="min-w-0">
                    <dt className="text-ink-muted">{label}</dt>
                    <dd className="break-all tabular-nums">{value}</dd>
                  </div>
                ) : null,
              )}
            </dl>
          </details>
        </div>
      ) : spec >= 509 ? (
        <p className="mg-section-note">Credited flow and gate readings unavailable.</p>
      ) : null}
    </>
  );
}
