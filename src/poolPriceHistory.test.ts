import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { Queries } from "./queries";

function queriesFor(db: PGlite) {
  const sql = (parts: TemplateStringsArray, ...params: unknown[]) =>
    db
      .query(
        parts.reduce(
          (text, part, index) => (index ? `${text}$${index}${part}` : part),
          "",
        ),
        params,
      )
      .then(({ rows }) => rows);
  return new Queries(
    Object.assign(sql, {
      begin: (fn: (tx: typeof sql) => Promise<unknown>) =>
        db.transaction((tx) => {
          const tag = (parts: TemplateStringsArray, ...params: unknown[]) =>
            tx
              .query(
                parts.reduce(
                  (text, part, index) =>
                    index ? `${text}$${index}${part}` : part,
                  "",
                ),
                params,
              )
              .then(({ rows }) => rows);
          return fn(tag);
        }),
    }) as unknown as ConstructorParameters<typeof Queries>[0],
  );
}

async function fixture(db: PGlite) {
  await db.exec(`
    CREATE TABLE swaps (pool_key_id bigint, block_time timestamptz, event_id bigint,
                        sqrt_ratio_after numeric, delta0 numeric, delta1 numeric);
    INSERT INTO swaps
    SELECT 1, '2026-01-01 00:00:00+00'::timestamptz + i * INTERVAL '7 minutes',
           i, 1 + i % 13, i - 51, 11 - i
    FROM generate_series(0, 156) i WHERE i % 7 <> 0;
    INSERT INTO swaps VALUES
      (1, '2026-01-01 06:00:00+00', 200, 19, 0, 0),
      (1, '2026-01-01 06:00:00+00', 201, 6, -1, 1),
      (1, '2026-01-01 06:00:00.000001+00', 202, 20, -2, 2),
      (2, '2026-01-01 06:00:00+00', 200, 1000, 9, -9);
    CREATE TABLE hourly_pool_price_history AS
    SELECT pool_key_id, date_bin('1 hour', block_time, '2000-01-01 00:00+00'::timestamptz) AS hour,
           (array_agg(sqrt_ratio_after ORDER BY block_time, event_id))[1] AS open_sqrt_ratio,
           max(sqrt_ratio_after) AS high_sqrt_ratio, min(sqrt_ratio_after) AS low_sqrt_ratio,
           (array_agg(sqrt_ratio_after ORDER BY block_time DESC, event_id DESC))[1] AS close_sqrt_ratio,
           sum(abs(delta0)) AS volume0, sum(abs(delta1)) AS volume1, count(*) AS swap_count
    FROM swaps GROUP BY 1, 2;
  `);
}

async function rawCandles(db: PGlite, interval: number, lo: Date, hi: Date) {
  return (
    await db.query(
      `
    SELECT date_bin($1 * INTERVAL '1 second', block_time, '2000-01-01'::timestamp) AS start,
           (array_agg(sqrt_ratio_after ORDER BY block_time, event_id))[1] AS open_sqrt_ratio,
           max(sqrt_ratio_after) AS high_sqrt_ratio, min(sqrt_ratio_after) AS low_sqrt_ratio,
           (array_agg(sqrt_ratio_after ORDER BY block_time DESC, event_id DESC))[1] AS close_sqrt_ratio,
           sum(abs(delta0)) AS volume0, sum(abs(delta1)) AS volume1, count(*) AS swap_count
    FROM swaps WHERE pool_key_id = 1 AND block_time BETWEEN $2 AND $3 GROUP BY 1 ORDER BY 1
  `,
      [interval, lo, hi],
    )
  ).rows;
}

test("pool history matches raw candles at exact bounds, including fractional-hour intervals", async () => {
  const db = new PGlite();
  try {
    await fixture(db);
    const queries = queriesFor(db);
    for (const intervalSeconds of [3600, 3601, 5400, 21600, 86400]) {
      for (const [lo, hi] of [
        [0, 21600],
        [1, 21600],
        [1, 21601],
        [21599, 21600],
        [21600, 21601],
        [3558, 59431],
      ]) {
        const day = Date.parse("2026-01-01T00:00:00Z");
        const start = new Date(day + lo * 1000);
        const end = new Date(day + hi * 1000);
        expect<unknown>(
          await queries.getPoolPriceHistoryCandles({
            poolKeyId: 1n,
            start,
            end,
            intervalSeconds,
          }),
        ).toEqual(await rawCandles(db, intervalSeconds, start, end));
      }
    }
    await db.exec("DROP TABLE hourly_pool_price_history");
    const start = new Date("2026-01-01T05:00:00Z");
    const end = new Date("2026-01-01T06:00:00Z");
    expect<unknown>(
      await queries.getPoolPriceHistoryCandles({
        poolKeyId: 1n,
        start,
        end,
        intervalSeconds: 300,
      }),
    ).toEqual(await rawCandles(db, 300, start, end));
  } finally {
    await db.close();
  }
});
