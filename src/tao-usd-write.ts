import type { TaoUsdIndexRow } from "./tao-usd-ingest.ts";

/** The pinned observation and its JSON provenance, as one bound statement. */
export function taoUsdIndexStatement(row: TaoUsdIndexRow) {
  return {
    text: `INSERT INTO tao_usd_index
      (block_number, observed_at, usd_per_tao, price_basis, eth_usd, pool_count, pools)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (block_number, observed_at) DO NOTHING`,
    values: [
      row.block_number,
      row.observed_at,
      row.usd_per_tao,
      row.price_basis,
      row.eth_usd,
      row.pool_count,
      JSON.stringify(row.pools),
    ],
  };
}
