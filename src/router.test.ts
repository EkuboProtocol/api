import { describe, expect, spyOn, test } from "bun:test";
import { Env } from "./env";
import { tokenRow } from "./contract/fixtures";
import { Queries } from "./queries";
import { app, openApiDocument } from "./router";

const fetchPath = (path: string) =>
  app.fetch(new Request(`http://localhost${path}`), {} as Env);

describe("Hono app integration", () => {
  test("registers every API route and its parameters", () => {
    const schema = openApiDocument();
    const paths = schema.paths as Record<string, Record<string, unknown>>;
    const operations = Object.values(paths).flatMap((path) =>
      Object.values(path).filter(
        (
          operation,
        ): operation is {
          parameters?: unknown[];
          responses: Record<string, { content?: Record<string, unknown> }>;
        } =>
          operation !== null &&
          typeof operation === "object" &&
          "responses" in operation,
      ),
    );

    expect(Object.keys(schema.paths ?? {})).toHaveLength(85);
    expect(operations).toHaveLength(85);
    expect(
      operations.reduce(
        (count, operation) => count + (operation.parameters?.length ?? 0),
        0,
      ),
    ).toBe(262);

    const getToken = operations.find(
      (operation) =>
        operation === paths["/tokens/{chainId}/{tokenAddress}"]?.get,
    );
    expect(
      getToken?.responses["200"].content?.["application/json"],
    ).toBeDefined();
    expect(
      getToken?.responses["404"].content?.["application/json"],
    ).toBeDefined();

    const getTokenPriceHistory = operations.find(
      (operation) =>
        operation ===
        paths["/tokens/{chainId}/{tokenAddress}/price-history"]?.get,
    );
    expect(
      getTokenPriceHistory?.responses["200"].content?.["application/json"],
    ).toBeDefined();
  });

  test("documents total and ve33 component fees in stats responses", () => {
    type JsonSchema = {
      properties?: Record<string, JsonSchema>;
      items?: JsonSchema;
      required?: string[];
    };
    type GetOperation = {
      responses: Record<
        string,
        { content?: Record<string, { schema?: JsonSchema }> }
      >;
    };

    const paths = openApiDocument().paths as Record<
      string,
      { get?: GetOperation }
    >;
    const responseSchema = (path: string) =>
      paths[path]?.get?.responses["200"].content?.["application/json"].schema;
    const requiredEntryFields = (path: string, property: string) =>
      responseSchema(path)?.properties?.[property].items?.required;

    const volumeFields = ["fees", "ve33_fees"];
    expect(
      requiredEntryFields("/overview/volume", "volumeByToken_24h"),
    ).toEqual(expect.arrayContaining(volumeFields));
    expect(
      requiredEntryFields(
        "/pair/{chainId}/{tokenA}/{tokenB}/volume",
        "volumeByTokenByDate",
      ),
    ).toEqual(expect.arrayContaining(volumeFields));

    const poolFeeFields = [
      "fees0_24h",
      "fees1_24h",
      "ve33_fees0_24h",
      "ve33_fees1_24h",
    ];
    expect(requiredEntryFields("/overview/pairs", "topPairs")).toEqual(
      expect.arrayContaining(poolFeeFields),
    );
    expect(
      requiredEntryFields("/overview/boosted-fees-pools", "pools"),
    ).toEqual(expect.arrayContaining(poolFeeFields));
    expect(
      requiredEntryFields(
        "/pair/{chainId}/{tokenA}/{tokenB}/pools",
        "topPools",
      ),
    ).toEqual(expect.arrayContaining(poolFeeFields));
    expect(requiredEntryFields("/ve33/{ve33Address}/pools", "data")).toEqual(
      expect.arrayContaining(poolFeeFields),
    );
    expect(requiredEntryFields("/ve33/{ve33Address}/pools", "data")).toEqual(
      expect.arrayContaining([
        "ve33_fees0_7d",
        "ve33_fees1_7d",
        "ve33_fees0_all",
        "ve33_fees1_all",
        "ve33_fees_since",
      ]),
    );

    expect(requiredEntryFields("/ve33/{ve33Address}/voters", "data")).toEqual(
      expect.arrayContaining(["voter", "total_vote_weight"]),
    );
    expect(responseSchema("/ve33/{ve33Address}/voters")?.required).toEqual(
      expect.arrayContaining(["data", "total_vote_weight", "pagination"]),
    );
  });

  test("validates requests before invoking route handlers", async () => {
    const response = await fetchPath("/tokens?pageSize=0");

    expect(response.status).toBe(400);
    expect((await response.json()) as unknown).toEqual({
      status: 400,
      error: "Invalid query: pageSize: Too small: expected number to be >=1",
    });

    const positionEventsResponse = await fetchPath(
      "/positions/1/events?limit=0",
    );

    expect(positionEventsResponse.status).toBe(400);

    const tokenPriceHistoryResponse = await fetchPath(
      "/tokens/1/0x1/price-history?interval=59",
    );

    expect(tokenPriceHistoryResponse.status).toBe(400);

    const invalidVotersPageResponse = await fetchPath(
      "/ve33/0x1/voters?chainId=1&page=2",
    );

    expect(invalidVotersPageResponse.status).toBe(400);

    expect(
      (
        await fetchPath(
          "/tokens/1/0x1/price-history?interval=60&duration=86400",
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await fetchPath(
          "/tokens/1/0x1/price-history?interval=86400&duration=2592001",
        )
      ).status,
    ).toBe(400);

    for (const query of [
      "interval=59",
      "duration=3599",
      "duration=2592001",
      "interval=60&duration=60060",
    ]) {
      expect((await fetchPath(`/tokens/1/0x1/net-flow?${query}`)).status).toBe(
        400,
      );
    }
  });

  test("rejects numeric path parameters that do not parse", async () => {
    for (const path of [
      "/positions/1e5",
      "/positions/1e",
      "/positions/2e10",
      "/positions/1e999999999999999999999",
      "/twap/orders/1e5",
      "/twap/orders/0e0",
      "/tokens/1/1e5",
      "/limit-orders/orders/1e5",
      "/positions/1/0x1/1e5",
      "/tokens/9223372036854775808/0x1",
      "/governance/9223372036854775808/proposals",
      "/pair/393402133025997798000961/0x1/0x2/pools",
    ]) {
      const response = await fetchPath(path);
      expect({ path, status: response.status }).toEqual({ path, status: 400 });
      expect((await response.json()) as unknown).toMatchObject({
        status: 400,
        error: expect.stringMatching(/^Invalid param: /),
      });
    }
  });

  test("rejects token searches with control characters", async () => {
    for (const path of [
      "/tokens?chainId=1&search=%00",
      "/tokens?search=%00&pageSize=3",
      "/tokens?search=a%00b&pageSize=2",
      "/tokens?search=ETH%00&pageSize=3",
      "/tokens?search=ETH%0A",
      "/tokens?search=%7F",
    ]) {
      const response = await fetchPath(path);
      expect({ path, status: response.status }).toEqual({ path, status: 400 });
      expect((await response.json()) as unknown).toEqual({
        status: 400,
        error: "Invalid query: search: Must not contain control characters",
      });
    }
  });

  test("passes an ordinary token search through to the query", async () => {
    const listErc20Tokens = spyOn(
      Queries.prototype,
      "listErc20Tokens",
    ).mockResolvedValue(
      [] as unknown as Awaited<ReturnType<Queries["listErc20Tokens"]>>,
    );
    try {
      const response = await app.fetch(
        new Request("http://localhost/tokens?search=%20%C3%A9ETH%20"),
        { PG_CONNECTION_STRING: "postgres://test:test@127.0.0.1:1/test" },
      );
      expect(response.status).toBe(200);
      expect(listErc20Tokens).toHaveBeenCalledWith(
        expect.objectContaining({ search: "éETH" }),
      );
    } finally {
      listErc20Tokens.mockRestore();
    }
  });

  test("returns each token's UI multiplier as an exact decimal, 1 by default", async () => {
    const listErc20Tokens = spyOn(
      Queries.prototype,
      "listErc20Tokens",
    ).mockResolvedValue([
      tokenRow({ ui_multiplier: "8000000000000000000" }),
      tokenRow({ ui_multiplier: "3001352514631277880" }),
      tokenRow({ ui_multiplier: null }),
    ] as unknown as Awaited<ReturnType<Queries["listErc20Tokens"]>>);
    try {
      const response = await app.fetch(
        new Request("http://localhost/tokens?chainId=4663"),
        { PG_CONNECTION_STRING: "postgres://test:test@127.0.0.1:1/test" },
      );
      expect(response.status).toBe(200);
      const tokens = (await response.json()) as { multiplier: string }[];
      expect(tokens.map((token) => token.multiplier)).toEqual([
        "8",
        "3.00135251463127788",
        "1",
      ]);
    } finally {
      listErc20Tokens.mockRestore();
    }
  });

  test("passes a large position token ID through to the query", async () => {
    const tokenId = 2n ** 256n - 1n;
    const getPositionMetadata = spyOn(
      Queries.prototype,
      "getPositionMetadata",
    ).mockResolvedValue(null);
    try {
      const response = await app.fetch(
        new Request(`http://localhost/positions/1/0x1/${tokenId}`),
        { PG_CONNECTION_STRING: "postgres://test:test@127.0.0.1:1/test" },
      );
      expect(response.status).toBe(404);
      expect(getPositionMetadata).toHaveBeenCalledWith(1n, 1n, tokenId);
    } finally {
      getPositionMetadata.mockRestore();
    }
  });

  test("validates pool key discovery requests without a database", async () => {
    const sameTokens = await fetchPath("/poolKeys/1/0x1?tokenA=0x2&tokenB=0x2");
    expect(sameTokens.status).toBe(400);
    expect((await sameTokens.json()) as unknown).toMatchObject({
      status: 400,
      error: expect.any(String),
    });

    expect((await fetchPath("/poolKeys/1/0x1?tokenB=0x2")).status).toBe(400);

    expect(
      (await fetchPath(`/poolKeys/1/0x1?tokenA=0x${"f".repeat(42)}`)).status,
    ).toBe(400);

    for (const path of [
      `/poolKeys/1/0x${"f".repeat(42)}`,
      `/poolKeys/1/0x${"f".repeat(42)}/0x1`,
    ]) {
      expect((await fetchPath(path)).status).toBe(400);
    }

    const badLimit = await fetchPath("/poolKeys/1/0x1?limit=201");
    expect(badLimit.status).toBe(400);

    const badCursor = await fetchPath("/poolKeys/1/0x1?after=not-a-number");
    expect(badCursor.status).toBe(400);
  });

  test("accepts Starknet addresses for pool key discovery", async () => {
    const core = 0x5dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4bn;
    const extension =
      0x2338c7029194894f231793e5d561110d794c4b8016e2554c3a6b50786014323n;
    const tokenA =
      0x2323bf6affe6b9b694a8a8be7fd8994683101347f18c6c619e43197d7a49ca4n;
    const tokenB =
      0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938dn;
    const hex = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;
    const env = { PG_CONNECTION_STRING: "postgres://test:test@127.0.0.1:1/t" };
    const listPoolKeys = spyOn(
      Queries.prototype,
      "listPoolKeys",
    ).mockResolvedValue(
      [] as unknown as Awaited<ReturnType<Queries["listPoolKeys"]>>,
    );
    const getPoolKeyByCoreAndId = spyOn(
      Queries.prototype,
      "getPoolKeyByCoreAndId",
    ).mockResolvedValue(
      [] as unknown as Awaited<ReturnType<Queries["getPoolKeyByCoreAndId"]>>,
    );
    try {
      // Mainnet, and the ID the Sepolia rows are stored under.
      for (const chainId of [23448594291968334n, 23448594291968335n]) {
        const path = `http://localhost/poolKeys/${chainId}/${hex(core)}`;
        const query = `tokenA=${hex(tokenB)}&tokenB=${hex(tokenA)}&extension=${hex(extension)}`;

        const list = await app.fetch(new Request(`${path}?${query}`), env);
        expect(list.status).toBe(200);
        expect(listPoolKeys).toHaveBeenLastCalledWith(
          expect.objectContaining({
            chainId,
            coreAddress: core,
            token0: tokenA,
            token1: tokenB,
            extension,
          }),
        );

        const byId = await app.fetch(new Request(`${path}/0x1`), env);
        expect(byId.status).toBe(404);
        expect(getPoolKeyByCoreAndId).toHaveBeenLastCalledWith(
          chainId,
          core,
          1n,
        );
      }
    } finally {
      listPoolKeys.mockRestore();
      getPoolKeyByCoreAndId.mockRestore();
    }

    const outOfRange = await fetchPath(
      `/poolKeys/23448594291968334/${hex(1n << 251n)}`,
    );
    expect(outOfRange.status).toBe(400);
  });

  test("continues to serve ordinary and fallback routes", async () => {
    const countryResponse = await fetchPath("/country");
    expect(countryResponse.status).toBe(200);
    expect((await countryResponse.json()) as unknown).toEqual({
      country: null,
    });

    const missingResponse = await fetchPath("/not-a-route");
    expect(missingResponse.status).toBe(404);
    expect((await missingResponse.json()) as unknown).toEqual({
      status: 404,
      error: "Not Found",
    });

    const openApiResponse = await fetchPath("/openapi.json");
    expect(openApiResponse.status).toBe(200);
    expect((await openApiResponse.json()) as unknown).toEqual(
      JSON.parse(JSON.stringify(openApiDocument())),
    );
  });

  test("serves an empty terminal position event page without a database", async () => {
    const response = await fetchPath(
      "/positions/1/events?cursor=9223372036854775807",
    );

    expect(response.status).toBe(200);
    expect((await response.json()) as unknown).toEqual({
      chain_id: "1",
      events: [],
      next_cursor: "9223372036854775807",
      has_more: false,
    });
  });
});
