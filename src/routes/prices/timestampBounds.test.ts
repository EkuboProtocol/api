import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { fetchRoute, stubAllQueriesToThrow } from "../../contract/harness";
import { pricesCases } from "../../contract/cases/prices";
import { MAX_TIMESTAMP_SECONDS } from "./historyRange";
import { usesHourlyPairHistory } from "./pairHistoryQueries";

const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ROUTES = [
  `/price/1/${USDC}/0x0/history`,
  `/price/1/${USDC}/0x0/ohlc`,
  "/pools/1/0xe0e0e08a6a4b9dc7bd67bcb7aade5cf48157d444/1/price/history",
];

// A millisecond timestamp read as seconds is a date tens of thousands of
// years away, past what PostgreSQL can parse from JavaScript's ISO string.
const MILLISECONDS_START = 1_798_412_450_340;
const MILLISECONDS_END = 1_798_412_803_140;

describe("price range timestamps", () => {
  beforeEach(stubAllQueriesToThrow);
  afterEach(() => mock.restore());

  test.each(ROUTES)("%s rejects milliseconds with a 400", async (route) => {
    const response = await fetchRoute(
      `${route}?interval=3600&start=${MILLISECONDS_START}&end=${MILLISECONDS_END}`,
    );
    expect(response.status).toBe(400);
  });

  test.each(ROUTES)("%s rejects an end after year 9999", async (route) => {
    const response = await fetchRoute(
      `${route}?interval=3600&end=${MAX_TIMESTAMP_SECONDS + 1}`,
    );
    expect(response.status).toBe(400);
  });

  test("the bound is the last second PostgreSQL parses from toISOString", () => {
    expect(new Date(MAX_TIMESTAMP_SECONDS * 1_000).toISOString()).toBe(
      "9999-12-31T23:59:59.000Z",
    );
    expect(new Date((MAX_TIMESTAMP_SECONDS + 1) * 1_000).toISOString()).toBe(
      "+010000-01-01T00:00:00.000Z",
    );
  });

  test.each([
    "/price/{chainId}/{baseToken}/{quoteToken}/history",
    "/price/{chainId}/{baseToken}/{quoteToken}/ohlc",
  ])("%s accepts a range ending on the bound", async (operation) => {
    const contractCase = pricesCases.find((c) => c.operation === operation)!;
    contractCase.stub?.();
    const path = contractCase.request.split("?")[0];
    const response = await fetchRoute(
      `${path}?interval=3600&start=${MAX_TIMESTAMP_SECONDS - 3600}&end=${MAX_TIMESTAMP_SECONDS}`,
    );
    expect(response.status).toBe(200);
  });
});

describe("usesHourlyPairHistory", () => {
  const request = {
    chainId: 1n,
    token0: 1n,
    token1: 2n,
    intervalSeconds: 3600,
  };

  test("uses hourly rows when the first full hour is in range", () => {
    expect(
      usesHourlyPairHistory({
        ...request,
        start: new Date((MAX_TIMESTAMP_SECONDS - 7200) * 1_000),
        end: new Date(MAX_TIMESTAMP_SECONDS * 1_000),
      }),
    ).toBe(true);
  });

  test("falls back when the first full hour would be in year 10000", () => {
    expect(
      usesHourlyPairHistory({
        ...request,
        start: new Date((MAX_TIMESTAMP_SECONDS - 1800) * 1_000),
        end: new Date(MAX_TIMESTAMP_SECONDS * 1_000),
      }),
    ).toBe(false);
  });
});
