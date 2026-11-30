import { z } from "@hono/zod-openapi";
import { StatusError } from "../../shared/errors";

const MERKL_API = "https://api.merkl.xyz/v4";
const PAGE_SIZE = 25;
const MAX_PAGES = 5;
const CONCURRENCY = 8;
const EkuboType = /^EKUBO(?:_[A-Z0-9]+)*$/;
export const OpportunityId = z.string().regex(/^\d+$/);
const Opportunity = z.object({
  id: OpportunityId,
  chainId: z.number().int().positive(),
  status: z.string(),
  type: z.string(),
  protocol: z.object({ id: z.string() }),
});
const Campaigns = Opportunity.extend({ campaigns: z.array(z.unknown()) });
const Address = z.string().regex(/^0x[\da-f]{40}$/i);
const Campaign = z.object({
  type: z.string(),
  params: z.object({
    poolId: z.string().regex(/^0x[\da-f]{64}$/i),
    poolManager: Address,
    currency0: Address,
    currency1: Address,
  }),
});

export type MerklPool = {
  opportunityId: string;
  chainId: bigint;
  poolId: bigint;
  coreAddress: bigint;
  token0: bigint;
  token1: bigint;
};

function upstreamError(): StatusError {
  return new StatusError(
    500,
    "Could not refresh Merkl opportunities. Try again later.",
  );
}

class MerklHttpError extends Error {
  constructor(status: number, path: string) {
    super(`Merkl HTTP ${status} for ${path}`);
  }
}

async function getMerkl<T>(
  path: string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
) {
  const response = await fetch(`${MERKL_API}${path}`, {
    signal,
    // Workers support manual redirects, but not redirect: "error".
    redirect: "manual",
  });
  if (!response.ok) throw new MerklHttpError(response.status, path);
  return schema.parse(await response.json());
}

function campaignPool(campaign: unknown, type: string) {
  const result = Campaign.safeParse(campaign);
  if (!result.success || result.data.type !== type) return null;
  const { poolId, poolManager, currency0, currency1 } = result.data.params;
  const a = BigInt(currency0);
  const b = BigInt(currency1);
  if (a === b) return null;
  return {
    poolId: BigInt(poolId),
    coreAddress: BigInt(poolManager),
    token0: a < b ? a : b,
    token1: a < b ? b : a,
  };
}

async function resolvePool(
  opportunity: z.infer<typeof Opportunity>,
  signal: AbortSignal,
): Promise<MerklPool | null> {
  const { id, chainId, type } = opportunity;
  const detail = await getMerkl(
    `/opportunities/${id}/campaigns`,
    Campaigns,
    signal,
  );
  if (
    detail.id !== id ||
    detail.chainId !== chainId ||
    detail.type !== type ||
    detail.protocol.id !== "ekubo"
  )
    return null;

  const pools = new Map<string, ReturnType<typeof campaignPool>>();
  for (const campaign of detail.campaigns) {
    const pool = campaignPool(campaign, type);
    if (pool)
      pools.set(
        `${pool.poolId}:${pool.coreAddress}:${pool.token0}:${pool.token1}`,
        pool,
      );
  }
  const match = pools.values().next().value;
  return pools.size === 1 && match
    ? { ...match, chainId: BigInt(chainId), opportunityId: id }
    : null;
}

async function listLiveOpportunities(signal: AbortSignal) {
  const opportunities = new Map<string, z.infer<typeof Opportunity>>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const entries = await getMerkl(
      `/opportunities?mainProtocolId=ekubo&status=LIVE&items=${PAGE_SIZE}&page=${page}`,
      z.array(Opportunity),
      signal,
    );
    for (const entry of entries) {
      if (
        entry.protocol.id === "ekubo" &&
        entry.status === "LIVE" &&
        EkuboType.test(entry.type)
      )
        opportunities.set(entry.id, entry);
    }
    if (entries.length < PAGE_SIZE) return [...opportunities.values()];
  }
  throw upstreamError();
}

export async function discoverMerklPools(): Promise<MerklPool[]> {
  const signal = AbortSignal.timeout(8_000);
  try {
    const opportunities = await listLiveOpportunities(signal);
    const pools: MerklPool[] = [];
    for (let i = 0; i < opportunities.length; i += CONCURRENCY) {
      const batch = opportunities.slice(i, i + CONCURRENCY);
      const resolved = await Promise.all(
        batch.map((entry) => resolvePool(entry, signal)),
      );
      for (const pool of resolved) if (pool) pools.push(pool);
    }
    return pools;
  } catch (error) {
    // Log only upstream status or exception class, not upstream response data.
    console.warn(
      "Merkl discovery failed",
      error instanceof MerklHttpError
        ? error.message
        : error instanceof Error
          ? error.name
          : "Unknown error",
    );
    throw upstreamError();
  }
}
