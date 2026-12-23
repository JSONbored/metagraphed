// What a Subtensor runtime declares about itself, and the difference between
// two of them.
//
// The input is the SCALE metadata `state_getMetadata` returns, stored for each
// spec version (migration 0149). It is reduced to a flat list of named
// declarations (pallets, calls, events, errors, storage items, constants), and
// two such lists are compared by name. The format's own details never reach
// the comparison: type ids, documentation, module paths and the format number
// are dropped or resolved first, so re-encoding the same runtime differently
// reports no change.
//
// Every length read from the input is bounded by the bytes that remain, so a
// malformed body throws instead of allocating.

import { createHash } from "node:crypto";
import {
  RUNTIME_CHANGE_KINDS,
  type RuntimeChange,
} from "../schemas-src/routes/runtime-versions.ts";

/** Bumped when the comparison itself changes, so stored results are redone. */
export const RUNTIME_COMPARISON_VERSION = 1;

/** Longest text kept for one side of a change. */
export const RUNTIME_CHANGE_TEXT_MAX = 400;

type RuntimeChangeKind = RuntimeChange["kind"];

interface Declaration {
  kind: RuntimeChangeKind;
  pallet: string;
  name: string;
  /** What a reader sees. */
  text: string;
  /** Equal only when nothing a client encodes or decodes differs. */
  shape: string;
}

export interface RuntimeDeclarations {
  format: number;
  /** From the metadata's own System.Version constant. */
  spec_version: number;
  items: Declaration[];
}

class Reader {
  readonly bytes: Uint8Array;
  offset = 0;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  take(length: number): Uint8Array {
    const end = this.offset + length;
    if (end > this.bytes.length) throw new RangeError("truncated metadata");
    const value = this.bytes.subarray(this.offset, end);
    this.offset = end;
    return value;
  }
  byte(): number {
    return this.take(1)[0];
  }
  u32(): number {
    const b = this.take(4);
    return new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
  }
  /** A compact integer that fits a u32: every length and type id does. */
  compact(): number {
    const first = this.byte();
    const mode = first & 3;
    if (mode === 0) return first >> 2;
    if (mode === 1) return (first >> 2) | (this.byte() << 6);
    if (mode === 2) {
      const [a, b, c] = this.take(3);
      return (first >> 2) + (a << 6) + (b << 14) + c * 2 ** 22;
    }
    if (first !== 3) throw new RangeError("oversized metadata integer");
    return this.u32();
  }
  /** Every element takes at least one byte, so a count past the bytes left is
   * refused before anything is allocated for it. */
  list<T>(read: () => T): T[] {
    const count = this.compact();
    if (count > this.bytes.length - this.offset)
      throw new RangeError("truncated metadata list");
    return Array.from({ length: count }, read);
  }
  option<T>(read: () => T): T | null {
    return this.byte() === 0 ? null : read();
  }
  blob(): Uint8Array {
    return this.take(this.compact());
  }
  text(): string {
    return new TextDecoder().decode(this.blob());
  }
}

interface Field {
  name: string | null;
  type: number;
}
interface Variant {
  name: string;
  fields: Field[];
  index: number;
}
type Definition =
  | { tag: "composite"; fields: Field[] }
  | { tag: "variant"; variants: Variant[] }
  | { tag: "sequence" | "compact"; type: number }
  | { tag: "array"; length: number; type: number }
  | { tag: "tuple"; types: number[] }
  | { tag: "primitive"; name: string }
  | { tag: "bits" };
interface PortableType {
  path: string[];
  params: number[];
  definition: Definition;
}
interface StorageItem {
  name: string;
  optional: boolean;
  hashers: string[];
  key: number | null;
  value: number;
  fallback: Uint8Array;
}
interface Pallet {
  name: string;
  index: number;
  storage: StorageItem[];
  calls: number | null;
  events: number | null;
  errors: number | null;
  constants: { name: string; type: number; value: Uint8Array }[];
}

/** A written-out type longer than this is named by its digest instead: nested
 * enums multiply, and one XCM type written out in full is 30 MB. */
const SHAPE_TEXT_MAX = 1_000;

const PRIMITIVES = [
  "bool",
  "char",
  "str",
  "u8",
  "u16",
  "u32",
  "u64",
  "u128",
  "u256",
  "i8",
  "i16",
  "i32",
  "i64",
  "i128",
  "i256",
] as const;
const HASHERS = [
  "Blake2_128",
  "Blake2_256",
  "Blake2_128Concat",
  "Twox128",
  "Twox256",
  "Twox64Concat",
  "Identity",
] as const;

