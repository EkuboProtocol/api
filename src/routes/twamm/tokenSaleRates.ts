import { createRoute, z } from "@hono/zod-openapi";
import { createQueries } from "../../queries";
import { defineRoute } from "../../shared/context";
import { errorResponses } from "../../shared/errors";
import { jsonResponse } from "../../shared/openapi";
import toHex from "../../shared/toHex";
import {
  AddressType,
  ChainIdType,
  HexStringType,
} from "../../shared/validation/address";
import { SaleRateDelta } from "./getTwammPoolState";

const TokenSaleRatesResponseType = z.object({
  pairs: z.array(
    z.object({
      token0: HexStringType,
      token1: HexStringType,
      saleRateDeltas: z.array(SaleRateDelta),
    }),
  ),
});

type PairSaleRates = z.infer<
  typeof TokenSaleRatesResponseType
>["pairs"][number];

export const GetTokenSaleRates = defineRoute(
  createRoute({
    method: "get",
    path: "/twap/token/{chainId}/{token}",
    tags: ["TWAP"],
    summary: "Get TWAP pairs of a token",
    description:
      "Returns the current sale rates and future order expirations of every TWAMM pair that includes the token, as `/twap/pair` does for one pair. Pairs without orders are left out",
    operationId: "get_GetTokenSaleRates",
    request: {
      params: z.object({
        chainId: ChainIdType,
        token: AddressType.openapi({ example: "0x0" }),
      }),
    },
    responses: {
      200: jsonResponse(
        "The current state of each TWAMM pair of the token",
        TokenSaleRatesResponseType,
      ),
      ...errorResponses,
    },
  }),
  async (c) => {
    const { chainId, token } = c.req.valid("param");
    const queries = await createQueries(c.env);
    const rows = await queries.getTokenSaleRateDeltas({
      chainId,
      token: BigInt(token),
    });

    const pairs: PairSaleRates[] = [];
    // The rows are ordered by pair, then time.
    for (const row of rows) {
      const token0 = toHex(row.token0);
      const token1 = toHex(row.token1);
      let pair = pairs.at(-1);
      if (pair?.token0 !== token0 || pair.token1 !== token1) {
        pair = { token0, token1, saleRateDeltas: [] };
        pairs.push(pair);
      }
      pair.saleRateDeltas.push({
        time: row.time.getTime() / 1000,
        token0SaleRateDelta: row.sale_rate_delta0,
        token1SaleRateDelta: row.sale_rate_delta1,
      });
    }

    return c.json({ pairs }, 200, {
      "cache-control": "public, max-age=600, must-revalidate",
    });
  },
);
