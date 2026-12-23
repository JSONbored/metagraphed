// The runtime metadata reader and the comparison of two runtimes
// (src/runtime-metadata.ts), over metadata built by a fixture encoder.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  changeExcerpt,
  compareRuntimes,
  readRuntimeMetadata,
} from "../src/runtime-metadata.ts";
import {
  compact,
  encodeRuntime,
  u32,
  type RuntimeSpec,
  type TypeSpec,
} from "./helpers/runtime-metadata-fixture.ts";

// Ids: 0 u8, 1 u16, 2 u64, 3 AccountId32, 4 call enum, 5 event enum,
// 6 error enum, 7 Compact<u64>, 8 NetUid, 9 AxonInfo, 10 Vec<AccountId32>,
// 11 (u16, AccountId32), 12 [u8; 32], 13 bool, 14 i16, 15 BitVec,
// 16 RuntimeCall, 17 BoundedVec<u8, S>, 18 a str, 19 an unnamed struct,
// 20 an unnamed enum, 21 a type holding itself.
const TYPES: TypeSpec[] = [
  { def: { primitive: 3 } },
  { def: { primitive: 4 } },
  { def: { primitive: 6 } },
  {
    path: ["sp_core", "crypto", "AccountId32"],
    def: { composite: [[null, 12]] },
  },
  {
    path: ["pallet_subtensor", "pallet", "Call"],
    def: {
      variant: [
        [
          "add_stake",
          2,
          [
            ["hotkey", 3],
            ["amount", 7],
          ],
        ],
        ["batch", 3, [["calls", 16]]],
        ["serve", 4, [["axon", 9]]],
      ],
    },
  },
  {
    path: ["pallet_subtensor", "pallet", "Event"],
    def: {
      variant: [
        [
          "StakeAdded",
          0,
          [
            [null, 3],
            [null, 2],
          ],
        ],
        ["Bits", 1, [[null, 15]]],
      ],
    },
  },
  {
    path: ["pallet_subtensor", "pallet", "Error"],
    def: { variant: [["NotEnoughStake", 0, []]] },
  },
  { def: { compact: 2 } },
  { path: ["subtensor", "NetUid"], def: { composite: [[null, 1]] } },
  {
    path: ["pallet_subtensor", "AxonInfo"],
    def: {
      composite: [
        ["block", 2],
        ["ip", 0],
      ],
    },
  },
  { def: { sequence: 3 } },
  { def: { tuple: [1, 3] } },
  { def: { array: [32, 0] } },
  { def: { primitive: 0 } },
  { def: { primitive: 10 } },
  { path: ["bitvec", "BitVec"], def: { bits: [0, 1] } },
  {
    path: ["node_subtensor_runtime", "RuntimeCall"],
    def: { variant: [["SubtensorModule", 7, [[null, 4]]]] },
  },
  {
    path: ["bounded_collections", "BoundedVec"],
    params: [0, null],
    def: { composite: [[null, 18]] },
  },
  { def: { primitive: 2 } },
  { def: { composite: [["a", 0]] } },
  { def: { variant: [["A", 0, []]] } },
  {
    path: ["loop", "Node"],
    def: {
      composite: [
        ["value", 0],
        ["next", 22],
      ],
    },
  },
  { def: { sequence: 21 } },
  { def: { bits: [0, 1] } },
];

const BASE: RuntimeSpec = {
  spec: 101,
  types: TYPES,
  pallets: [
    {
      name: "SubtensorModule",
      index: 7,
      calls: 4,
      events: 5,
      errors: 6,
      storage: [
        { name: "Tempo", key: 8, hashers: [6], value: 1, fallback: [104, 1] },
        { name: "Owner", key: 11, hashers: [2, 6], value: 3, optional: true },
        { name: "Axons", key: 3, value: 9 },
        { name: "Hotkeys", value: 10 },
        { name: "Mixed", value: 9, fallback: [1, 2] },
        { name: "Nodes", value: 21 },
        { name: "Labels", value: 17 },
        { name: "Anon", value: 19 },
        { name: "Choice", value: 20 },
        { name: "Mask", value: 23 },
        { name: "Pair", value: 12 },
      ],
      constants: [
        { name: "InitialTempo", type: 1, value: [104, 1] },
        { name: "Limit", type: 14, value: [255, 255] },
        { name: "Enabled", type: 13, value: [1] },
        { name: "Label", type: 18, value: [8, 97, 98] },
        { name: "Short", type: 2, value: [1] },
        { name: "Net", type: 8, value: [3, 0] },
      ],
    },
  ],
};
const read = (runtime: RuntimeSpec) =>
  readRuntimeMetadata(encodeRuntime(runtime));
