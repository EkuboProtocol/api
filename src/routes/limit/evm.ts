import { createRoute, z } from "@hono/zod-openapi";
import { generateLimitOrderSvg } from "@ekubo/position-svg-generator";
import {
  createQueries,
  type EvmLimitOrderNftRow,
  type EvmOwnerLimitOrderKeyRow,
  type Queries,
} from "../../queries";
import { defineRoute } from "../../shared/context";
import {
  errorResponses,
  notFoundResponse,
  StatusError,
} from "../../shared/errors";
import { jsonResponse } from "../../shared/openapi";
import toHex from "../../shared/toHex";
import {
  AddressType,
  ChainIdStringType,
  ChainIdType,
  DecimalStringType,
} from "../../shared/validation/address";
import { getTokenByAddress, type TokenInfo } from "../meta/tokens";
import {
  formatAmount,
  formattedPrice,
  type NFTMetadata,
  NFTMetadataSchema,
  TokenIdType,
} from "../nft/format";

export const EVM_LIMIT_ORDER_LEVEL_TICK_SPACING = 100;
export const EVM_LIMIT_ORDER_NFT_CACHE_CONTROL = "public, max-age=60";

const UINT160_MAX = (1n << 160n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;

export const EvmAddressParamType = AddressType.refine(
  (value) => BigInt(value) <= UINT160_MAX,
  "EVM address out of uint160 range",
);

export const EvmUint256TokenIdType = TokenIdType.refine(
  (value) => BigInt(value) <= UINT256_MAX,
  "Token ID out of uint256 range",
);

export const EvmHexAddressSchema = z
  .string()
  .regex(/^0x[0-9a-f]{40}$/)
  .describe("0x-prefixed 40-hex-character lowercase EVM address");

export const EvmOwnerLimitOrderKeySchema = z.object({
  id: DecimalStringType.describe(
    "LimitOrdersManager ERC721 uint256 token ID in decimal",
  ),
  manager: EvmHexAddressSchema.describe(
    "LimitOrdersManager NFT contract address",
  ),
  book: EvmHexAddressSchema.describe("LimitOrders book contract address"),
  token0: EvmHexAddressSchema.describe(
    "Lower sorted token address of the pair",
  ),
  token1: EvmHexAddressSchema.describe(
    "Higher sorted token address of the pair",
  ),
  is_token1: z
    .boolean()
    .describe(
      "True when selling token1 for token0; false when selling token0 for token1",
    ),
});

export const ListEvmOwnerLimitOrdersResponseSchema = z.object({
  orders: z.array(EvmOwnerLimitOrderKeySchema),
});

const EvmLimitOrderNftParamsSchema = z.object({
  chainId: ChainIdStringType.describe(
    "EVM chain ID for which to generate limit order NFT metadata",
  ),
  nftAddress: EvmAddressParamType.describe(
    "The address of the LimitOrdersManager NFT contract",
  ),
  id: EvmUint256TokenIdType.describe(
    "The uint256 ERC721 token ID of the limit order NFT",
  ),
});

export function formatEvmAddress(value: string | bigint): `0x${string}` {
  const n = BigInt(value);
  if (n < 0n || n > UINT160_MAX) {
    throw new Error(`EVM address out of uint160 range: ${value.toString()}`);
  }
  return `0x${n.toString(16).padStart(40, "0")}`;
}

export interface EvmLimitOrderDisplay {
  tick: number;
  sellTokenAddress: `0x${string}`;
  buyTokenAddress: `0x${string}`;
  formattedLimitPrice: string | undefined;
  formattedSellAmount: string | undefined;
}

function computeFormattedLimitPrice(
  tick: number,
  isToken1: boolean,
  sellToken: TokenInfo | null,
  buyToken: TokenInfo | null,
): string | undefined {
  if (!sellToken || !buyToken) return undefined;
  // Raw price at `tick` is 1.000001^tick in base units of token1 per token0.
  // `sellToBuyTick` converts that to raw buyToken units per raw sellToken unit.
  const sellToBuyTick = isToken1 ? -tick : tick;
  if (sellToken.sort_order >= buyToken.sort_order) {
    return `${formattedPrice(-sellToBuyTick, sellToken, buyToken)} ${sellToken.symbol} / ${buyToken.symbol}`;
  }
  return `${formattedPrice(sellToBuyTick, buyToken, sellToken)} ${buyToken.symbol} / ${sellToken.symbol}`;
}

export function buildEvmLimitOrderDisplay(
  row: Pick<
    EvmLimitOrderNftRow,
    "token0" | "token1" | "is_token1" | "level" | "size"
  >,
  sellToken: TokenInfo | null,
  buyToken: TokenInfo | null,
): EvmLimitOrderDisplay {
  const tick = row.level * EVM_LIMIT_ORDER_LEVEL_TICK_SPACING;
  const token0Address = formatEvmAddress(row.token0);
  const token1Address = formatEvmAddress(row.token1);
  const [sellTokenAddress, buyTokenAddress] = row.is_token1
    ? [token1Address, token0Address]
    : [token0Address, token1Address];

  const formattedLimitPrice = computeFormattedLimitPrice(
    tick,
    row.is_token1,
    sellToken,
    buyToken,
  );
  const formattedSellAmount = sellToken
    ? `${formatAmount(BigInt(row.size), sellToken)} ${sellToken.symbol}`
    : undefined;

  return {
    tick,
    sellTokenAddress,
    buyTokenAddress,
    formattedLimitPrice,
    formattedSellAmount,
  };
}

function buildNftTitleAndDescription(
  display: EvmLimitOrderDisplay,
  sellToken: TokenInfo | null,
  buyToken: TokenInfo | null,
): { name: string; description: string } {
  if (sellToken && buyToken && display.formattedLimitPrice) {
    const amountText = display.formattedSellAmount ?? sellToken.symbol;
    return {
      name: `Ekubo Limit Order: Sell ${sellToken.symbol} for ${buyToken.symbol}`,
      description: `An Ekubo Protocol limit order selling ${amountText} for ${buyToken.symbol} at ${display.formattedLimitPrice}.`,
    };
  }
  return {
    name: "Ekubo Limit Order",
    description: "A limit order in Ekubo Protocol",
  };
}

export function buildEvmLimitOrderNftMetadata({
  id,
  chainId,
  nftAddress,
  image,
  row,
  sellToken,
  buyToken,
}: {
  id: bigint;
  chainId: bigint;
  nftAddress: bigint;
  image: string;
  row: EvmLimitOrderNftRow;
  sellToken: TokenInfo | null;
  buyToken: TokenInfo | null;
}): NFTMetadata {
  const display = buildEvmLimitOrderDisplay(row, sellToken, buyToken);
  const { name, description } = buildNftTitleAndDescription(
    display,
    sellToken,
    buyToken,
  );
  const status = BigInt(row.size) > 0n ? "open" : "closed";
  const attributes: NFTMetadata["attributes"] = [
    { trait_type: "chain_id", value: chainId.toString() },
    { trait_type: "manager", value: formatEvmAddress(nftAddress) },
    { trait_type: "book", value: formatEvmAddress(row.book) },
    { trait_type: "token_id", value: id.toString() },
    { trait_type: "token0", value: formatEvmAddress(row.token0) },
    { trait_type: "token1", value: formatEvmAddress(row.token1) },
    { trait_type: "is_token1", value: row.is_token1.toString() },
    { trait_type: "sell_token", value: display.sellTokenAddress },
    { trait_type: "buy_token", value: display.buyTokenAddress },
    { trait_type: "level", value: row.level.toString() },
    { trait_type: "limit_tick", value: display.tick.toString() },
    { trait_type: "sell_amount", value: BigInt(row.size).toString() },
    { trait_type: "status", value: status },
    {
      trait_type: "minted_tx_hash",
      value: toHex(BigInt(row.minted_tx_hash), 32),
    },
  ];
  if (row.minted_timestamp !== null) {
    attributes.push({
      trait_type: "minted_timestamp",
      value: row.minted_timestamp.getTime().toString(),
    });
  }

  return {
    name,
    description,
    image,
    attributes,
  };
}

async function loadOrderSideTokens(
  queries: Queries,
  chainId: bigint,
  row: Pick<EvmLimitOrderNftRow, "token0" | "token1" | "is_token1">,
): Promise<[TokenInfo | null, TokenInfo | null]> {
  const [sellRaw, buyRaw] = row.is_token1
    ? [row.token1, row.token0]
    : [row.token0, row.token1];
  return Promise.all([
    getTokenByAddress(queries, chainId, sellRaw),
    getTokenByAddress(queries, chainId, buyRaw),
  ]);
}

export async function renderEvmLimitOrderNftSvg({
  id,
  chainId,
  queries,
  row,
}: {
  id: bigint;
  chainId: bigint;
  queries: Queries;
  row: EvmLimitOrderNftRow;
}): Promise<string> {
  const [sellToken, buyToken] = await loadOrderSideTokens(
    queries,
    chainId,
    row,
  );
  const display = buildEvmLimitOrderDisplay(row, sellToken, buyToken);

  return generateLimitOrderSvg(id, chainId.toString(), {
    sellTokenAddress: display.sellTokenAddress,
    buyTokenAddress: display.buyTokenAddress,
    sellTokenSrc: sellToken?.logo_url ?? undefined,
    buyTokenSrc: buyToken?.logo_url ?? undefined,
    sellTokenSymbol: sellToken?.symbol,
    buyTokenSymbol: buyToken?.symbol,
    formattedLimitPrice: display.formattedLimitPrice,
    formattedSellAmount: display.formattedSellAmount,
  });
}

export function formatEvmOwnerLimitOrderKey(
  row: EvmOwnerLimitOrderKeyRow,
): z.infer<typeof EvmOwnerLimitOrderKeySchema> {
  return {
    id: BigInt(row.id).toString(),
    manager: formatEvmAddress(row.manager),
    book: formatEvmAddress(row.book),
    token0: formatEvmAddress(row.token0),
    token1: formatEvmAddress(row.token1),
    is_token1: row.is_token1,
  };
}

export const ListEvmOwnerLimitOrders = defineRoute(
  createRoute({
    method: "get",
    path: "/limit-orders/evm/{chainId}/owners/{owner}",
    tags: ["Limit Orders"],
    summary: "List EVM limit order keys by owner",
    description:
      "Returns all distinct (id, manager, book, token0, token1, is_token1) order keys ever set under LimitOrdersManager NFTs currently owned by the address on the chain",
    operationId: "get_ListEvmOwnerLimitOrders",
    request: {
      params: z.object({
        chainId: ChainIdType.describe("EVM chain ID"),
        owner: EvmAddressParamType.describe("Current NFT owner address"),
      }),
      query: z.object({
        manager: EvmAddressParamType.optional().describe(
          "Optional LimitOrdersManager NFT contract address filter",
        ),
      }),
    },
    responses: {
      200: jsonResponse(
        "Distinct limit order keys for NFTs currently owned by the address",
        ListEvmOwnerLimitOrdersResponseSchema,
      ),
      ...errorResponses,
    },
  }),
  async (c) => {
    const { chainId, owner } = c.req.valid("param");
    const { manager } = c.req.valid("query");
    const queries = await createQueries(c.env);

    const rows = await queries.getEvmOwnerLimitOrderKeys({
      chainId,
      owner: BigInt(owner),
      manager: manager === undefined ? null : BigInt(manager),
    });

    const response = {
      orders: rows.map(formatEvmOwnerLimitOrderKey),
    } satisfies z.infer<typeof ListEvmOwnerLimitOrdersResponseSchema>;

    return c.json(response, 200, {
      "cache-control": "no-cache",
    });
  },
);

export const GetLimitOrderNftMetadata = defineRoute(
  createRoute({
    method: "get",
    path: "/limit-orders/{chainId}/{nftAddress}/{id}",
    tags: ["Limit Orders"],
    summary: "Get limit order NFT metadata",
    description:
      "Returns the ERC721 metadata for the given EVM LimitOrdersManager token ID",
    operationId: "get_GetLimitOrderNftMetadata",
    request: {
      params: EvmLimitOrderNftParamsSchema,
    },
    responses: {
      200: jsonResponse(
        "The NFT metadata for the given limit order token ID",
        NFTMetadataSchema,
      ),
      ...notFoundResponse,
      ...errorResponses,
    },
  }),
  async (c) => {
    const {
      id: idStr,
      chainId: chainIdParam,
      nftAddress,
    } = c.req.valid("param");
    const id = BigInt(idStr);
    const chainId = BigInt(chainIdParam);
    const nftAddressBigInt = BigInt(nftAddress);

    const queries = await createQueries(c.env);
    const row = await queries.getEvmLimitOrderNftMetadata(
      id,
      nftAddressBigInt,
      chainId,
    );

    if (row === null) {
      throw new StatusError(404, `Token ID ${id.toString()} not found`);
    }

    const [sellToken, buyToken] = await loadOrderSideTokens(
      queries,
      chainId,
      row,
    );

    const origin = new URL(c.req.url).origin;
    const image = `${origin}/limit-orders/${chainId.toString()}/${nftAddress}/${id.toString()}/image.svg`;

    const response = buildEvmLimitOrderNftMetadata({
      id,
      chainId,
      nftAddress: nftAddressBigInt,
      image,
      row,
      sellToken,
      buyToken,
    }) satisfies NFTMetadata;

    return c.json(response, 200, {
      "cache-control": EVM_LIMIT_ORDER_NFT_CACHE_CONTROL,
    });
  },
);

export const GetLimitOrderNftImage = defineRoute(
  createRoute({
    method: "get",
    path: "/limit-orders/{chainId}/{nftAddress}/{id}/image.svg",
    tags: ["Limit Orders"],
    summary: "Get limit order NFT image",
    description:
      "Returns the generated SVG art for the given EVM LimitOrdersManager token ID",
    operationId: "get_GetLimitOrderNftImage",
    request: {
      params: EvmLimitOrderNftParamsSchema,
    },
    responses: {
      200: {
        description: "The limit order NFT SVG image",
      },
      ...notFoundResponse,
      ...errorResponses,
    },
  }),
  async (c) => {
    const {
      id: idStr,
      chainId: chainIdParam,
      nftAddress,
    } = c.req.valid("param");
    const id = BigInt(idStr);
    const chainId = BigInt(chainIdParam);

    const queries = await createQueries(c.env);
    const row = await queries.getEvmLimitOrderNftMetadata(
      id,
      BigInt(nftAddress),
      chainId,
    );

    if (row === null) {
      throw new StatusError(404, `Token ID ${id.toString()} not found`);
    }

    const svgString = await renderEvmLimitOrderNftSvg({
      id,
      chainId,
      queries,
      row,
    });

    return c.body(svgString, 200, {
      "content-type": "image/svg+xml",
      "cache-control": EVM_LIMIT_ORDER_NFT_CACHE_CONTROL,
    });
  },
);
