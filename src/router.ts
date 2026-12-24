import { version } from "../package.json";
import {
  ListTokens,
  GetToken,
  BatchGetTokens,
  BatchGetTokenUsdPriceChanges,
  ListTokenUsdPrices,
} from "./routes/meta/tokens";
import { GetBlock, GetClosestBlock } from "./routes/meta/blocks";
import { GetCountry } from "./routes/meta/country";
import {
  GetOverviewBoostedFeesPools,
  GetOverviewPairs,
  GetOverviewRevenue,
  GetOverviewTvl,
  GetOverviewTvlChart,
  GetOverviewVolume,
  GetOverviewVolumeChart,
} from "./routes/stats/overview";
import {
  GetPairInfoPools,
  GetPairInfoTvl,
  GetPairInfoTvlChart,
  GetPairInfoVolume,
  GetPairInfoVolumeChart,
  GetPairLiquidity,
  GetPoolTopPositions,
  GetPairTopPositions,
  ListPairEvents,
} from "./routes/stats/pair";
import { GetMerklNativeApr } from "./routes/stats/merklNativeApr";
import { GetPoolKey, GetPoolLiquidity } from "./routes/state";
import { GetPoolKeyById, ListPoolKeys } from "./routes/state/poolKeys";
import {
  GetPairOhlcHistory,
  GetPairPriceHistory,
  GetPoolPriceHistory,
  GetTokenUsdPriceHistory,
} from "./routes/prices";
import { GetTokenNetFlow } from "./routes/prices/netFlow";
import {
  BatchListPositionsByAddress,
  GetPositionNftImage,
  GetPositionNftMetadata,
  ListPositionEvents,
  ListPositionHistoryPage,
  ListPositionNftEvents,
  ListPositionsByAddress,
} from "./routes/nft/positions";
import { GetOrderNftImage, GetOrderNftMetadata } from "./routes/nft/orders";
import {
  GetTwammPairState,
  GetTwammPoolState,
  GetTwammPoolStateByPoolId,
} from "./routes/twamm/getTwammPoolState";
import { BatchListTwapOrders, ListTwapOrders } from "./routes/twamm/orders";
import { GetTokenSaleRates } from "./routes/twamm/tokenSaleRates";
import { ListCampaigns } from "./routes/incentives/campaigns";
import { ListRewardsForLocker } from "./routes/incentives/rewards";
import { ListClaimsForAddress } from "./routes/incentives/claims";
import {
  GetStakerInfo,
  ListProposals,
  ListProposalVoters,
  ListTopDelegates,
  ListVotesOnProposal,
} from "./routes/governance";
import {
  GetLimitOrderNftImage,
  GetLimitOrderNftMetadata,
  ListEvmOwnerLimitOrders,
  ListLimitOrders,
} from "./routes/limit";
import { GetNftImage, GetNftMetadata } from "./routes/nft";
import {
  GetAuctionNftImage,
  GetAuctionNftMetadata,
  GetAuctionNftState,
  ListAuctions,
} from "./routes/auctions";
import {
  GetLaunch,
  ListLaunchClaims,
  ListLaunches,
  ListLaunchOwners,
  ListLaunchSwaps,
} from "./routes/launches";
import {
  ListVe33Pools,
  ListVe33TokensByAddress,
  ListVe33Voters,
} from "./routes/ve33";

import { identityRoutes } from "./routes/identity";

import type { ApiRoute } from "./shared/context";
import { createApp } from "./shared/context";

import { createRouteQueryParams } from "./routeQueryParams";

const routes: readonly ApiRoute[] = [
  ListTokens,
  BatchGetTokens,
  BatchGetTokenUsdPriceChanges,
  ListTokenUsdPrices,
  GetToken,
  GetClosestBlock,
  GetBlock,
  GetCountry,
  GetOverviewPairs,
  GetOverviewBoostedFeesPools,
  GetOverviewRevenue,
  GetOverviewTvl,
  GetOverviewTvlChart,
  GetOverviewVolume,
  GetOverviewVolumeChart,
  GetPairInfoTvl,
  GetPairInfoTvlChart,
  GetPairInfoVolume,
  GetPairInfoVolumeChart,
  GetPairInfoPools,
  GetMerklNativeApr,
  GetTokenUsdPriceHistory,
  GetTokenNetFlow,
  GetPairPriceHistory,
  GetPairOhlcHistory,
  GetPoolPriceHistory,
  GetPoolLiquidity,
  GetPoolKey,
  GetPoolKeyById,
  ListPoolKeys,
  GetPairLiquidity,
  GetPairTopPositions,
  GetPoolTopPositions,
  ListPairEvents,
  BatchListPositionsByAddress,
  ListPositionsByAddress,
  ListPositionEvents,
  ListPositionHistoryPage,
  ListPositionNftEvents,
  GetPositionNftMetadata,
  GetOrderNftImage,
  GetOrderNftMetadata,
  GetTwammPoolState,
  GetTwammPoolStateByPoolId,
  GetTwammPairState,
  GetTokenSaleRates,
  BatchListTwapOrders,
  ListTwapOrders,
  ListLimitOrders,
  ListEvmOwnerLimitOrders,
  GetLimitOrderNftMetadata,
  GetLimitOrderNftImage,
  GetPositionNftImage,
  GetNftMetadata,
  GetNftImage,
  ListAuctions,
  GetAuctionNftMetadata,
  GetAuctionNftState,
  GetAuctionNftImage,
  ListLaunches,
  ListLaunchClaims,
  ListLaunchOwners,
  ListLaunchSwaps,
  GetLaunch,
  ListProposals,
  ListTopDelegates,
  ListVotesOnProposal,
  ListProposalVoters,
  GetStakerInfo,
  ListVe33Pools,
  ListVe33Voters,
  ListVe33TokensByAddress,
  ListCampaigns,
  ListRewardsForLocker,
  ListClaimsForAddress,
  ...identityRoutes,
] as unknown as readonly ApiRoute[];

export const app = createApp();
export const routeQueryParams = createRouteQueryParams(routes);
for (const { route, handler } of routes) {
  app.openapi(route, handler);
}

export function openApiDocument() {
  return app.getOpenAPI31Document({
    openapi: "3.1.0",
    info: {
      title: "Ekubo API",
      version,
      description: "API for querying data about Ekubo Protocol",
      contact: {
        url: "https://ekubo.org",
        email: "eng@ekubo.org",
      },
    },
    externalDocs: {
      url: "https://ekubo.org/docs/",
      description: "Official documentation",
    },
    servers: [
      {
        url: "https://prod-api.ekubo.org",
        description: "Production",
      },
    ],
  });
}

let document: ReturnType<typeof openApiDocument> | undefined;

app.get("/openapi.json", (c) => c.json((document ??= openApiDocument())));
app.get("/openapi.yaml", (c) =>
  c.body(JSON.stringify((document ??= openApiDocument()), null, 2), 200, {
    "content-type": "text/yaml;charset=UTF-8",
  }),
);
