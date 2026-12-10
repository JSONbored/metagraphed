import { CHAIN_CORE_RUNTIME_TRANSITIONS_SQL } from "../../src/chain-core-runtime.ts";

/** The chain core holding these runtime transitions: the real reader and
 * builder run over them, newest last, as the core's bisection returns them. */
export function nativeRuntimeEnv(transitions: Record<string, unknown>[]) {
  const queries: string[] = [];
  return {
    queries,
    env: {
      NATIVE_PROJECTIONS: "enabled",
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          async query(text: string) {
            queries.push(text);
            return text === CHAIN_CORE_RUNTIME_TRANSITIONS_SQL
              ? transitions
              : [];
          },
        },
      },
    } as unknown as Env,
  };
}
