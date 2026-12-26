// A made-up readiness method for tests. The method a deployment runs is its
// own setting and is in no file here: each figure is chosen so a sum shows
// which conditions were counted, and says nothing about it.
import type { MinerReadinessMethod } from "../../src/miner-readiness.ts";

export const TEST_READINESS_METHOD: MinerReadinessMethod = {
  registration_open: 1,
  open_slots: 2,
  cost_steps: [
    { up_to_tao: 3, points: 16 },
    { up_to_tao: 30, points: 8 },
  ],
  unknown_cost: 4,
  active: 32,
};

/** The setting as a deployment supplies it. */
export const TEST_READINESS_METHOD_ENV = {
  MINER_READINESS_METHOD_PARAMETERS: JSON.stringify(TEST_READINESS_METHOD),
};
