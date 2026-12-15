import { createRoute, z } from "@hono/zod-openapi";
import { jsonResponse, queryArray } from "../../shared/openapi";
import { defineRoute } from "../../shared/context";
import {
  errorResponses,
  notFoundResponse,
  StatusError,
} from "../../shared/errors";
import {
  AddressType,
  ChainIdType,
  VisibilityPriorityType,
} from "../../shared/validation/address";
import { createQueries, Queries, RawErc20TokenRow } from "../../queries";
import toHex from "../../shared/toHex";
import { formatUiMultiplier } from "../../shared/displayScale";

const BridgeInfoType = z.object({
  bridge_address: z
    .string()
    .describe("Token address for the destination chain"),
  relationship: z
    .enum(["canonical_bridge", "native_issuer", "interoperability", "unknown"])
    .nullable()
    .describe(
      "How the destination token relates to this one: a copy minted by the canonical bridge, a deployment by the issuer itself, a version issued through an interoperability protocol such as LayerZero, or unknown. Null when not yet recorded",
    ),
  bridge_name: z
    .string()
    .nullable()
    .describe("Bridge, issuer or interoperability protocol, when known"),
  source_name: z
    .string()
    .nullable()
    .describe("Source the link was taken from. Null when not yet recorded"),
  source_url: z
    .string()
    .nullable()
    .describe("Location of that source. Null when not yet recorded"),
  inferred_reverse: z
    .boolean()
    .nullable()
    .describe(
      "True when this direction was mirrored from a one-way link in the source rather than read from it. Null when not yet recorded",
    ),
});
type BridgeInfo = z.infer<typeof BridgeInfoType>;

// Known origin tags, in the order they are emitted.
export const TOKEN_TAGS = ["launchy", "qubyt"] as const;
export type TokenTag = (typeof TOKEN_TAGS)[number];

export const TokenType = z
  .object({
    chain_id: z.string(),
    name: z.string().describe("Name of the token").min(1).max(100),
    symbol: z
      .string()
      .min(1)
      .max(65)
      .describe(
        "Token symbol, or the raw hex word for an unrenderable Launchy symbol",
      ),
    decimals: z
      .number()
      .describe("The number of decimals used for display of token balances")
      .min(0)
      .max(78)
      .int(),
    multiplier: z
      .string()
      .regex(/^\d+(\.\d+)?$/)
      .describe(
        "Display scale applied next to decimals, as an exact decimal string: one token (10^decimals raw units) is shown as this many units. Read from the token contract's uiMultiplier(), with a scheduled change applied from its effectiveAt(), such as a stock token's split ratio and compounded dividends. Amounts, prices and supplies elsewhere in the API stay per raw token: multiply an amount by it and divide a price by it to show them. \"1\" for tokens without one.",
      )
      .openapi({ example: "1" }),
    address: z
      .string()
      .describe("The address of the token for the specified chain"),
    visibility_priority: z
      .number()
      .describe(
        "How much this token should be surfaced relative to other tokens (higher is better)",
      )
      .int(),
    sort_order: z
      .number()
      .describe(
        "How much the token should prefer to be the numerator when displayed in prices (higher is more numerator-like)",
      )
      .int(),
    total_supply: z.nullable(
      z
        .number()
        .openapi({
          description:
            "The total supply of the token in units of 10^decimals raw units, before the multiplier",
        })
        .int()
        .gte(0),
    ),
    logo_url: z.url().nullable().optional(),
    tags: z
      .array(z.enum(TOKEN_TAGS))
      .optional()
      .describe(
        "Launch origin (launchy: canonical Launchy factory; qubyt: Qubyt launchpad, from the token list), not verification or visibility. Omitted when no origin is known.",
      ),
    usd_price: z.nullable(
      z
        .number()
        .describe(
          "The USD price for one unit of the token (10^decimals raw units), before the multiplier",
        )
        .gte(0),
    ),
    bridgeInfos: z.nullable(
      z.record(z.string().describe("Destination chain ID"), BridgeInfoType),
    ),
  })
  .required({
    chain_id: true,
    address: true,
    name: true,
    symbol: true,
    decimals: true,
    multiplier: true,
    visibility_priority: true,
    sort_order: true,
    total_supply: true,
    usd_price: true,
    bridgeInfos: true,
  });

