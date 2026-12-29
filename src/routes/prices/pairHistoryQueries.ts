import type { Fragment, Sql } from "postgres";
import { MAX_TIMESTAMP_SECONDS } from "./historyRange";

export type PairHistoryRequest = {
  chainId: bigint;
  token0: bigint;
  token1: bigint;
  start: Date;
  end: Date;
  intervalSeconds: number;
  delta0Threshold?: bigint;
  delta1Threshold?: bigint;
};

export type PairPriceHistoryRow = {
  start: string;
  vwap: number;
  min: number;
  max: number;
  k_volume: string;
};

export type PairOhlcHistoryRow = {
  start: Date;
  open: string;
  high: string;
  low: string;
  close: string;
  volume0: string;
  volume1: string;
  swap_count: string;
};

type Database = Sql<{ bigint: bigint }>;

/**
 * A pair's swaps in a range of `block_time`, without those whose price did not
 * last until the end of their block. `hourly_price_data` leaves out the same
 * ones (`ignored_swap_prices`, indexer migration 00159).
 *
 * The list goes through an array so that PostgreSQL always checks swaps against
 * a hash table. With `NOT EXISTS` it chose a nested loop that was up to 8 times
 * slower, and with a plain `NOT IN` a very long list took 25 seconds. `OFFSET 0`
 * keeps the check above the join, where its cost is estimated correctly.
 *
 * `pool_key_id` identifies the chain, so filtering `swaps.chain_id` would
 * exclude nothing. It would only force heap fetches: the column is not in
 * swaps_pool_key_id_block_time_ohlc_idx, which otherwise answers this alone.
 */
export function pairSwaps(
  sql: Database,
  { chainId, token0, token1 }: PairHistoryRequest,
  blockTime: Fragment,
) {
  const pair = sql`chain_id = ${chainId} AND token0 = ${token0.toString()} AND token1 = ${token1.toString()}`;
  return sql`
    SELECT *
    FROM (
      SELECT s.block_time, s.event_id, s.delta0, s.delta1
      FROM (SELECT pool_key_id FROM pool_keys WHERE ${pair}) pools
      JOIN swaps s USING (pool_key_id)
      WHERE ${blockTime} AND s.delta0 <> 0 AND s.delta1 <> 0
      OFFSET 0
    ) s
    WHERE event_id NOT IN (SELECT UNNEST(ARRAY(
      SELECT event_id FROM ignored_swap_prices WHERE ${pair} AND ${blockTime}
    )))
  `;
}

export function usesHourlyPairHistory({
  intervalSeconds,
  start,
  end,
}: PairHistoryRequest) {
  return (
    intervalSeconds > 0 &&
    intervalSeconds % 3600 === 0 &&
    start < end &&
    // The hourly query rounds `start` up to the next hour, which for a start
    // in the last hour of year 9999 is a date PostgreSQL cannot parse.
    firstFullHour(start).getTime() <= MAX_TIMESTAMP_SECONDS * 1_000
  );
}

const HOUR_MS = 3_600_000;

function firstFullHour(start: Date): Date {
  return new Date(Math.ceil(start.getTime() / HOUR_MS) * HOUR_MS);
}

function pairHours(sql: Database, request: PairHistoryRequest) {
  const {
    chainId,
    token0,
    token1,
    start,
    end,
    delta0Threshold = 0n,
    delta1Threshold = 0n,
  } = request;
  const fullHoursStart = firstFullHour(start);
  const endHour = new Date(Math.floor(end.getTime() / HOUR_MS) * HOUR_MS);
  const rightEdge = fullHoursStart > endHour ? fullHoursStart : endHour;
  // Most requests start on a full hour (alignPairPriceRange).
  const startEdge =
    start < fullHoursStart
      ? sql`
          ${pairSwaps(sql, request, sql`block_time >= ${start} AND block_time < ${fullHoursStart} AND block_time <= ${end}`)}
          UNION ALL`
      : sql``;
  // Raw edges preserve partial hours and the legacy inclusive end, including
  // a swap exactly on an hour boundary. Neither edge scans a full hour.
  return sql`
    WITH edge_swaps AS (
      ${startEdge}
      ${pairSwaps(sql, request, sql`block_time >= ${rightEdge} AND block_time <= ${end}`)}
    ), edge_prices AS (
      SELECT date_trunc('hour', block_time, 'UTC') AS hour, *,
             CASE WHEN ABS(delta0) > ${delta0Threshold.toString()}
                    AND ABS(delta1) > ${delta1Threshold.toString()}
                  THEN ABS(delta1 / delta0) END AS price
      FROM edge_swaps
    ), pair_hours AS (
      SELECT hour, k_volume, total, min_price, max_price, open_price,
             close_price, volume0, volume1, swap_count
      FROM hourly_price_data
      WHERE chain_id = ${chainId} AND token0 = ${token0.toString()}
        AND token1 = ${token1.toString()}
        AND hour >= ${fullHoursStart} AND hour < ${endHour}
      UNION ALL
      SELECT hour, SUM(ABS(delta0 * delta1)), SUM(delta1 * delta1),
             MIN(price), MAX(price),
             (ARRAY_AGG(price ORDER BY block_time, event_id) FILTER (WHERE price IS NOT NULL))[1],
             (ARRAY_AGG(price ORDER BY block_time DESC, event_id DESC) FILTER (WHERE price IS NOT NULL))[1],
             SUM(ABS(delta0)) FILTER (WHERE price IS NOT NULL),
             SUM(ABS(delta1)) FILTER (WHERE price IS NOT NULL), COUNT(price)
      FROM edge_prices
      GROUP BY hour
    )
  `;
}

function bucket(sql: Database, intervalSeconds: number) {
  return sql`date_bin(${intervalSeconds} * INTERVAL '1 sec', hour,
                     TIMESTAMPTZ '2000-01-01 00:00:00+00')`;
}

export function queryHourlyPairPriceHistory(
  sql: Database,
  request: PairHistoryRequest,
) {
  return sql<PairPriceHistoryRow[]>`
    ${pairHours(sql, request)}
    SELECT ${bucket(sql, request.intervalSeconds)} AS start,
           SUM(total) / SUM(k_volume) AS vwap,
           MIN(min_price) AS min, MAX(max_price) AS max, SUM(k_volume) AS k_volume
    FROM pair_hours
    GROUP BY start
    HAVING SUM(k_volume) > 0
    ORDER BY start
  `;
}

export function queryHourlyPairOhlcHistory(
  sql: Database,
  request: PairHistoryRequest,
) {
  return sql<PairOhlcHistoryRow[]>`
    ${pairHours(sql, request)}
    SELECT ${bucket(sql, request.intervalSeconds)} AS start,
           (ARRAY_AGG(open_price ORDER BY hour))[1] AS open,
           MAX(max_price) AS high, MIN(min_price) AS low,
           (ARRAY_AGG(close_price ORDER BY hour DESC))[1] AS close,
           SUM(volume0) AS volume0, SUM(volume1) AS volume1, SUM(swap_count) AS swap_count
    FROM pair_hours
    WHERE swap_count > 0
    GROUP BY start
    ORDER BY start
  `;
}
