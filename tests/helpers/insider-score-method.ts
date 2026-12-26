// A made-up scoring method for tests. The method a deployment runs is its own
// setting and is in no file here: these figures are round numbers chosen so a
// score can be worked out by hand, and say nothing about it.
import type { InsiderScoreMethod } from "../../src/insider-score.ts";

export const TEST_INSIDER_METHOD: InsiderScoreMethod = {
  name: "insider-test",
  min_coverage: 0.5,
  young_days: 30,
  young_control_weight: 0.25,
  bands: { moderate: 30, elevated: 40, high: 60 },
  factors: {
    C1: { weight: 40, low: 0, high: 1 },
    D4: { weight: 40, low: 0, high: 1 },
    D6: { weight: 10, low: 0, high: 1 },
    E1: { weight: 10, low: 0, high: 0.6 },
  },
};

/** The setting as a deployment supplies it. */
export const TEST_INSIDER_METHOD_ENV = {
  INSIDER_SCORE_METHOD_PARAMETERS: JSON.stringify(TEST_INSIDER_METHOD),
};
