import type { SubnetTimelineRead } from "../../src/subnet-state-store.ts";
import { subnetStateStub } from "./subnet-state-stub.ts";

export function changeEnv() {
  const block = 200;
  const ms = Date.UTC(2026, 11, 14);
  const read: SubnetTimelineRead = {
    observed_block: block,
    observed_ms: ms,
    walk: {
      complete_from: 0,
      exact_from: 0,
      subnets_floor: 80,
      identities_floor: 80,
    },
    subnets: [
      {
        registered_at_block: 10,
        valid_from: 10,
        valid_to: 100,
        owner_coldkey: "A",
        owner_hotkey: "H",
        token_symbol: "a",
      },
      {
        registered_at_block: 100,
        valid_from: 100,
        valid_to: null,
        owner_coldkey: "B",
        owner_hotkey: "H",
        token_symbol: "b",
      },
    ],
    identities: [
      { valid_from: 120, valid_to: null, fields: { subnet_name: "New" } },
    ],
    times: { 100: ms - 12000, 120: ms },
  };
  return {
    SUBNET_STATE_STORE: subnetStateStub({
      timelines: async () => ({
        observed_block: block,
        observed_ms: ms,
        reads: new Map([
          [7, read],
          [0, { ...read, walk: null }],
          [81, { ...read, walk: null }],
        ]),
      }),
    }),
  };
}
