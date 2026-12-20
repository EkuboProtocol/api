import { ContractCase, QueryResult, stubQuery, stubTokens } from "../harness";
import {
  LOGO,
  OWNER,
  pairTokens,
  tokenRow,
  USDC_DECIMAL,
  WETH_DECIMAL,
} from "../fixtures";

type LimitOrderRow = QueryResult<"getLimitOrdersByAddress">["rows"][number];

const EVM_MANAGER_CHECKSUMMED = "0xDd44796a7334Fac01130da54EB436f840f40Ec25";
const EVM_BOOK_DECIMAL = BigInt(
  "0x4595274bb18aaa81fefcf9e4dbcb018dd0d4b05a",
).toString();
const EVM_MANAGER_DECIMAL = BigInt(EVM_MANAGER_CHECKSUMMED).toString();
const EVM_UINT256_TOKEN_ID =
  "98765432109876543210987654321098765432109876543210987654321098765432109876543";
const LEADING_ZERO_TOKEN_DECIMAL = "1";
const TX_HASH_DECIMAL = BigInt(
  "0x5c504ed432cb51138bcf09aa5e8a410dd4a1e204ef84bfed1be16dfba1b22060",
).toString();

const evmNftRow: NonNullable<QueryResult<"getEvmLimitOrderNftMetadata">> = {
  minted_tx_hash: TX_HASH_DECIMAL,
  minted_timestamp: new Date("2026-12-19T12:00:00.000Z"),
  book: EVM_BOOK_DECIMAL,
  token0: USDC_DECIMAL,
  token1: WETH_DECIMAL,
  is_token1: true,
  level: 200296,
  size: "1500000000000000000",
  removed: "0",
  filled: "0",
  last_tx_hash: TX_HASH_DECIMAL,
};

const evmTokens = [
  ...pairTokens,
  tokenRow({
    token_address: LEADING_ZERO_TOKEN_DECIMAL,
    token_symbol: "ETH0",
    token_name: "Leading Zero Token",
    token_decimals: 18,
    logo_url: LOGO,
    sort_order: 1,
  }),
];

const limitOrderRow = (
  overrides: Partial<LimitOrderRow> = {},
): LimitOrderRow => ({
  chain_id: 1n,
  token_id: "9",
  token0: USDC_DECIMAL,
  token1: WETH_DECIMAL,
  tick: 19800064,
  liquidity: "123456789",
  amount: "1000000000",
  token0_amount_withdrawn: null,
  token1_amount_withdrawn: null,
  total_count: 3,
  ...overrides,
});

export const limitCases: ContractCase[] = [
  {
    operation: "/limit-orders/orders/{address}",
    request: `/limit-orders/orders/${OWNER}?chainId=1&pageSize=10`,
    stub: () =>
      stubQuery("getLimitOrdersByAddress", {
        rows: [
          limitOrderRow(),
          limitOrderRow({ tick: 19800320, amount: "2000000000" }),
          limitOrderRow({
            token_id: "8",
            tick: 19800192,
            token0_amount_withdrawn: "2500000000",
            token1_amount_withdrawn: "0",
          }),
        ],
        totalCount: 3,
      }),
  },
  {
    operation: "/limit-orders/evm/{chainId}/owners/{owner}",
    request: `/limit-orders/evm/1/owners/${OWNER}?manager=${EVM_MANAGER_CHECKSUMMED}`,
    stub: () =>
      stubQuery("getEvmOwnerLimitOrderKeys", [
        {
          id: EVM_UINT256_TOKEN_ID,
          manager: EVM_MANAGER_DECIMAL,
          book: EVM_BOOK_DECIMAL,
          token0: "0",
          token1: LEADING_ZERO_TOKEN_DECIMAL,
          is_token1: false,
        },
        {
          id: EVM_UINT256_TOKEN_ID,
          manager: EVM_MANAGER_DECIMAL,
          book: EVM_BOOK_DECIMAL,
          token0: LEADING_ZERO_TOKEN_DECIMAL,
          token1: WETH_DECIMAL,
          is_token1: true,
        },
      ]),
  },
  {
    operation: "/limit-orders/{chainId}/{nftAddress}/{id}",
    request: `/limit-orders/1/${EVM_MANAGER_CHECKSUMMED}/${EVM_UINT256_TOKEN_ID}`,
    stub: () => {
      stubQuery("getEvmLimitOrderNftMetadata", evmNftRow);
      stubTokens(evmTokens);
    },
  },
  {
    operation: "/limit-orders/{chainId}/{nftAddress}/{id}",
    name: "/limit-orders/{chainId}/{nftAddress}/{id} (closed order, unknown tokens)",
    request: `/limit-orders/1/${EVM_MANAGER_CHECKSUMMED}/42`,
    stub: () => {
      stubQuery("getEvmLimitOrderNftMetadata", {
        ...evmNftRow,
        token0: "0",
        size: "0",
        removed: "1500000000000000000",
        minted_timestamp: null,
      });
      stubTokens([]);
    },
  },
  {
    operation: "/limit-orders/{chainId}/{nftAddress}/{id}/image.svg",
    request: `/limit-orders/1/${EVM_MANAGER_CHECKSUMMED}/${EVM_UINT256_TOKEN_ID}/image.svg`,
    contentType: "image/svg+xml",
    stub: () => {
      stubQuery("getEvmLimitOrderNftMetadata", evmNftRow);
      stubTokens(evmTokens);
    },
  },
];