export type TokenInfo = z.infer<typeof TokenType>;
const TokenListResponseType = z
  .array(TokenType)
  .openapi({ description: "Array of tokens" });
type TokenListResponse = z.infer<typeof TokenListResponseType>;
const ListTokensResponseType = TokenListResponseType.or(
  z.array(TokenType.omit({ usd_price: true })),
).openapi({ description: "Array of tokens" });

type RawBridgeInfoMap = NonNullable<RawErc20TokenRow["bridge_infos"]>;

function formatBridgeInfos(
  bridgeInfos: RawBridgeInfoMap | null | undefined,
): Record<string, BridgeInfo> | null {
  if (!bridgeInfos) {
    return null;
  }

  const result: Record<string, BridgeInfo> = {};

  for (const chainId in bridgeInfos) {
    const info = bridgeInfos[chainId];

    result[BigInt(chainId).toString()] = {
      bridge_address: toHex(BigInt(info.bridge_address), 20),
      relationship: info.relationship ?? null,
      bridge_name: info.bridge_name ?? null,
      source_name: info.source_name ?? null,
      source_url: info.source_url ?? null,
      inferred_reverse: info.inferred_reverse ?? null,
    };
  }

  return result;
}

// launchy comes only from the indexer-owned launchy_origin flag; list_tags
// may add other known origins but can never assert launchy.
export function tokenTags(
  row: Pick<RawErc20TokenRow, "launchy" | "list_tags">,
): TokenTag[] {
  const listed = new Set(row.list_tags ?? []);
  return TOKEN_TAGS.filter((tag) =>
    tag === "launchy" ? row.launchy === true : listed.has(tag),
  );
}

function buildTokenInfo(row: RawErc20TokenRow): TokenInfo {
  const decimals = Number(row.token_decimals);
  const tags = tokenTags(row);

  return {
    ...(tags.length > 0 ? { tags } : {}),
    chain_id: toHex(row.chain_id),
    name: row.token_name,
    symbol: row.token_symbol,
    decimals,
    multiplier: formatUiMultiplier(row.ui_multiplier),
    address: toHex(BigInt(row.token_address), 20),
    sort_order: row.sort_order,
    visibility_priority: row.visibility_priority,
    logo_url: row.logo_url,
    total_supply:
      row.total_supply !== null
        ? Number(row.total_supply) / Math.pow(10, decimals)
        : null,
    usd_price: row.usd_price !== null ? Number(row.usd_price) : null,
    bridgeInfos: formatBridgeInfos(row.bridge_infos),
  };
}

export async function getTokenByAddress(
  queries: Queries,
  chainId: bigint,
  address: string | bigint,
  includeLaunchy = false,
): Promise<TokenInfo | null> {
  const row = await queries.getErc20TokenByAddress({
    chainId,
    tokenAddress: BigInt(address),
    ...(includeLaunchy ? { includeLaunchy } : {}),
  });

  return row ? buildTokenInfo(row) : null;
}

const ADDRESS_REGEX = /^0x[a-fA-F0-9]+$/;
const DECIMAL_REGEX = /^\d+$/;
const TOKEN_ID_PARAM_REGEX = /^(?:\d+|0x[a-fA-F0-9]+):0x[a-fA-F0-9]+$/;

export async function getTokenByUserSpecifiedIdentifier(
  queries: Queries,
  chainId: bigint,
  identifier: string,
): Promise<TokenInfo | null> {
  const trimmed = identifier.trim();

  if (ADDRESS_REGEX.test(trimmed) || DECIMAL_REGEX.test(trimmed)) {
    return getTokenByAddress(queries, chainId, trimmed);
  }

  return null;
}

type TokenIdFilter = {
  chainId: bigint;
  tokenAddress: bigint;
};

function parseTokenIdParam(value: string): TokenIdFilter {
  const trimmed = value.trim();

  if (!TOKEN_ID_PARAM_REGEX.test(trimmed)) {
    throw new StatusError(400, `Invalid id parameter: "${value}"`);
  }

  const [chainIdPart, tokenAddressPart] = trimmed.split(":");

  let chainId: bigint;
  try {
    chainId = ChainIdType.parse(chainIdPart);
  } catch {
    throw new StatusError(400, `Invalid chain ID in id parameter: "${value}"`);
  }

  let tokenAddress: bigint;
  try {
    tokenAddress = BigInt(tokenAddressPart);
  } catch {
    throw new StatusError(
      400,
      `Invalid token address in id parameter: "${value}"`,
    );
  }

  return { chainId, tokenAddress };
}

