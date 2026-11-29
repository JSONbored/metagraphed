// The native image validates its configuration against
// src/native-runtime-settings.ts BEFORE any package is installed: its build
// runs the packager's configuration test straight from the public source tree.
// So that module's runtime import graph must resolve without node_modules.
//
// It did not, once: the client-credentials start-up check was imported from
// the grant module, whose logging and digest helpers reach `pg`, and the image
// build failed with ERR_MODULE_NOT_FOUND before it validated anything. The
// check now lives in a leaf (src/oauth-client-declaration.ts); this walk keeps
// it there.
//
// Reach, stated as a floor: static `import`/`export ... from` statements and
// bare `import "x"` side effects, type-only imports excluded (they are erased).
// A dynamic import() is not followed -- none is allowed on this path anyway,
// and the assertion below refuses one in the walked files.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const ENTRY = join(ROOT, "src/native-runtime-settings.ts");

function runtimeSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const statement =
    /^\s*(import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/gm;
  for (const match of source.matchAll(statement)) {
    if (match[2]) continue;
    specifiers.push(match[4]!);
  }
  for (const match of source.matchAll(/^\s*import\s+["']([^"']+)["']/gm))
    specifiers.push(match[1]!);
  return specifiers;
}

function walk(): { files: string[]; packages: string[]; dynamic: string[] } {
  const seen = new Set<string>();
  const packages: string[] = [];
  const dynamic: string[] = [];
  const queue = [ENTRY];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    if (/\bimport\s*\(/.test(source)) dynamic.push(relative(ROOT, file));
    for (const specifier of runtimeSpecifiers(source)) {
      if (specifier.startsWith("node:")) continue;
      if (!specifier.startsWith(".")) {
        packages.push(`${relative(ROOT, file)} -> ${specifier}`);
        continue;
      }
      queue.push(resolve(dirname(file), specifier));
    }
  }
  return {
    files: [...seen].map((f) => relative(ROOT, f)).sort(),
    packages,
    dynamic,
  };
}

test("native settings resolve without installed packages", () => {
  const { files, packages, dynamic } = walk();
  assert.deepEqual(
    packages,
    [],
    "a runtime import reaches an installed package",
  );
  assert.deepEqual(dynamic, [], "a dynamic import on the settings path");
  // The walk did reach the client-credentials check, so a green run is not a
  // walk that stopped at the entry.
  assert.ok(
    files.includes("src/oauth-client-declaration.ts"),
    files.join(", "),
  );
});

test("the walk refuses a module that reaches a package", () => {
  // The guard's own proof: the grant module is exactly what broke the build.
  assert.deepEqual(
    runtimeSpecifiers(
      'import { Client } from "pg";\nimport type { X } from "y";',
    ),
    ["pg"],
  );
  assert.deepEqual(runtimeSpecifiers('import "side-effect";'), ["side-effect"]);
  assert.deepEqual(
    runtimeSpecifiers(
      'export { a } from "./a.ts";\nexport type { B } from "./b.ts";',
    ),
    ["./a.ts"],
  );
  const grant = readFileSync(
    join(ROOT, "src/oauth-client-credentials.ts"),
    "utf8",
  );
  assert.ok(
    runtimeSpecifiers(grant).some(
      (s) => s.startsWith(".") && !s.includes("declaration"),
    ),
    "the grant module imports helpers the settings path must not load",
  );
});
