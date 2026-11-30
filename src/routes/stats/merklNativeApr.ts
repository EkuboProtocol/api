import { createRoute, z } from "@hono/zod-openapi";
import { robinhood } from "viem/chains";
import {
  createQueries,
  type Queries,
  type RawErc20TokenRow,
} from "../../queries";
import { defineRoute } from "../../shared/context";
import { errorResponses } from "../../shared/errors";
import { jsonResponse } from "../../shared/openapi";
import {
  discoverMerklPools,
  type MerklPool,
  OpportunityId,
} from "./merklOpportunities";

export const MERKL_NATIVE_APR_PATH = "/merkl/native-apr";
const FeeApr = z.object({
  title: z.literal("Ekubo Fee APR"),
  opportunityId: OpportunityId.describe(
    "Merkl's internal opportunity ID, as a decimal string",
  ),
  timestamp: z
    .number()
    .int()
    .nonnegative()
    .describe("Calculation time in Unix seconds"),
  value: z
    .number()
    .nonnegative()
    .describe("APR in percentage points (5.5 means 5.5%)"),
});
type PoolStats = Awaited<ReturnType<Queries["getTopPools"]>>[number];
type TokenPrice = Pick<RawErc20TokenRow, "token_decimals" | "usd_price">;

function usdPerBaseUnit(token: TokenPrice | undefined) {
  if (!token) return 0;
  return Number(token.usd_price) / 10 ** token.token_decimals;
}

export function feeApr(
  chainId: bigint,
  pool: Pick<
    PoolStats,
    | "fees0_24h"
    | "fees1_24h"
    | "depth0"
    | "depth1"
    | "tvl0_total"
    | "tvl1_total"
  >,
  token0: TokenPrice | undefined,
  token1: TokenPrice | undefined,
) {
  const p0 = usdPerBaseUnit(token0);
  const p1 = usdPerBaseUnit(token1);
  if (!(p0 > 0 && p1 > 0)) return null;

  const fees = Number(pool.fees0_24h) * p0 + Number(pool.fees1_24h) * p1;
  const useTvl = chainId === BigInt(robinhood.id);
  const liquidity =
    Number(useTvl ? pool.tvl0_total : pool.depth0) * p0 +
    Number(useTvl ? pool.tvl1_total : pool.depth1) * p1;
  if (fees < 0 || !Number.isFinite(liquidity) || liquidity <= 0) return null;
  const value = (fees / liquidity) * 365 * 100;
  return Number.isFinite(value) ? value : null;
}

const tokenKey = (chainId: bigint, token: bigint) => `${chainId}:${token}`;
const pairKey = ({
  chainId,
  token0,
  token1,
}: Pick<MerklPool, "chainId" | "token0" | "token1">) =>
  `${chainId}:${token0}:${token1}`;

export async function buildNativeApr(
  queries: Queries,
  pools: MerklPool[],
): Promise<z.infer<typeof FeeApr>[]> {
  if (pools.length === 0) return [];
  const pairs = new Map(pools.map((pool) => [pairKey(pool), pool]));
  const tokens = new Map(
    pools.flatMap(({ chainId, token0, token1 }) =>
      [token0, token1].map(
        (tokenAddress) =>
          [tokenKey(chainId, tokenAddress), { chainId, tokenAddress }] as const,
      ),
    ),
  );
  const [tokenRows, poolRows] = await Promise.all([
    queries.getErc20TokensByIds([...tokens.values()]),
    Promise.all(
      [...pairs].map(
        async ([key, pair]) =>
          [key, await queries.getTopPools(pair.chainId, pair, 0)] as const,
      ),
    ),
  ]);
  const prices = new Map(
    tokenRows.map((row) => [
      tokenKey(row.chain_id, BigInt(row.token_address)),
      row,
    ]),
  );
  const stats = new Map(poolRows);
  const timestamp = Math.floor(Date.now() / 1000);

  return pools.flatMap((pool) => {
    const { opportunityId } = pool;
    const row = stats
      .get(pairKey(pool))
      ?.find(
        (r) =>
          BigInt(r.pool_id) === pool.poolId &&
          BigInt(r.core_address) === pool.coreAddress,
      );
    if (!row) return [];
    const value = feeApr(
      pool.chainId,
      row,
      prices.get(tokenKey(pool.chainId, pool.token0)),
      prices.get(tokenKey(pool.chainId, pool.token1)),
    );
    return value === null
      ? []
      : [{ title: "Ekubo Fee APR", opportunityId, timestamp, value }];
  });
}

export const GetMerklNativeApr = defineRoute(
  createRoute({
    method: "get",
    path: MERKL_NATIVE_APR_PATH,
    tags: ["Stats"],
    summary: "Get Ekubo fee APR for live Merkl opportunities",
    description:
      "Annualizes indexed trailing 24-hour pool fees over USD market depth (full TVL on Robinhood Chain). Excludes Merkl incentives. Omits opportunities without a verified pool, both token prices, or positive liquidity.",
    operationId: "get_GetMerklNativeApr",
    responses: {
      200: jsonResponse("Ekubo fee APR by Merkl opportunity", z.array(FeeApr)),
      ...errorResponses,
    },
  }),
  async (c) => {
    const pools = await discoverMerklPools();
    const data = await buildNativeApr(await createQueries(c.env), pools);
    return c.json(data, 200, {
      "cache-control": "public, max-age=300, stale-while-revalidate=900",
    });
  },
);