function buildTokenIdentifierKey(chainId: bigint, tokenAddress: bigint) {
  return `${chainId.toString()}:${tokenAddress.toString()}`;
}

const TokenIdListRequestSchema = z
  .object({
    ids: z
      .array(
        z
          .string()
          .describe(
            "Token identifier formatted as chain_id:token_address where chain_id may be decimal or 0x-prefixed hexadecimal",
          )
          .regex(TOKEN_ID_PARAM_REGEX, {
            message:
              "Token identifiers must use chain_id:token_address with a decimal or 0x-prefixed chain ID and 0x-prefixed token address",
          }),
      )
      .min(1)
      .max(1000),
  })
  .openapi({
    required: ["ids"],
    description: "Batch token lookup request payload",
    example: {
      ids: [
        "1:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
        "0x1:0xdac17f958d2ee523a2206206994597c13d831ec7",
      ],
    },
  });

const IncludePricesType = z
  .enum(["true", "false"])
  .default("true")
  .transform((value) => value === "true");

// max-age stays within the indexer's 5 minute UI multiplier refresh.
const PRICE_FREE_TOKEN_LIST_CACHE_CONTROL =
  "public, max-age=300, stale-while-revalidate=3600";

function parseAfterToken(afterToken: string | undefined) {
  if (afterToken === undefined) return null;
  const [chainId, address] = afterToken.split(":");
  return chainId && address
    ? { chainId: BigInt(chainId), address: BigInt(address) }
    : null;
}

export const ListTokens = defineRoute(
  createRoute({
    method: "get",
    path: "/tokens",
    tags: ["Meta"],
    summary: "List tokens",
    description: "Get a list of tokens for the given chain ID",
    operationId: "get_ListTokens",
    request: {
      query: z.object({
        chainId: ChainIdType.optional(),
        // Postgres rejects NUL in text, and no symbol has control characters.
        search: z
          .string()
          .describe("Token symbol search")
          .min(1)
          .max(32)
          .regex(
            /^[^\u0000-\u001f\u007f-\u009f]*$/,
            "Must not contain control characters",
          )
          .optional(),
        pageSize: z.coerce.number().int().min(1).max(10_000).default(1000),
        afterToken: z
          .string()
          .regex(TOKEN_ID_PARAM_REGEX)
          .optional()
          .describe(
            "The :-concatenated chain ID and token address for pagination",
          )
          .openapi({ example: "1:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" }),
        minVisibilityPriority: VisibilityPriorityType.default(0),
        includePrices: IncludePricesType.optional().describe(
          "Set to false to omit usd_price from every row. The price-free list only changes when token metadata does, so it is cached for longer; pair it with /tokens/prices to keep prices fresh.",
        ),
      }),
    },
    responses: {
      200: jsonResponse("List of tokens", ListTokensResponseType),
      ...errorResponses,
    },
  }),
  async (c) => {
    const {
      includePrices = true,
      search,
      afterToken,
      ...filters
    } = c.req.valid("query");
    const trimmedSearch = search?.trim();

    const queries = await createQueries(c.env);
    const rows = await queries.listErc20Tokens({
      ...filters,
      afterToken: parseAfterToken(afterToken),
      search: trimmedSearch === "" ? undefined : trimmedSearch,
    });

    if (!includePrices) {
      const response = rows.map((row) => {
        const { usd_price, ...token } = buildTokenInfo(row);
        return token;
      }) satisfies Omit<TokenInfo, "usd_price">[];

      return c.json(response, 200, {
        "cache-control": PRICE_FREE_TOKEN_LIST_CACHE_CONTROL,
      });
    }

    const response = rows.map(buildTokenInfo) satisfies TokenListResponse;

    return c.json(response, 200, {
      "cache-control": `public, max-age=60`,
    });
  },
);

const TokenUsdPricesResponseType = z
  .record(
    z.string().describe("Token address, formatted as in the token list"),
    z.number().describe("The USD price for one unit of the token").gte(0),
  )
  .openapi({
    description: "USD price by token address, for priced tokens only",
    example: {
      "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": 0.9999,
    },
  });
