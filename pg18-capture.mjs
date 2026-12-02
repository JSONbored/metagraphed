// Scratch-only: records every passing assertion made from a *.pg18.ts file.
import assertMod from "node:assert";
import { syncBuiltinESMExports } from "node:module";
const strict = assertMod.strict;
const counts = new Map();
function encode(value) {
  return JSON.stringify(value, function (key, v) {
    const raw = this[key];
    if (typeof raw === "bigint") return { $bigint: raw.toString() };
    if (raw instanceof Date) return { $date: raw.toISOString() };
    if (raw instanceof Uint8Array) return { $bytes: Buffer.from(raw).toString("hex") };
    if (typeof raw === "number" && !Number.isFinite(raw)) return { $number: String(raw) };
    if (raw === undefined && key !== "") return { $undefined: true };
    if (raw instanceof Map) return { $map: [...raw.entries()] };
    if (raw instanceof Set) return { $set: [...raw] };
    return v;
  });
}
function site() {
  const stack = new Error().stack.split("\n");
  for (const line of stack) {
    const m = line.match(/tests\/([\w.-]+\.pg18\.ts):(\d+):\d+/);
    if (m) return `${m[1]}:${m[2]}`;
  }
  return null;
}
for (const target of [assertMod, strict]) {
  for (const name of ["equal", "strictEqual", "deepEqual", "deepStrictEqual"]) {
    const original = target[name];
    target[name] = function (actual, expected, ...rest) {
      const result = original.call(this, actual, expected, ...rest);
      const where = site();
      if (where) {
        const n = (counts.get(where) ?? 0) + 1;
        counts.set(where, n);
        let text;
        try { text = encode(expected); } catch (e) { text = JSON.stringify({ $error: String(e) }); }
        const label = typeof rest[0] === "string" ? rest[0] : "";
        process.stdout.write(`@@CAP\t${where}\t${n}\t${name}\t${JSON.stringify(label)}\t${text}\n`);
      }
      return result;
    };
  }
}
syncBuiltinESMExports();