function named(names: readonly string[], index: number, what: string): string {
  const name = names[index];
  if (name === undefined) throw new RangeError(`unknown metadata ${what}`);
  return name;
}

function readDefinition(r: Reader): Definition {
  const docs = () => r.list(() => r.text());
  const field = (): Field => {
    const name = r.option(() => r.text());
    const type = r.compact();
    r.option(() => r.text());
    docs();
    return { name, type };
  };
  const tag = r.byte();
  switch (tag) {
    case 0:
      return { tag: "composite", fields: r.list(field) };
    case 1:
      return {
        tag: "variant",
        variants: r.list(() => {
          const name = r.text();
          const fields = r.list(field);
          const index = r.byte();
          docs();
          return { name, fields, index };
        }),
      };
    case 2:
      return { tag: "sequence", type: r.compact() };
    case 3:
      return { tag: "array", length: r.u32(), type: r.compact() };
    case 4:
      return { tag: "tuple", types: r.list(() => r.compact()) };
    case 5:
      return {
        tag: "primitive",
        name: named(PRIMITIVES, r.byte(), "primitive"),
      };
    case 6:
      return { tag: "compact", type: r.compact() };
    case 7:
      r.compact();
      r.compact();
      return { tag: "bits" };
    default:
      throw new RangeError("unknown metadata type definition");
  }
}

function readPallet(r: Reader, format: number): Pallet {
  const docs = () => r.list(() => r.text());
  const name = r.text();
  const storage = r.option(() => {
    r.text();
    return r.list((): StorageItem => {
      const item = r.text();
      const optional = r.byte() === 0;
      const isMap = r.byte() === 1;
      const hashers = isMap
        ? r.list(() => named(HASHERS, r.byte(), "hasher"))
        : [];
      const key = isMap ? r.compact() : null;
      const value = r.compact();
      const fallback = r.blob();
      docs();
      return { name: item, optional, hashers, key, value, fallback };
    });
  });
  const calls = r.option(() => r.compact());
  const events = r.option(() => r.compact());
  const constants = r.list(() => {
    const item = r.text();
    const type = r.compact();
    const value = r.blob();
    docs();
    return { name: item, type, value };
  });
  const errors = r.option(() => r.compact());
  const index = r.byte();
  if (format === 15) docs();
  return {
    name,
    index,
    storage: storage ?? [],
    calls,
    events,
    errors,
    constants,
  };
}

