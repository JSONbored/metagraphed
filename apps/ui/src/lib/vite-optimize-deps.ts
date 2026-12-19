/**
 * Vite dependency-optimizer fix for `vite dev` (metagraphed#14206).
 *
 * fumadocs-mdx's Vite plugin crawls package.json dependency chains and adds
 * CJS-looking packages to `optimizeDeps.include`. With the current dependency
 * tree that list includes `fumadocs-mdx > @mdx-js/mdx > @types/mdx` and its
 * `/types` subpath. `@types/mdx` is a types-only declaration package whose
 * entry imports `mdx/types`, which does not exist at runtime, so esbuild
 * cannot pre-bundle it: the optimizer discards its temp cache and every
 * `/node_modules/.vite/deps/*` request hangs, leaving pages unhydrated in
 * local dev. Filter those entries out after the plugin's config hook; they
 * are never imported at runtime, so nothing else needs optimizing.
 */

export interface OptimizeDepsCarrier {
  optimizeDeps?: { include?: unknown };
  environments?: Record<string, { optimizeDeps?: { include?: unknown } } | undefined>;
}

const TYPES_ONLY_MDX_ENTRY = "@types/mdx";

/** Remove types-only `@types/mdx` entries from `optimizeDeps.include`
 * (top-level and per-environment), mutating and returning `config`. */
export function withoutTypesOnlyMdxDeps<T extends OptimizeDepsCarrier>(config: T): T {
  const filter = (include: unknown): unknown => {
    if (!Array.isArray(include)) return include;
    return include.filter((entry) => !String(entry).includes(TYPES_ONLY_MDX_ENTRY));
  };
  const topLevel = config.optimizeDeps;
  if (topLevel && "include" in topLevel) {
    topLevel.include = filter(topLevel.include);
  }
  for (const environment of Object.values(config.environments ?? {})) {
    const deps = environment?.optimizeDeps;
    if (deps && "include" in deps) {
      deps.include = filter(deps.include);
    }
  }
  return config;
}
