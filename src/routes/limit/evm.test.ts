import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  fetchRoute,
  stubAllQueriesToThrow,
  stubQuery,
  stubTokens,
} from "../../contract/harness";
import { LOGO, OWNER, tokenRow } from "../../contract/fixtures";
import type { EvmLimitOrderNftRow } from "../../queries";
import type { TokenInfo } from "../meta/tokens";
import {
  buildEvmLimitOrderDisplay,
  buildEvmLimitOrderNftMetadata,
  EVM_LIMIT_ORDER_NFT_CACHE_CONTROL,
  formatEvmAddress,
} from "./evm";

const MANAGER = "0xDd44796a7334Fac01130da54EB436f840f40Ec25";
const BOOK_DECIMAL = BigInt(
  "0x4595274bb18aaa81fefcf9e4dbcb018dd0d4b05a",
).toString();
const TX_HASH_DECIMAL = BigInt(
  "0x5c504ed432cb51138bcf09aa5e8a410dd4a1e204ef84bfed1be16dfba1b22060",
).toString();
const ID_77_DIGITS =
  98765432109876543210987654321098765432109876543210987654321098765432109876543n;

const makeTokenInfo = (overrides: Partial<TokenInfo>): TokenInfo => ({
  chain_id: "0x1",
  name: "Token",
  symbol: "TKN",
  decimals: 18,
  multiplier: "1",
  address: "0x0000000000000000000000000000000000000000",
  visibility_priority: 1,
  sort_order: 1,
  total_supply: null,
  logo_url: LOGO,
  usd_price: null,
  bridgeInfos: null,
  ...overrides,
});

const ethToken = makeTokenInfo({
  name: "Ether",
  symbol: "ETH",
  decimals: 18,
  sort_order: 1,
  address: "0x0000000000000000000000000000000000000000",
});

const USDC_ADDRESS = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as const;

const usdcToken = makeTokenInfo({
  name: "USD Coin",
  symbol: "USDC",
  decimals: 6,
  sort_order: 2,
  address: USDC_ADDRESS,
});

const wethToken = makeTokenInfo({
  name: "Wrapped Ether",
  symbol: "WETH",
  decimals: 18,
  sort_order: 1,
  address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
});

const sampleRow = (
  overrides: Partial<EvmLimitOrderNftRow> = {},
): EvmLimitOrderNftRow => ({
  minted_tx_hash: TX_HASH_DECIMAL,
  minted_timestamp: new Date("2026-12-19T12:00:00.000Z"),
  book: BOOK_DECIMAL,
  token0: "0",
  token1: BigInt(usdcToken.address).toString(),
  is_token1: false,
  level: -200296,
  size: "1500000000000000000",
  removed: "0",
  filled: "0",
  last_tx_hash: TX_HASH_DECIMAL,
  ...overrides,
});

describe("formatEvmAddress", () => {
  test("zero-pads native ETH and leading-zero addresses to 40 lowercase hex chars", () => {
    expect(formatEvmAddress("0")).toBe(
      "0x0000000000000000000000000000000000000000",
    );
    expect(formatEvmAddress(1n)).toBe(
      "0x0000000000000000000000000000000000000001",
    );
    expect(formatEvmAddress(BigInt(MANAGER))).toBe(
      "0xdd44796a7334fac01130da54eb436f840f40ec25",
    );
  });

  test("rejects values outside uint160", () => {
    expect(() => formatEvmAddress(-1n)).toThrow("uint160");
    expect(() => formatEvmAddress(1n << 160n)).toThrow("uint160");
  });
});

