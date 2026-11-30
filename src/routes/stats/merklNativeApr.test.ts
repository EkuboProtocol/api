import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { fetchRoute, stubQuery } from "../../contract/harness";
import { CORE, pairTokens } from "../../contract/fixtures";
import {
  fetchUrl,
  fullPoolId,
  mockMerkl,
  sampleCampaign,
  sampleOpportunity,
} from "../../contract/merklFixture";
import { feeApr } from "./merklNativeApr";
import { discoverMerklPools } from "./merklOpportunities";
import { poolStatsRow } from "../../contract/cases/stats";

const pool = poolStatsRow({
  pool_id: BigInt(fullPoolId).toString(),
  fees0_24h: "1000000",
  fees1_24h: "1000000000000000000",
  depth0: "10000000000",
  depth1: "10000000000000000000",
  tvl0_total: "100000000000",
  tvl1_total: "100000000000000000000",
});
const [usdc, weth] = pairTokens;

afterEach(() => mock.restore());

test("annualizes fees in percentage points using depth or Robinhood full TVL", () => {
  const fees = 1.0001 + 2500.5;
  const depth = 10000 * 1.0001 + 10 * 2500.5;
  expect(feeApr(1n, pool, usdc, weth)).toBeCloseTo((fees * 36500) / depth, 8);
  expect(feeApr(4663n, pool, usdc, weth)).toBeCloseTo(
    (fees * 36500) / (depth * 10),
    8,
  );
});

test("distinguishes missing prices and zero liquidity from genuine zero fees", () => {
  expect(feeApr(1n, pool, usdc, undefined)).toBeNull();
  expect(feeApr(1n, pool, usdc, { ...weth, usd_price: null })).toBeNull();
  expect(
    feeApr(1n, { ...pool, depth0: "0", depth1: "0" }, usdc, weth),
  ).toBeNull();
  expect(
    feeApr(1n, { ...pool, fees0_24h: "0", fees1_24h: "0" }, usdc, weth),
  ).toBe(0);
});

test("feed emits the exact opportunity ID and uses the full pool ID and manager", async () => {
  spyOn(globalThis, "fetch").mockImplementation(mockMerkl as typeof fetch);
  stubQuery("getErc20TokensByIds", pairTokens);
  stubQuery("getTopPools", [
    {
      ...pool,
      pool_id: BigInt(sampleOpportunity.identifier).toString(),
      fees0_24h: "0",
    },
    { ...pool, core_address: "1", fees0_24h: "0" },
    pool,
  ]);
  const response = await fetchRoute("/merkl/native-apr");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain(
    "stale-while-revalidate=900",
  );
  expect(await response.json()).toEqual([
    {
      title: "Ekubo Fee APR",
      opportunityId: sampleOpportunity.id,
      timestamp: expect.any(Number),
      value: feeApr(1n, pool, usdc, weth),
    },
  ]);
});

test("does not guess when campaign pool identity is ambiguous", async () => {
  spyOn(globalThis, "fetch").mockImplementation(((input) => {
    if (fetchUrl(input).pathname.endsWith("/campaigns")) {
      return Promise.resolve(
        Response.json({
          ...sampleOpportunity,
          campaigns: [
            sampleCampaign,
            {
              ...sampleCampaign,
              params: {
                ...sampleCampaign.params,
                poolManager: `0x${"01".repeat(20)}`,
              },
            },
          ],
        }),
      );
    }
    return mockMerkl(input);
  }) as typeof fetch);
  expect(await discoverMerklPools()).toEqual([]);
});

test("paginates Ekubo opportunities without restricting the chain", async () => {
  const nextOpportunity = {
    ...sampleOpportunity,
    id: "10000000000000000001",
    chainId: 42161,
  };
  spyOn(globalThis, "fetch").mockImplementation(((input) => {
    const url = fetchUrl(input);
    if (url.pathname.endsWith("/campaigns")) {
      if (url.pathname.includes(nextOpportunity.id))
        return Promise.resolve(
          Response.json({ ...nextOpportunity, campaigns: [sampleCampaign] }),
        );
      return mockMerkl(input);
    }
    const count = Number(url.searchParams.get("items"));
    const firstPage = Array.from({ length: count }, () => ({
      ...sampleOpportunity,
      status: "PAST",
    }));
    return Promise.resolve(
      Response.json(
        url.searchParams.get("page") === "0" ? firstPage : [nextOpportunity],
      ),
    );
  }) as typeof fetch);
  const [result] = await discoverMerklPools();
  expect(result).toMatchObject({
    opportunityId: nextOpportunity.id,
    chainId: 42161n,
    poolId: BigInt(fullPoolId),
    coreAddress: BigInt(CORE),
  });
});

test("upstream error returns a retryable failure, not a cached empty success", async () => {
  spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(null, { status: 503 }),
  );
  const response = await fetchRoute("/merkl/native-apr");
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({
    status: 500,
    error: expect.stringContaining("Try again"),
  });
});
