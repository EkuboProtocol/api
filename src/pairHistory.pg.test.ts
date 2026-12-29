import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { Queries } from "./queries";

const url = process.env.TEST_PG_CONNECTION_STRING;
const origin = Date.UTC(2000, 0, 1);
const at = (seconds: number) => new Date(origin + seconds * 1000);
const request = {
  chainId: 1n,
  token0: 10n,
  token1: 20n,
  start: at(0),
  end: at(21600),
  intervalSeconds: 10800,
};

// Use a single connection so the fixture tables are session-private.
describe.skipIf(!url)("pair chart PostgreSQL contract", () => {
  const sql = postgres(url, { max: 1, types: { bigint: postgres.BigInt } });
  const queries = new Queries(sql);

  beforeAll(async () => {
    await sql.unsafe(`
      SET timezone = 'UTC';
      CREATE TEMP TABLE pool_keys (pool_key_id int8 PRIMARY KEY, chain_id int8, token0 numeric, token1 numeric);
      CREATE TEMP TABLE swaps (pool_key_id int8, event_id int8, block_time timestamptz, delta0 numeric, delta1 numeric);
      CREATE TEMP TABLE ignored_swap_prices (chain_id int8, token0 numeric, token1 numeric, block_time timestamptz, event_id int8);
      CREATE TEMP TABLE hourly_price_data (
        chain_id int8, token0 numeric, token1 numeric, hour timestamptz, k_volume numeric,
        total numeric, min_price numeric, max_price numeric, open_price numeric,
        close_price numeric, volume0 numeric, volume1 numeric, swap_count int4,
        PRIMARY KEY (chain_id, token0, token1, hour));
      INSERT INTO pool_keys VALUES (1, 1, 10, 20), (2, 2, 10, 20);
      INSERT INTO hourly_price_data VALUES
        (1, 10, 20, '2000-01-01 00:00Z', 200, 400, 2, 2, 2, 2, 10, 20, 1),
        (1, 10, 20, '2000-01-01 01:00Z', 500, 2500, 5, 5, 5, 5, 10, 50, 1),
        (1, 10, 20, '2000-01-01 02:00Z', 900, 8100, NULL, NULL, NULL, NULL, 0, 0, 0),
        (1, 10, 20, '2000-01-01 05:00Z', 400, 1600, 4, 4, 4, 4, 10, 40, 1),
        (1, 10, 20, '2000-01-01 06:00Z', 1000, 10000, 10, 10, 10, 10, 10, 100, 1),
        (2, 10, 20, '2000-01-01 01:00Z', 9900, 980100, 99, 99, 99, 99, 10, 990, 1);
      INSERT INTO swaps VALUES
        (1, 1, '2000-01-01 00:20Z', -10, 20),
        (1, 2, '2000-01-01 00:20Z', -20, 60),
        (1, 3, '2000-01-01 06:00Z', -5, 35),
        (1, 4, '2000-01-01 06:20Z', -10, 80),
        (2, 5, '2000-01-01 06:00Z', -10, 990),
        -- Pushed the pool away and back within one block.
        (1, 6, '2000-01-01 00:20Z', 1000, -1),
        (1, 7, '2000-01-01 00:20Z', -1000, 1),
        (1, 8, '2000-01-01 06:00Z', 1000, -1);
      INSERT INTO ignored_swap_prices VALUES
        (1, 10, 20, '2000-01-01 00:20Z', 6),
        (1, 10, 20, '2000-01-01 00:20Z', 7),
        (1, 10, 20, '2000-01-01 06:00Z', 8),
        -- Another chain's swap with the same event id does not matter.
        (2, 10, 20, '2000-01-01 00:20Z', 1);
    `);
  });

  afterAll(() => sql.end());

  test("rolls up sums and OHLC without letting dust-only hours replace the close", async () => {
    const rows = await queries.getPriceHistory(request);
    expect(
      rows.map((r) => [
        new Date(r.start).toISOString(),
        Number(r.vwap),
        Number(r.min),
        Number(r.max),
        r.k_volume,
      ]),
    ).toEqual([
      [at(0).toISOString(), 6.875, 2, 5, "1600"],
      [at(10800).toISOString(), 4, 4, 4, "400"],
      [at(21600).toISOString(), 7, 7, 7, "175"],
    ]);
    const candles = await queries.getPairOhlcHistory(request);
    expect(
      candles.map((r) => [
        r.start,
        Number(r.open),
        Number(r.high),
        Number(r.low),
        Number(r.close),
        r.volume0,
        r.volume1,
        r.swap_count,
      ]),
    ).toEqual([
      [at(0), 2, 5, 2, 5, "20", "70", "2"],
      [at(10800), 4, 4, 4, 4, "10", "40", "1"],
      [at(21600), 7, 7, 7, 7, "5", "35", "1"],
    ]);
  });

  test("reads only the requested parts of the first and live last hours", async () => {
    const rows = await queries.getPairOhlcHistory({
      ...request,
      start: at(600),
      end: at(22200),
    });
    expect(
      rows.map((r) => [Number(r.open), Number(r.close), r.swap_count]),
    ).toEqual([
      [2, 5, "3"],
      [4, 4, "1"],
      [7, 7, "1"],
    ]);
  });

  test("does not double-count an interval contained in one partial hour", async () => {
    const [row] = await queries.getPairOhlcHistory({
      ...request,
      start: at(600),
      end: at(1500),
    });
    expect([Number(row.open), Number(row.close), row.swap_count]).toEqual([
      2,
      3,
      "2",
    ]);
  });

  test("leaves ignored prices out of raw averages", async () => {
    const [row] = await queries.getPriceHistory({
      ...request,
      end: at(3599),
      intervalSeconds: 60,
    });
    expect([Number(row.vwap), Number(row.min), Number(row.max)]).toEqual([
      2.857142857142857, 2, 3,
    ]);
    expect(row.k_volume).toBe("1400");
  });

  test.each([60, 5400])(
    "keeps non-hourly intervals (%ds) on raw swaps",
    async (intervalSeconds) => {
      const rows = await queries.getPairOhlcHistory({
        ...request,
        intervalSeconds,
      });
      expect(
        rows.map((r) => Number(r.swap_count)).reduce((a, b) => a + b, 0),
      ).toBe(3);
    },
  );
});
