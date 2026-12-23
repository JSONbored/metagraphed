// The per-owner env types, given importable names (#11339).
//
// workers/native-env.d.ts declares each owner's interface in a global `.d.ts`,
// which makes them AMBIENT: usable anywhere without an import, and impossible
// to import by name. Test helpers and any cross-owner call site need the name,
// so this module aliases each one into an ordinary export.
//
// Nothing here declares anything -- every alias resolves to the interface
// workers/native-env.d.ts declares.

/** The API owner. */
export type ApiWorkerEnv = Env;

/** The data owner. */
export type DataApiWorkerEnv = DataApiEnv;

/** The registry owner. */
export type RegistrySyncWorkerEnv = RegistrySyncApiEnv;

// NO alias for wrangler.wss-lb.jsonc's `WssLbWorkerEnv`. That Worker declares
// its own `WssLbEnv` by hand -- see workers/wss-lb.ts's header, which is where
// the merged-Env trap was first written down -- and never reaches for the
// generated one. An unused alias here would be a name nothing imports.