const textOf = (runtime: RuntimeSpec, name: string) =>
  read(runtime).items.find((item) => item.name === name)?.text;
/** BASE with one type replaced. */
const withType = (id: number, type: TypeSpec): RuntimeSpec => ({
  ...BASE,
  types: TYPES.map((old, i) => (i === id ? type : old)),
});
/** BASE with its one pallet changed. */
const withPallet = (
  change: Partial<RuntimeSpec["pallets"][number]>,
): RuntimeSpec => ({ ...BASE, pallets: [{ ...BASE.pallets[0], ...change }] });
const diff = (next: RuntimeSpec, previous = BASE) =>
  compareRuntimes(read(previous), read(next));

describe("readRuntimeMetadata", () => {
  test("names the spec version its own System.Version declares", () => {
    assert.equal(read({ ...BASE, spec: 602 }).spec_version, 602);
  });

  test("writes every declaration as a reader would", () => {
    const expected = {
      SubtensorModule: "index 7",
      add_stake: "index 2 (hotkey: AccountId32, amount: Compact<u64>)",
      batch: "index 3 (calls: RuntimeCall)",
      serve: "index 4 (axon: AxonInfo)",
      StakeAdded: "(AccountId32, u64)",
      Bits: "(BitVec)",
      NotEnoughStake: "()",
      Tempo: "Identity NetUid -> u16 default 360",
      Owner:
        "Blake2_128Concat + Identity (u16, AccountId32) -> Option<AccountId32>",
      Axons: "Blake2_128Concat AccountId32 -> AxonInfo",
      Hotkeys: "Vec<AccountId32>",
      Mixed: "AxonInfo default 0x0102",
      Labels: "BoundedVec<u8>",
      Anon: "(a: u8)",
      Choice: "enum",
      Mask: "BitVec",
      Pair: "[u8; 32]",
      InitialTempo: "u16 = 360",
      Limit: "i16 = -1",
      Enabled: "bool = true",
      Label: "str = 0x086162",
      // Fewer bytes than a u64 holds: shown as they are, never as a number.
      Short: "u64 = 0x01",
      Net: "NetUid = 3",
    };
    for (const [name, text] of Object.entries(expected))
      assert.equal(textOf(BASE, name), text, name);
  });

  test("a call type that is not an enum declares no calls", () => {
    const items = read(withPallet({ calls: 0 })).items;
    assert.equal(
      items.some((item) => item.kind === "call"),
      false,
    );
  });

  test("a deeply nested type is cut short instead of recursing on", () => {
    const nested: TypeSpec[] = Array.from({ length: 20 }, (_, i) => ({
      def: { sequence: i + 1 },
    }));
    nested.push({ def: { primitive: 3 } });
    const text = textOf(
      {
        spec: 1,
        types: nested,
        pallets: [
          { name: "Deep", index: 1, storage: [{ name: "Item", value: 0 }] },
        ],
      },
      "Item",
    );
    assert.match(text ?? "", /^(Vec<){13}…>+$/);
  });

  test("refuses anything that is not complete V14 or V15 metadata", () => {
    const good = encodeRuntime(BASE);
    const cases: [string, Uint8Array, RegExp][] = [
      ["empty", new Uint8Array(), /truncated/],
      ["another magic", new Uint8Array([1, 2, 3, 4, 14]), /not runtime/],
      ["V13", encodeRuntime({ ...BASE, format: 13 }), /format 13/],
      ["cut off", good.subarray(0, good.length >> 1), /truncated/],
      [
        "a count past the end",
        new Uint8Array([0x6d, 0x65, 0x74, 0x61, 14, ...compact(5_000)]),
        /truncated metadata list/,
      ],
      [
        "an integer past u32",
        new Uint8Array([0x6d, 0x65, 0x74, 0x61, 14, 7, 0, 0, 0, 0, 0]),
        /oversized/,
      ],
      [
        "a count of 2^30",
        new Uint8Array([0x6d, 0x65, 0x74, 0x61, 14, ...compact(2 ** 30)]),
        /truncated metadata list/,
      ],
      [
        "a count of 70,000",
        new Uint8Array([0x6d, 0x65, 0x74, 0x61, 14, ...compact(70_000)]),
        /truncated metadata list/,
      ],
      [
        "an unknown definition",
        encodeRuntime(withType(0, { def: { raw: [9] } })),
        /unknown metadata type definition/,
      ],
      [
        "an unknown primitive",
        encodeRuntime(withType(0, { def: { primitive: 99 } })),
        /unknown metadata primitive/,
      ],
      [
        "an unknown hasher",
        encodeRuntime(
          withPallet({
            storage: [{ name: "X", key: 0, hashers: [42], value: 0 }],
          }),
        ),
        /unknown metadata hasher/,
      ],
      [
        "a type nobody defines",
        encodeRuntime(withPallet({ calls: 999 })),
        /does not define/,
      ],
    ];
    for (const [name, bytes, message] of cases)
      assert.throws(
        () => readRuntimeMetadata(bytes),
        (error: Error) =>
          error instanceof RangeError && message.test(error.message),
        name,
      );
  });

  test("metadata without System.Version is refused", () => {
    const bytes = new Uint8Array([
      0x6d,
      0x65,
      0x74,
      0x61,
      14,
      ...compact(0),
      ...compact(0),
      ...u32(0),
    ]);
    assert.throws(() => readRuntimeMetadata(bytes), /no System\.Version/);
  });
});