function hex(bytes: Uint8Array): string {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The runtime's outer enums list every pallet, so they differ whenever any
 * pallet does. They are named, never expanded, and `Call` and `RuntimeCall`
 * are one enum under its older and newer name. */
const OUTER_ENUMS: Readonly<Record<string, string>> = {
  Call: "RuntimeCall",
  RuntimeCall: "RuntimeCall",
  Event: "RuntimeEvent",
  RuntimeEvent: "RuntimeEvent",
  Error: "RuntimeError",
  RuntimeError: "RuntimeError",
  OriginCaller: "OriginCaller",
};

class Types {
  private readonly shapes = new Map<number, string>();
  private readonly open = new Set<number>();
  /** Set while a shape met a type still being expanded. Such a shape depends
   * on where the walk started, so it is not kept for another walk. */
  private cyclic = false;
  private readonly table: ReadonlyMap<number, PortableType>;
  constructor(table: ReadonlyMap<number, PortableType>) {
    this.table = table;
  }

  get(id: number): PortableType {
    const type = this.table.get(id);
    if (!type) throw new RangeError("metadata names a type it does not define");
    return type;
  }

  private outer(type: PortableType): string | null {
    return type.path.length === 2 && type.path[0].endsWith("_runtime")
      ? (OUTER_ENUMS[type.path[1]] ?? null)
      : null;
  }

  /** The type as a reader writes it: `Vec<(AccountId32, u64)>`. */
  label(id: number, depth = 0): string {
    const type = this.get(id);
    if (depth > 12) return "…";
    const next = (child: number) => this.label(child, depth + 1);
    const outer = this.outer(type);
    if (outer) return outer;
    const last = type.path.at(-1);
    if (last !== undefined)
      return type.params.length > 0
        ? `${last}<${type.params.map(next).join(", ")}>`
        : last;
    const d = type.definition;
    switch (d.tag) {
      case "primitive":
        return d.name;
      case "compact":
        return `Compact<${next(d.type)}>`;
      case "sequence":
        return `Vec<${next(d.type)}>`;
      case "array":
        return `[${next(d.type)}; ${d.length}]`;
      case "tuple":
        return `(${d.types.map(next).join(", ")})`;
      case "composite":
        return `(${this.fields(d.fields, next)})`;
      case "variant":
        return "enum";
      default:
        return "BitVec";
    }
  }

  fields(
    fields: readonly Field[],
    render: (id: number) => string = (id) => this.label(id),
  ): string {
    return fields
      .map((f) => (f.name ? `${f.name}: ` : "") + render(f.type))
      .join(", ");
  }

  /** The type with every struct and enum it holds written out, or its label
   * and a digest of that text once it is long. */
  shape(id: number): string {
    const known = this.shapes.get(id);
    if (known !== undefined) return known;
    const type = this.get(id);
    if (this.open.has(id)) {
      this.cyclic = true;
      return `~${this.label(id)}`;
    }
    const outside = this.cyclic;
    this.cyclic = false;
    this.open.add(id);
    const full = this.outer(type) ?? this.expand(type.definition);
    const text =
      full.length > SHAPE_TEXT_MAX
        ? `${this.label(id)}#${createHash("sha256").update(full).digest("hex").slice(0, 12)}`
        : full;
    this.open.delete(id);
    if (!this.cyclic) this.shapes.set(id, text);
    this.cyclic ||= outside;
    return text;
  }

  private expand(d: Definition): string {
    const next = (child: number) => this.shape(child);
    switch (d.tag) {
      case "primitive":
        return d.name;
      case "compact":
        return `Compact<${next(d.type)}>`;
      case "sequence":
        return `[${next(d.type)}]`;
      case "array":
        return `[${next(d.type)}; ${d.length}]`;
      case "tuple":
        return `(${d.types.map(next).join(", ")})`;
      case "composite":
        // A newtype adds nothing to the encoding of what it holds.
        return d.fields.length === 1 && d.fields[0].name === null
          ? next(d.fields[0].type)
          : `{${this.fields(d.fields, next)}}`;
      case "variant":
        return `<${d.variants
          .map((v) => `${v.index} ${v.name}(${this.fields(v.fields, next)})`)
          .join(" | ")}>`;
      default:
        return "BitVec";
    }
  }

  variants(id: number | null): Variant[] {
    if (id === null) return [];
    const d = this.get(id).definition;
    return d.tag === "variant" ? d.variants : [];
  }

  /** A constant's or default's value: a number where the type is one, else the
   * encoded bytes. */
  value(id: number, bytes: Uint8Array): string {
    const d = this.get(id).definition;
    // A newtype (Perbill, NetUid, TaoBalance) is encoded as what it holds.
    if (d.tag === "composite" && d.fields.length === 1)
      return this.value(d.fields[0].type, bytes);
    if (d.tag !== "primitive") return hex(bytes);
    if (d.name === "bool") return String(bytes[0] === 1);
    const bits = /^[ui](\d+)$/.exec(d.name)?.[1];
    if (bits === undefined || bytes.length !== Number(bits) / 8)
      return hex(bytes);
    let value = 0n;
    for (let i = bytes.length - 1; i >= 0; i -= 1)
      value = (value << 8n) | BigInt(bytes[i]);
    return (
      d.name[0] === "i" ? BigInt.asIntN(Number(bits), value) : value
    ).toString();
  }
}

function palletItems(pallet: Pallet, types: Types): Declaration[] {
  const items: Declaration[] = [];
  const add = (
    kind: RuntimeChangeKind,
    name: string,
    text: string,
    shape = text,
  ) => items.push({ kind, pallet: pallet.name, name, text, shape });
  add("pallet", pallet.name, `index ${pallet.index}`);
  const fields = (v: Variant, render?: (id: number) => string) =>
    `(${types.fields(v.fields, render)})`;
  const shape = (id: number) => types.shape(id);
  // A call's index is part of what a client signs. An event's or an error's
  // moves whenever one is declared above it, and a client reads it from the
  // metadata, so a moved one is not reported as a change.
  for (const v of types.variants(pallet.calls))
    add(
      "call",
      v.name,
      `index ${v.index} ${fields(v)}`,
      `${v.index} ${fields(v, shape)}`,
    );
  for (const v of types.variants(pallet.events))
    add("event", v.name, fields(v), fields(v, shape));
  for (const v of types.variants(pallet.errors))
    add("error", v.name, fields(v), fields(v, shape));
  for (const s of pallet.storage) {
    const render = (type: (id: number) => string) => {
      const value = s.optional ? `Option<${type(s.value)}>` : type(s.value);
      return s.key === null
        ? value
        : `${s.hashers.join(" + ")} ${type(s.key)} -> ${value}`;
    };
    const fallback =
      s.optional || s.fallback.every((b) => b === 0)
        ? ""
        : ` default ${types.value(s.value, s.fallback)}`;
    add(
      "storage",
      s.name,
      render((id) => types.label(id)) + fallback,
      render(shape) + fallback,
    );
  }
  for (const c of pallet.constants) {
    // System.Version names the spec itself, so it changes every time.
    if (pallet.name === "System" && c.name === "Version") continue;
    const value = types.value(c.type, c.value);
    add(
      "constant",
      c.name,
      `${types.label(c.type)} = ${value}`,
      `${types.shape(c.type)} = ${value}`,
    );
  }
  return items;
}

/** System.Version: two names, the authoring version, then the spec version. */
function specVersion(pallets: readonly Pallet[]): number {
  const version = pallets
    .find((p) => p.name === "System")
    ?.constants.find((c) => c.name === "Version");
  if (!version) throw new RangeError("metadata has no System.Version");
  const r = new Reader(version.value);
  r.text();
  r.text();
  r.u32();
  return r.u32();
}

/** Decode one runtime's metadata. Throws a RangeError on anything that is not
 * complete V14 or V15 metadata. */
export function readRuntimeMetadata(bytes: Uint8Array): RuntimeDeclarations {
  const r = new Reader(bytes);
  if (hex(r.take(4)) !== "0x6d657461")
    throw new RangeError("not runtime metadata");
  const format = r.byte();
  if (format !== 14 && format !== 15)
    throw new RangeError(`unsupported metadata format ${format}`);
  const table = new Map<number, PortableType>();
  r.list(() => {
    const id = r.compact();
    const path = r.list(() => r.text());
    const params = r
      .list(() => {
        r.text();
        return r.option(() => r.compact());
      })
      .filter((type) => type !== null);
    const definition = readDefinition(r);
    r.list(() => r.text());
    table.set(id, { path, params, definition });
  });
  const pallets = r.list(() => readPallet(r, format));
  const types = new Types(table);
  return {
    format,
    spec_version: specVersion(pallets),
    items: pallets.flatMap((pallet) => palletItems(pallet, types)),
  };
}

/** Both sides cut to the part that differs, with a little of what surrounds
 * it, when either is too long to show whole. */
export function changeExcerpt(
  before: string,
  after: string,
  max = RUNTIME_CHANGE_TEXT_MAX,
): [string, string] {
  if (before.length <= max && after.length <= max) return [before, after];
  let start = 0;
  while (start < before.length && before[start] === after[start]) start += 1;
  const from = Math.max(0, start - 40);
  const cut = (text: string) =>
    (from > 0 ? "…" : "") +
    text.slice(from, from + max) +
    (from + max < text.length ? "…" : "");
  return [cut(before), cut(after)];
}

function clip(text: string): string {
  return changeExcerpt(text, "")[0];
}

/** Every declaration added, removed or changed from one runtime to the next,
 * ordered by kind, pallet and name. */
export function compareRuntimes(
  previous: RuntimeDeclarations,
  next: RuntimeDeclarations,
): RuntimeChange[] {
  const key = (d: Declaration) => `${d.kind} ${d.pallet} ${d.name}`;
  const before = new Map(previous.items.map((d) => [key(d), d]));
  const changes: RuntimeChange[] = [];
  for (const d of next.items) {
    const old = before.get(key(d));
    before.delete(key(d));
    const { kind, pallet, name } = d;
    if (!old) {
      changes.push({
        kind,
        change: "added",
        pallet,
        name,
        before: null,
        after: clip(d.text),
      });
    } else if (old.shape !== d.shape) {
      // The same short form with a different shape: a struct it names changed.
      const [was, is] =
        old.text === d.text
          ? changeExcerpt(old.shape, d.shape)
          : changeExcerpt(old.text, d.text);
      changes.push({
        kind,
        change: "changed",
        pallet,
        name,
        before: was,
        after: is,
      });
    }
  }
  for (const { kind, pallet, name, text } of before.values())
    changes.push({
      kind,
      change: "removed",
      pallet,
      name,
      before: clip(text),
      after: null,
    });
  const order = (c: RuntimeChange) => RUNTIME_CHANGE_KINDS.indexOf(c.kind);
  return changes.sort(
    (a, b) =>
      order(a) - order(b) ||
      a.pallet.localeCompare(b.pallet, "en") ||
      a.name.localeCompare(b.name, "en"),
  );
}
