import { CORE, USDC, WETH } from "./fixtures";

export const fullPoolId = `0x${"ab".repeat(32)}`;
export const sampleOpportunity = {
  id: "16992492061783509438",
  chainId: 1,
  status: "LIVE",
  type: "EKUBO_V3",
  protocol: { id: "ekubo" },
  identifier: `0x${fullPoolId.slice(-40)}`,
  apr: 20.13,
};
export const sampleCampaign = {
  id: "12345",
  type: sampleOpportunity.type,
  params: {
    poolId: fullPoolId,
    poolManager: CORE,
    currency0: WETH,
    currency1: USDC,
  },
};
export const fetchUrl = (input: RequestInfo | URL) =>
  new URL(input instanceof Request ? input.url : String(input));

export function mockMerkl(input: RequestInfo | URL) {
  const url = fetchUrl(input);
  if (url.origin !== "https://api.merkl.xyz")
    throw new Error("Unexpected upstream");
  if (url.pathname === "/v4/opportunities")
    return Promise.resolve(Response.json([sampleOpportunity]));
  if (url.pathname === `/v4/opportunities/${sampleOpportunity.id}/campaigns`) {
    return Promise.resolve(
      Response.json({ ...sampleOpportunity, campaigns: [sampleCampaign] }),
    );
  }
  throw new Error(`Unexpected Merkl URL: ${url.href}`);
}
