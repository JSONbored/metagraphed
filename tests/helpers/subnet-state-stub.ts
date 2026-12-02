// A subnet state store (src/subnet-state-store.ts) for the consumers' tests:
// every read declines, as before the producer's first pass, unless a test
// hands it an answer.
import type { SubnetStateStore } from "../../src/subnet-state-store.ts";

export function subnetStateStub(
  answers: Partial<SubnetStateStore> = {},
): SubnetStateStore {
  const decline = async () => null;
  return {
    hyperparams: decline,
    allHyperparams: decline,
    hyperparamsHistory: decline,
    hyperparamChanges: decline,
    identityHistory: decline,
    identityChanges: decline,
    owner: decline,
    owners: decline,
    ownerObservations: decline,
    burnHotkey: decline,
    burnHotkeys: decline,
    burnHistory: decline,
    latestBurns: decline,
    lifecycle: decline,
    deregistrationDays: decline,
    ...answers,
  };
}
