// Builds SCALE runtime metadata from a plain description, in either format the
// reader accepts, so a test can say "the same runtime, encoded as V15" or
// "this runtime with one more call" and nothing else.

export type TypeSpec = {
  path?: string[];
  /** A null parameter is one the runtime declares without a type. */
  params?: (number | null)[];
  def:
    | { composite: [name: string | null, type: number][] }
    | {
        variant: [
          name: string,
          index: number,
          fields: [name: string | null, type: number][],
        ][];
      }
    | { sequence: number }
    | { array: [length: number, type: number] }
    | { tuple: number[] }
    | { primitive: number }
    | { compact: number }
    | { bits: [store: number, order: number] }
    | { raw: number[] };
};

export type StorageSpec = {
  name: string;
  optional?: boolean;
  hashers?: number[];
  key?: number;
  value: number;
  fallback?: number[];
};

export type PalletSpec = {
  name: string;
  index: number;
  storage?: StorageSpec[];
  calls?: number;
  events?: number;
  errors?: number;
  constants?: { name: string; type: number; value: number[] }[];
};

export type RuntimeSpec = {
  spec: number;
  types: TypeSpec[];
  pallets: PalletSpec[];
  format?: number;
  docs?: string[];
};

export function compact(n: number): number[] {
  if (n < 64) return [n << 2];
  if (n < 16_384) return [((n & 63) << 2) | 1, n >> 6];
  if (n < 2 ** 30) {
    const v = n * 4 + 2;
    return [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
  }
  return [3, ...u32(n)];
}
export const u32 = (n: number) => [
  n & 255,
  (n >>> 8) & 255,
  (n >>> 16) & 255,
  (n >>> 24) & 255,
];
const text = (s: string) => {
  const bytes = [...new TextEncoder().encode(s)];
  return [...compact(bytes.length), ...bytes];
};
const list = <T>(items: readonly T[], one: (item: T) => number[]) => [
  ...compact(items.length),
  ...items.flatMap(one),
];
const option = <T>(item: T | null | undefined, one: (item: T) => number[]) =>
  item === null || item === undefined ? [0] : [1, ...one(item)];

/** System.Version, as the runtime encodes it. */
export const versionConstant = (spec: number) => [
  ...text("node-subtensor"),
  ...text("node-subtensor"),
  ...u32(1),
  ...u32(spec),
  ...u32(1),
];

export function encodeRuntime(runtime: RuntimeSpec): Uint8Array {
  const { spec, types, format = 14, docs = [] } = runtime;
  const doc = list(docs, text);
  const field = ([name, type]: [string | null, number]) => [
    ...option(name, text),
    ...compact(type),
    ...option("T::Source", text),
    ...doc,
  ];
  const definition = (def: TypeSpec["def"]): number[] => {
    if ("composite" in def) return [0, ...list(def.composite, field)];
    if ("variant" in def)
      return [
        1,
        ...list(def.variant, ([name, index, fields]) => [
          ...text(name),
          ...list(fields, field),
          index,
          ...doc,
        ]),
      ];
    if ("sequence" in def) return [2, ...compact(def.sequence)];
    if ("array" in def)
      return [3, ...u32(def.array[0]), ...compact(def.array[1])];
    if ("tuple" in def) return [4, ...list(def.tuple, compact)];
    if ("primitive" in def) return [5, def.primitive];
    if ("compact" in def) return [6, ...compact(def.compact)];
    if ("bits" in def)
      return [7, ...compact(def.bits[0]), ...compact(def.bits[1])];
    return def.raw;
  };
  const system: PalletSpec = {
    name: "System",
    index: 0,
    constants: [{ name: "Version", type: 0, value: versionConstant(spec) }],
  };
  const pallets = [system, ...runtime.pallets];
  return new Uint8Array([
    0x6d,
    0x65,
    0x74,
    0x61,
    format,
    ...list([...types.entries()], ([id, type]) => [
      ...compact(id),
      ...list(type.path ?? [], text),
      ...list(type.params ?? [], (param) => [
        ...text("T"),
        ...option(param, compact),
      ]),
      ...definition(type.def),
      ...doc,
    ]),
    ...list(pallets, (pallet) => [
      ...text(pallet.name),
      ...option(pallet.storage, (storage) => [
        ...text(pallet.name),
        ...list(storage, (item) => [
          ...text(item.name),
          item.optional ? 0 : 1,
          ...(item.key === undefined
            ? [0]
            : [
                1,
                ...list(item.hashers ?? [2], (h) => [h]),
                ...compact(item.key),
              ]),
          ...compact(item.value),
          ...list(item.fallback ?? [0], (b) => [b]),
          ...doc,
        ]),
      ]),
      ...option(pallet.calls, compact),
      ...option(pallet.events, compact),
      ...list(pallet.constants ?? [], (constant) => [
        ...text(constant.name),
        ...compact(constant.type),
        ...list(constant.value, (b) => [b]),
        ...doc,
      ]),
      ...option(pallet.errors, compact),
      pallet.index,
      ...(format === 15 ? doc : []),
    ]),
    // The extrinsic format and everything after it is never read.
    ...compact(0),
  ]);
}
