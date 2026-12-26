// Miner readiness: 0 to 100, how easily a new miner can join a subnet and earn
// on it. A display and ranking signal for miner discovery, never a guarantee,
// and it feeds no completeness figure.
//
// WHERE THE METHOD IS. This file holds how a method is applied, never a
// method: what each condition is worth, and the registration costs that earn
// points, come from the deployment (MINER_READINESS_METHOD_PARAMETERS).
// Without the setting the figure is null, which is what every public build
// writes; the live refresh is what serves it.
import { z } from "zod";

const Points = z.int().min(0).max(100);

/** A readiness method as the deployment supplies it: the points for
 * registration being open, for a free UID slot, for the first cost step the
 * registration cost fits under, for a cost that is not known, and for a subnet
 * that is active. */
const MinerReadinessMethodSchema = z.strictObject({
  registration_open: Points,
  open_slots: Points,
  cost_steps: z
    .array(z.strictObject({ up_to_tao: z.number().min(0), points: Points }))
    .refine((steps) =>
      steps.every(
        (step, index) =>
          index === 0 || step.up_to_tao > steps[index - 1]!.up_to_tao,
      ),
    ),
  unknown_cost: Points,
  active: Points,
});
export type MinerReadinessMethod = z.infer<typeof MinerReadinessMethodSchema>;

/** The deployment's method, or null when it supplies none that reads. The
 * report names the setting, never its content. */
export function minerReadinessMethod(env: {
  MINER_READINESS_METHOD_PARAMETERS?: string;
}): MinerReadinessMethod | null {
  const text = env.MINER_READINESS_METHOD_PARAMETERS;
  if (!text) return null;
  try {
    return MinerReadinessMethodSchema.parse(JSON.parse(text));
  } catch {
    console.error(
      "MINER_READINESS_METHOD_PARAMETERS is malformed; miner readiness is null.",
    );
    return null;
  }
}

const isPositive = (value: unknown): boolean =>
  typeof value === "number" && value > 0;

/** A subnet's readiness under `method`: null without one, or without the
 * subnet's economics. */
export function computeMinerReadiness(
  economics: Record<string, unknown> | null | undefined,
  openSlots: unknown,
  emissionShare: unknown,
  method: MinerReadinessMethod | null,
): number | null {
  if (!method || !economics || typeof economics !== "object") return null;
  // A NaN or an infinity is a cost that is not known, never a free one.
  const cost = Number.isFinite(economics.registration_cost_tao)
    ? (economics.registration_cost_tao as number)
    : null;
  const active =
    isPositive(emissionShare) || isPositive(economics.total_stake_alpha);
  const points =
    (economics.registration_allowed ? method.registration_open : 0) +
    (isPositive(openSlots) ? method.open_slots : 0) +
    (cost === null
      ? method.unknown_cost
      : (method.cost_steps.find((step) => cost <= step.up_to_tao)?.points ??
        0)) +
    (active ? method.active : 0);
  return Math.min(100, points);
}
