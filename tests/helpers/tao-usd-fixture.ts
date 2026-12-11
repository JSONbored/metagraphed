import { PGlite } from "@electric-sql/pglite";
import { TAO_USD_TABLES } from "../../src/read-store-tables.ts";
import { migrationSql } from "./ops-schema.ts";
import { pgliteRuntime } from "./pglite-runtime.ts";

/** The native market read binding over the migrated TAO/USD table and view. */
export async function taoUsdFixture() {
  const db = new PGlite();
  try {
    for (const migration of [
      "0012_economic_history.sql",
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0074_market.sql",
      "0079_tao_usd_typed_reads.sql",
    ])
      await db.exec(migrationSql(migration));
    await db.exec("SET search_path TO market");
  } catch (error) {
    await db.close();
    throw error;
  }

  const runtime = pgliteRuntime(db);
  return {
    binding: { tables: TAO_USD_TABLES, store: runtime.store },
    async seed({
      usd,
      observedAt,
      blockNumber = 25_692_599,
      pools = [],
      priceBasis,
    }: {
      usd: number | null;
      observedAt: number;
      blockNumber?: number;
      pools?: unknown[];
      priceBasis?: "insufficient_pools" | "wrapped_onchain_median";
    }) {
      const defaultBasis =
        usd === null ? "insufficient_pools" : "wrapped_onchain_median";
      await db.query(
        `INSERT INTO market.tao_usd
           (eth_block, observed_at, usd_per_tao, price_basis, eth_usd, pool_count, pools)
         VALUES ($1, to_timestamp($2::double precision / 1000), $3, $4, $5, $6, $7::jsonb)`,
        [
          blockNumber,
          observedAt,
          usd,
          priceBasis ?? defaultBasis,
          1906.04,
          usd === null ? 0 : 2,
          JSON.stringify(pools),
        ],
      );
    },
    reset: () => db.exec("TRUNCATE market.tao_usd"),
    async withoutPriceView<T>(read: () => Promise<T>): Promise<T> {
      await db.exec(
        "ALTER VIEW market.tao_usd_index RENAME TO unavailable_tao_usd_index",
      );
      try {
        return await read();
      } finally {
        await db.exec(
          "ALTER VIEW market.unavailable_tao_usd_index RENAME TO tao_usd_index",
        );
      }
    },
    async close() {
      try {
        await runtime.close();
      } finally {
        await db.close();
      }
    },
  };
}
