import type { Sql } from "postgres";

type Db = Sql<{ bigint: bigint }>;

export function overviewDailyRows(
  sql: Db,
  metric: "tvl" | "volume",
  chainId: bigint | null,
  after: Date,
) {
  const midnight = new Date(after);
  midnight.setUTCHours(0, 0, 0, 0);
  const partial = midnight.getTime() !== after.getTime();
  const firstFullDay = new Date(
    midnight.getTime() + (partial ? 86_400_000 : 0),
  );
  const chain = chainId === null ? sql`` : sql`AND chain_id = ${chainId}`;
  return sql`
    SELECT chain_id, token, bucket AS day_start, amount, fees, ve33_fees
    FROM overview_token_rollups
    WHERE metric = ${metric} AND daily AND bucket >= ${firstFullDay} ${chain}
    ${
      partial
        ? sql`
      UNION ALL
      SELECT chain_id, token, ${midnight}::timestamptz AS day_start,
             SUM(amount), SUM(fees), SUM(ve33_fees)
      FROM overview_token_rollups
      WHERE metric = ${metric} AND NOT daily
        AND bucket >= ${after} AND bucket < ${firstFullDay} ${chain}
      GROUP BY chain_id, token
    `
        : sql``
    }
  `;
}

export function queryOverviewTvlDeltas(
  sql: Db,
  chainId: bigint | null,
  after: Date,
) {
  return sql<
    { chain_id: bigint; token: string; date: string; delta: string }[]
  >`
    SELECT chain_id, token, day_start AS date, amount AS delta
    FROM (${overviewDailyRows(sql, "tvl", chainId, after)}) r
  `;
}

type Volume = {
  chain_id: bigint;
  token: string;
  volume: string;
  fees: string;
  ve33_fees: string;
};

export function queryOverviewDailyVolume(
  sql: Db,
  chainId: bigint | null,
  after: Date,
) {
  return sql<(Volume & { date: string })[]>`
    SELECT r.chain_id, r.token, r.day_start AS date, r.amount AS volume, r.fees, r.ve33_fees
    FROM (${overviewDailyRows(sql, "volume", chainId, after)}) r
    JOIN erc20_tokens t ON t.chain_id = r.chain_id AND t.token_address = r.token
    WHERE t.visibility_priority >= 0
  `;
}

export function queryOverviewRollingVolume(
  sql: Db,
  chainId: bigint | null,
  since: Date,
) {
  return sql<(Volume & { token_decimals: number; usd_price: number })[]>`
    WITH volume AS (
      SELECT chain_id, token, SUM(amount) AS volume, SUM(fees) AS fees, SUM(ve33_fees) AS ve33_fees
      FROM overview_token_rollups
      WHERE metric = 'volume' AND NOT daily AND bucket >= ${since}
        ${chainId === null ? sql`` : sql`AND chain_id = ${chainId}`}
      GROUP BY chain_id, token
    )
    SELECT v.*, t.token_decimals, tp.value AS usd_price
    FROM volume v
    JOIN erc20_tokens t ON t.chain_id = v.chain_id AND t.token_address = v.token
    JOIN erc20_tokens_latest_price tp ON tp.chain_id = v.chain_id AND tp.token_address = v.token
    WHERE t.visibility_priority >= 0 AND v.volume * tp.value / pow(10::float, t.token_decimals) > 1000
  `;
}