describe("buildEvmLimitOrderDisplay and metadata", () => {
  test("renders ~2,000 USDC/ETH for both ask and bid when ETH is token0 and USDC is token1", () => {
    const ask = buildEvmLimitOrderDisplay(
      sampleRow({ is_token1: false, level: -200296 }),
      ethToken,
      usdcToken,
    );
    expect(ask.tick).toBe(-20029600);
    expect(ask.sellTokenAddress).toBe(
      "0x0000000000000000000000000000000000000000",
    );
    expect(ask.buyTokenAddress).toBe(USDC_ADDRESS);
    expect(ask.formattedSellAmount).toBe("1.5 ETH");
    expect(ask.formattedLimitPrice).toBe("2,001.06 USDC / ETH");

    const bid = buildEvmLimitOrderDisplay(
      sampleRow({
        is_token1: true,
        level: -200296,
        size: "3000000000",
      }),
      usdcToken,
      ethToken,
    );
    expect(bid.sellTokenAddress).toBe(USDC_ADDRESS);
    expect(bid.buyTokenAddress).toBe(
      "0x0000000000000000000000000000000000000000",
    );
    expect(bid.formattedSellAmount).toBe("3,000 USDC");
    expect(bid.formattedLimitPrice).toBe("2,001.06 USDC / ETH");
  });

  test("renders ~2,000 USDC/WETH for both ask and bid when USDC is token0 and WETH is token1", () => {
    const pair = {
      token0: BigInt(usdcToken.address).toString(),
      token1: BigInt(wethToken.address).toString(),
      level: 200296,
    };

    const sellUsdc = buildEvmLimitOrderDisplay(
      sampleRow({ ...pair, is_token1: false, size: "2000000000" }),
      usdcToken,
      wethToken,
    );
    expect(sellUsdc.formattedSellAmount).toBe("2,000 USDC");
    expect(sellUsdc.formattedLimitPrice).toBe("2,001.06 USDC / WETH");

    const sellWeth = buildEvmLimitOrderDisplay(
      sampleRow({ ...pair, is_token1: true, size: "1000000000000000000" }),
      wethToken,
      usdcToken,
    );
    expect(sellWeth.formattedSellAmount).toBe("1 WETH");
    expect(sellWeth.formattedLimitPrice).toBe("2,001.06 USDC / WETH");
  });

  test("applies token UI multiplier to sell amount and limit price", () => {
    const splitStock = makeTokenInfo({
      name: "Split Stock",
      symbol: "STK",
      decimals: 18,
      multiplier: "2",
      sort_order: 1,
      address: "0x0000000000000000000000000000000000000001",
    });
    // 1 raw STK (1e18) = 100 USDC (1e8) => raw ratio = 1e-10 => level = -230258
    const display = buildEvmLimitOrderDisplay(
      sampleRow({
        token0: "1",
        token1: BigInt(usdcToken.address).toString(),
        is_token1: false,
        level: -230258,
        size: "1000000000000000000",
      }),
      splitStock,
      usdcToken,
    );
    expect(display.formattedSellAmount).toBe("2 STK");
    expect(display.formattedLimitPrice).toBe("50.0031 USDC / STK");
  });

  test("preserves exact 77-digit uint256 token_id and marks closed orders", () => {
    const metadata = buildEvmLimitOrderNftMetadata({
      id: ID_77_DIGITS,
      chainId: 1n,
      nftAddress: BigInt(MANAGER),
      image: `https://prod-api.ekubo.org/limit-orders/1/${MANAGER}/${ID_77_DIGITS.toString()}/image.svg`,
      row: sampleRow({ size: "0", removed: "1500000000000000000" }),
      sellToken: ethToken,
      buyToken: usdcToken,
    });
    const byTrait = new Map(
      metadata.attributes.map((attr) => [attr.trait_type, attr.value]),
    );
    expect(byTrait.get("token_id")).toBe(ID_77_DIGITS.toString());
    expect(byTrait.get("status")).toBe("closed");
    expect(byTrait.get("sell_amount")).toBe("0");
    expect(byTrait.get("sell_token")).toBe(
      "0x0000000000000000000000000000000000000000",
    );
    expect(byTrait.get("manager")).toBe(
      "0xdd44796a7334fac01130da54eb436f840f40ec25",
    );
  });
});

describe("EVM limit order HTTP routes", () => {
  beforeEach(stubAllQueriesToThrow);
  afterEach(() => mock.restore());

  test("returns mutable cache headers on metadata and SVG routes and 404 when missing", async () => {
    stubQuery("getEvmLimitOrderNftMetadata", sampleRow());
    stubTokens([
      tokenRow({
        token_address: "0",
        token_symbol: "ETH",
        token_name: "Ether",
        token_decimals: 18,
        sort_order: 1,
      }),
      tokenRow({
        token_address: BigInt(usdcToken.address).toString(),
        token_symbol: "USDC",
        token_name: "USD Coin",
        token_decimals: 6,
        sort_order: 2,
      }),
    ]);

    const metaRes = await fetchRoute(
      `/limit-orders/1/${MANAGER}/${ID_77_DIGITS.toString()}`,
    );
    expect(metaRes.status).toBe(200);
    expect(metaRes.headers.get("cache-control")).toBe(
      EVM_LIMIT_ORDER_NFT_CACHE_CONTROL,
    );
    expect(metaRes.headers.get("cache-control")).not.toContain("immutable");

    const svgRes = await fetchRoute(
      `/limit-orders/1/${MANAGER}/${ID_77_DIGITS.toString()}/image.svg`,
    );
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("cache-control")).toBe(
      EVM_LIMIT_ORDER_NFT_CACHE_CONTROL,
    );
    expect(svgRes.headers.get("cache-control")).not.toContain("immutable");
    const svg = await svgRes.text();
    expect(svg).toContain("Buy USDC with ETH");
    expect(svg).toContain("1.5 ETH");

    stubQuery("getEvmLimitOrderNftMetadata", null);
    const missingMeta = await fetchRoute(`/limit-orders/1/${MANAGER}/999`);
    expect(missingMeta.status).toBe(404);
    const missingSvg = await fetchRoute(
      `/limit-orders/1/${MANAGER}/999/image.svg`,
    );
    expect(missingSvg.status).toBe(404);
  });

  test("rejects out-of-range uint256 token IDs and uint160 EVM addresses with 400", async () => {
    const overflowUint256 = (1n << 256n).toString();
    const overflowAddress = `0x1${"0".repeat(40)}`;

    expect(
      (await fetchRoute(`/limit-orders/1/${MANAGER}/${overflowUint256}`))
        .status,
    ).toBe(400);
    expect(
      (await fetchRoute(`/limit-orders/1/${overflowAddress}/1`)).status,
    ).toBe(400);
    expect(
      (await fetchRoute(`/limit-orders/evm/1/owners/${overflowAddress}`))
        .status,
    ).toBe(400);
    expect(
      (
        await fetchRoute(
          `/limit-orders/evm/1/owners/${OWNER}?manager=${overflowAddress}`,
        )
      ).status,
    ).toBe(400);
  });
});