type TokenUsdPricesResponse = z.infer<typeof TokenUsdPricesResponseType>;

export const ListTokenUsdPrices = defineRoute(
  createRoute({
    method: "get",
    path: "/tokens/prices",
    tags: ["Meta"],
    summary: "List token USD prices",
    description:
      "The usd_price of every priced token on a chain, keyed by address. Poll this instead of the token list when only prices need to stay fresh; tokens without a price are omitted.",
    operationId: "get_ListTokenUsdPrices",
    request: {
      query: z.object({
        chainId: ChainIdType,
        minVisibilityPriority: VisibilityPriorityType.default(0),
      }),
    },
    responses: {
      200: jsonResponse(
        "USD prices by token address",
        TokenUsdPricesResponseType,
      ),
      ...errorResponses,
    },
  }),
  async (c) => {
    const { chainId, minVisibilityPriority } = c.req.valid("query");

    const queries = await createQueries(c.env);
    const rows = await queries.listErc20TokenUsdPrices({
      chainId,
      minVisibilityPriority,
    });

    const response: TokenUsdPricesResponse = {};
    for (const row of rows) {
      response[toHex(BigInt(row.token_address), 20)] = Number(row.usd_price);
    }

    return c.json(response, 200, {
      "cache-control": "public, max-age=30",
    });
  },
);

const MAX_PRICE_CHANGE_IDS = 100;

const TokenUsdPriceChangeType = z.object({
  chain_id: z.string(),
  address: z.string(),
  usd_price: z.number().describe("The latest USD price").gte(0),
  usd_price_24h_ago: z
    .number()
    .gte(0)
    .nullable()
    .describe(
      "The latest USD price observed at or before 24 hours ago, at most a few hours earlier. Null when there is none",
    ),
});

const TokenUsdPriceChangesResponseType = z
  .array(TokenUsdPriceChangeType)
  .openapi({
    description:
      "One entry per requested token that has a USD price, in request order",
  });
type TokenUsdPriceChangesResponse = z.infer<
  typeof TokenUsdPriceChangesResponseType
>;

export const BatchGetTokenUsdPriceChanges = defineRoute(
  createRoute({
    method: "get",
    path: "/tokens/price-changes",
    tags: ["Meta"],
    summary: "Batch token 24 hour USD price changes",
    description: `The latest USD price of each requested token and its price 24 hours ago, for showing a 24 hour change in token lists. Accepts up to ${MAX_PRICE_CHANGE_IDS} tokens.`,
    operationId: "get_BatchGetTokenUsdPriceChanges",
    request: {
      query: z.object({
        id: queryArray(
          z
            .string()
            .describe(
              "Token identifier formatted as chain_id:token_address where chain_id may be decimal or 0x-prefixed hexadecimal",
            )
            .regex(TOKEN_ID_PARAM_REGEX, {
              message:
                "Token identifiers must use chain_id:token_address with a decimal or 0x-prefixed chain ID and 0x-prefixed token address",
            }),
        )
          .describe(
            "Repeat the id parameter to fetch multiple tokens (e.g. ?id=1:0x...&id=0x1:0x...)",
          )
          .openapi({ example: "1:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" }),
      }),
    },
    responses: {
      200: jsonResponse(
        "Latest and 24 hour old USD prices",
        TokenUsdPriceChangesResponseType,
      ),
      ...errorResponses,
    },
  }),
  async (c) => {
    const { id: ids } = c.req.valid("query");

    if (ids.length === 0) {
      throw new StatusError(400, "At least one id parameter is required");
    }
    if (ids.length > MAX_PRICE_CHANGE_IDS) {
      throw new StatusError(
        400,
        `At most ${MAX_PRICE_CHANGE_IDS} id parameters are allowed`,
      );
    }

    const tokenIds = Array.from(
      new Map(
        ids
          .map(parseTokenIdParam)
          .map((tokenId) => [
            buildTokenIdentifierKey(tokenId.chainId, tokenId.tokenAddress),
            tokenId,
          ]),
      ).values(),
    );

    const queries = await createQueries(c.env);
    const rows = await queries.getErc20TokenUsdPriceChanges(tokenIds);
    const rowsByKey = new Map(
      rows.map((row) => [
        buildTokenIdentifierKey(
          BigInt(row.chain_id),
          BigInt(row.token_address),
        ),
        row,
      ]),
    );

    const response: TokenUsdPriceChangesResponse = tokenIds.flatMap(
      ({ chainId, tokenAddress }) => {
        const row = rowsByKey.get(
          buildTokenIdentifierKey(chainId, tokenAddress),
        );
        if (!row) return [];
        return [
          {
            chain_id: toHex(chainId),
            address: toHex(tokenAddress, 20),
            usd_price: Number(row.usd_price),
            usd_price_24h_ago:
              row.usd_price_24h_ago === null
                ? null
                : Number(row.usd_price_24h_ago),
          },
        ];
      },
    );

    return c.json(response, 200, {
      "cache-control": "public, max-age=60",
    });
  },
);