describe("compareRuntimes", () => {
  test("only the spec version moved: nothing changed", () => {
    assert.deepEqual(diff({ ...BASE, spec: 102 }), []);
  });

  test("the same runtime as V15, with other docs and type ids, is no change", () => {
    // Every id moves by one, and the documentation is new.
    const shift = (id: number) => id + 1;
    const moved = TYPES.map((type): TypeSpec => {
      const { def } = type;
      const fields = (list: [string | null, number][]) =>
        list.map(([n, t]): [string | null, number] => [n, shift(t)]);
      const next: TypeSpec["def"] =
        "composite" in def
          ? { composite: fields(def.composite) }
          : "variant" in def
            ? { variant: def.variant.map(([n, i, f]) => [n, i, fields(f)]) }
            : "sequence" in def
              ? { sequence: shift(def.sequence) }
              : "array" in def
                ? { array: [def.array[0], shift(def.array[1])] }
                : "tuple" in def
                  ? { tuple: def.tuple.map(shift) }
                  : "compact" in def
                    ? { compact: shift(def.compact) }
                    : def;
      return {
        ...type,
        params: type.params?.map((p) => (p === null ? null : shift(p))),
        def: next,
      };
    });
    const pallet = BASE.pallets[0];
    const other: RuntimeSpec = {
      spec: 102,
      format: 15,
      docs: ["Rewritten."],
      types: [{ def: { primitive: 14 } }, ...moved],
      pallets: [
        {
          ...pallet,
          calls: shift(pallet.calls!),
          events: shift(pallet.events!),
          errors: shift(pallet.errors!),
          storage: pallet.storage!.map((s) => ({
            ...s,
            key: s.key === undefined ? undefined : shift(s.key),
            value: shift(s.value),
          })),
          constants: pallet.constants!.map((c) => ({
            ...c,
            type: shift(c.type),
          })),
        },
      ],
    };
    assert.deepEqual(diff(other), []);
  });

  test("a renamed or moved type that encodes the same is no change", () => {
    // AccountId32 moved, and the outer call enum took its newer name back.
    assert.deepEqual(
      diff(
        withType(16, {
          path: ["node_subtensor_runtime", "Call"],
          def: { variant: [["Balances", 1, []]] },
        }),
      ),
      [],
    );
    assert.deepEqual(
      diff(
        withType(3, {
          path: ["sp_runtime", "Account"],
          def: { composite: [[null, 12]] },
        }),
      ),
      [],
    );
  });

  test("an outer enum this reader does not know is expanded like any other", () => {
    const origin = (index: number) =>
      withType(16, {
        path: ["node_subtensor_runtime", "Elsewhere"],
        def: { variant: [["A", index, []]] },
      });
    assert.deepEqual(
      diff(origin(1), origin(0)).map((c) => c.name),
      ["batch"],
    );
  });

  test("added, removed and changed, ordered by kind, pallet and name", () => {
    const next: RuntimeSpec = {
      ...BASE,
      types: TYPES.map((type, id) =>
        id === 4
          ? {
              ...type,
              def: {
                variant: [
                  ["add_stake", 2, [["hotkey", 3]]],
                  ["batch", 9, [["calls", 16]]],
                  ["unstake_all", 5, []],
                ],
              },
            }
          : type,
      ),
      pallets: [
        {
          ...BASE.pallets[0],
          constants: BASE.pallets[0].constants!.map((c) =>
            c.name === "InitialTempo" ? { ...c, value: [99, 0] } : c,
          ),
        },
        { name: "Drand", index: 26 },
      ],
    };
    assert.deepEqual(diff(next), [
      {
        kind: "pallet",
        change: "added",
        pallet: "Drand",
        name: "Drand",
        before: null,
        after: "index 26",
      },
      {
        kind: "call",
        change: "changed",
        pallet: "SubtensorModule",
        name: "add_stake",
        before: "index 2 (hotkey: AccountId32, amount: Compact<u64>)",
        after: "index 2 (hotkey: AccountId32)",
      },
      {
        // A call's index is signed over, so moving it is a change.
        kind: "call",
        change: "changed",
        pallet: "SubtensorModule",
        name: "batch",
        before: "index 3 (calls: RuntimeCall)",
        after: "index 9 (calls: RuntimeCall)",
      },
      {
        kind: "call",
        change: "removed",
        pallet: "SubtensorModule",
        name: "serve",
        before: "index 4 (axon: AxonInfo)",
        after: null,
      },
      {
        kind: "call",
        change: "added",
        pallet: "SubtensorModule",
        name: "unstake_all",
        before: null,
        after: "index 5 ()",
      },
      {
        kind: "constant",
        change: "changed",
        pallet: "SubtensorModule",
        name: "InitialTempo",
        before: "u16 = 360",
        after: "u16 = 99",
      },
    ]);
  });

  test("an event whose index moved is not a change; a new field is", () => {
    const events = (index: number, fields: [string | null, number][]) =>
      withType(5, {
        path: ["pallet_subtensor", "pallet", "Event"],
        def: {
          variant: [
            ["StakeAdded", index, fields],
            ["Bits", 1, [[null, 15]]],
          ],
        },
      });
    const same: [string | null, number][] = [
      [null, 3],
      [null, 2],
    ];
    assert.deepEqual(diff(events(40, same)), []);
    assert.equal(diff(events(0, [...same, [null, 1]]))[0].change, "changed");
  });

  test("a struct's new field changes everything that holds it, and says how", () => {
    const changes = diff(
      withType(9, {
        path: ["pallet_subtensor", "AxonInfo"],
        def: {
          composite: [
            ["block", 2],
            ["ip", 0],
            ["port", 1],
          ],
        },
      }),
    );
    assert.deepEqual(
      changes.map((c) => `${c.kind} ${c.name}`),
      ["call serve", "storage Axons", "storage Mixed"],
    );
    assert.equal(changes[0].before, "4 (axon: {block: u64, ip: u8})");
    assert.equal(changes[0].after, "4 (axon: {block: u64, ip: u8, port: u16})");
  });

  test("a type past the length limit is compared by digest", () => {
    const wide = (last: string): TypeSpec => ({
      path: ["pallet_subtensor", "AxonInfo"],
      def: {
        variant: Array.from({ length: 100 }, (_, i) => [
          i === 99 ? last : `Variant${i}`,
          i,
          [],
        ]),
      },
    });
    const [change] = diff(withType(9, wide("Z")), withType(9, wide("Y")));
    assert.match(change.before ?? "", /AxonInfo#[0-9a-f]{12}/);
    assert.notEqual(change.before, change.after);
    assert.deepEqual(diff(withType(9, wide("Z")), withType(9, wide("Z"))), []);
  });

  test("a type that holds itself is compared without recursing", () => {
    const changes = diff(
      withType(21, {
        path: ["loop", "Node"],
        def: {
          composite: [
            ["value", 1],
            ["next", 22],
          ],
        },
      }),
    );
    assert.deepEqual(
      changes.map((c) => [c.name, c.before, c.after]),
      [["Nodes", "{value: u8, next: [~Node]}", "{value: u16, next: [~Node]}"]],
    );
  });
});

describe("changeExcerpt", () => {
  test("short text is whole; long text is cut to the part that differs", () => {
    assert.deepEqual(changeExcerpt("a", "b"), ["a", "b"]);
    const same = "x".repeat(100);
    const [before, after] = changeExcerpt(
      `${same}old${"y".repeat(100)}`,
      `${same}new`,
      60,
    );
    assert.equal(before, `…${"x".repeat(40)}old${"y".repeat(17)}…`);
    assert.equal(after, `…${"x".repeat(40)}new`);
  });

  test("a difference near the start keeps the start", () => {
    const [before] = changeExcerpt(`ab${"y".repeat(100)}`, "ac", 20);
    assert.equal(before, `ab${"y".repeat(18)}…`);
  });
});