export const BatchGetTokens = defineRoute(
  createRoute({
    method: "get",
    path: "/tokens/batch",
    tags: ["Meta"],
    summary: "Batch tokens",
    description: "Fetch metadata for a specific set of tokens",
    operationId: "get_BatchGetTokens",
    request: {
      query: z.object({
        id: queryArray(
          z
            .string()
            .describe(
              "Token identifier formatted as chain_id:token_address where chain_id may be decimal or 0x-prefixed hexadecimal",
            )
            .regex(TOKEN_ID_PARAM_REGEX, {
              message:
                "Token identifiers must use chain_id:token_address with a decimal or 0x-prefixed chain ID and 0x-prefixed token address",
            }),
        )
          .describe(
            "Repeat the id parameter to fetch multiple tokens (e.g. ?id=1:0x...&id=0x1:0x...)",
          )
          .openapi({ example: "1:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" }),
      }),
    },
    responses: {
      200: jsonResponse("Tokens", TokenListResponseType),
      ...errorResponses,
    },
  }),
  async (c) => {
    const { id: ids } = c.req.valid("query");

    if (ids.length === 0) {
      throw new StatusError(400, "At least one id parameter is required");
    }

    const payload = TokenIdListRequestSchema.parse({ ids });

    const tokenIds = payload.ids.map(parseTokenIdParam);
    const queries = await createQueries(c.env);

    const uniqueTokenIds = Array.from(
      new Map(
        tokenIds.map((tokenId) => [
          buildTokenIdentifierKey(tokenId.chainId, tokenId.tokenAddress),
          tokenId,
        ]),
      ).values(),
    );

    const rows = await queries.getErc20TokensByIds(uniqueTokenIds, true);
    const tokensByKey = new Map(
      rows.map((row) => [
        buildTokenIdentifierKey(row.chain_id, BigInt(row.token_address)),
        buildTokenInfo(row),
      ]),
    );

    const tokens = tokenIds
      .map((tokenId) =>
        tokensByKey.get(
          buildTokenIdentifierKey(tokenId.chainId, tokenId.tokenAddress),
        ),
      )
      .filter((token): token is TokenInfo => token !== undefined);

    const response = tokens satisfies TokenListResponse;

    return c.json(response, 200, {
      "cache-control": `public, max-age=60`,
    });
  },
);

export const GetToken = defineRoute(
  createRoute({
    method: "get",
    path: "/tokens/{chainId}/{tokenAddress}",
    tags: ["Meta"],
    summary: "Get token",
    description: "Returns metadata for a specific token on the given chain",
    operationId: "get_GetToken",
    request: {
      params: z.object({
        chainId: ChainIdType,
        tokenAddress: AddressType,
      }),
    },
    responses: {
      200: jsonResponse("Token information", TokenType),
      ...notFoundResponse,
      ...errorResponses,
    },
  }),
  async (c) => {
    const { chainId, tokenAddress } = c.req.valid("param");
    const queries = await createQueries(c.env);

    const token = await getTokenByAddress(queries, chainId, tokenAddress, true);

    if (!token) {
      throw new StatusError(404, "Token not found");
    }

    const response = token satisfies TokenInfo;
    // No longer than the indexer's UI multiplier refresh (5 minutes), so a
    // multiplier change shows up within one refresh of it being read.
    return c.json(response, 200, {
      "cache-control": "public, max-age=300",
    });
  },
);
