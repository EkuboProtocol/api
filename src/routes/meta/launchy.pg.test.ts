import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { app } from "../../router";
import type { Env } from "../../env";
import { TokenType } from "./tokens";

const pg = process.env.TEST_PG_CONNECTION_STRING;
const sn = "23448594291968334";
const scat = "0x2c9ad61ac1c30899150b4d90c5a5c3542d6bc287725710a2d002f644e7f953";
const legacy =
  "0x3663d816450fa6d639d9d3e0b72187007d733266d70fc507a20671c32a7bfd1";
const strk =
  "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const logo = "https://example.invalid/launchy.svg";
const tokenClass =
  0xb8619bf77e14fec7e3cf169b913079130032683f2d2b479187f6507509732bn.toString();
const list = `/tokens?chainId=${sn}`;
const search = `${list}&search=SCAT`;
const exact = `/tokens/${sn}/${scat}`;

// Small SQL-contract fixture for repeatable HTTP regression. The release
// rehearsal separately exercises the actual indexer migration and replay rows.
const fixture = `
  CREATE TABLE erc20_tokens (
    chain_id bigint, token_address numeric, token_symbol varchar, token_name varchar,
    token_decimals smallint, logo_url text, visibility_priority smallint,
    sort_order smallint, total_supply numeric,
    launchy_origin boolean NOT NULL DEFAULT false,
    -- Token-list sync writes export origin tags here (indexer list_tags migration).
    list_tags text[] NOT NULL DEFAULT '{}', PRIMARY KEY (chain_id, token_address)
  );
  CREATE TABLE erc20_tokens_latest_price (chain_id bigint, token_address numeric, value float8);
  CREATE TABLE erc20_tokens_effective_ui_multipliers (chain_id bigint, token_address numeric, ui_multiplier numeric);
  CREATE TABLE erc20_tokens_bridge_relationships (source_chain_id bigint, source_token_address numeric,
    dest_chain_id bigint, dest_token_address numeric, relationship text, bridge_name text,
    source_name text, source_url text, inferred_reverse bool);
  CREATE TABLE origin_fixture (chain_id bigint, token_address numeric, origin text, token_class numeric,
    name_word numeric, symbol_word numeric, initial_supply numeric, PRIMARY KEY (chain_id, token_address));
  CREATE VIEW starknet_launchy_origin_v1 AS SELECT * FROM origin_fixture;
  -- Indexer migration 00150: triggers own erc20_tokens.launchy_origin.
  CREATE FUNCTION set_launchy_origin() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    NEW.launchy_origin := EXISTS (SELECT 1 FROM starknet_launchy_origin_v1 o
      WHERE o.chain_id = NEW.chain_id AND o.token_address = NEW.token_address);
    RETURN NEW;
  END $$;
  CREATE TRIGGER set_launchy_origin BEFORE INSERT OR UPDATE OF chain_id, token_address, launchy_origin
    ON erc20_tokens FOR EACH ROW EXECUTE FUNCTION set_launchy_origin();
  CREATE FUNCTION refresh_launchy_origin() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    UPDATE erc20_tokens SET launchy_origin = launchy_origin;
    RETURN NULL;
  END $$;
  CREATE TRIGGER refresh_launchy_origin AFTER INSERT OR UPDATE OR DELETE ON origin_fixture
    FOR EACH STATEMENT EXECUTE FUNCTION refresh_launchy_origin();
  CREATE TABLE starknet_launchy_symbol_candidates_v1 (
    chain_id bigint, token_address numeric, token_symbol text,
    PRIMARY KEY (chain_id, token_address)
  );
`;

const word = (value: string) =>
  BigInt(`0x${Buffer.from(value).toString("hex")}`).toString();

describe.skipIf(!pg)("canonical Launchy token HTTP reads", () => {
  const schema = `launchy_api_${process.pid}`;
  let sql: ReturnType<typeof postgres>;
  let env: Env;

  beforeAll(async () => {
    const url = new URL(pg ?? "");
    url.searchParams.set("search_path", schema);
    sql = postgres(url.toString(), { max: 1 });
    env = { PG_CONNECTION_STRING: url.toString() } as Env;
    await sql`CREATE SCHEMA ${sql(schema)}`;
    await sql.unsafe(fixture);
    for (const [address, name, symbol] of [
      [scat, "Starknet Cat", "SCAT"],
      [legacy, "Launchy", "Launchy"],
    ]) {
      await sql`INSERT INTO origin_fixture VALUES (${sn}, ${BigInt(address).toString()}, 'launchy', ${tokenClass}, ${word(name)}, ${word(symbol)}, 1e27)`;
      await sql`INSERT INTO starknet_launchy_symbol_candidates_v1 VALUES (${sn}, ${BigInt(address).toString()}, ${symbol})`;
    }
    // Equal numeric addresses can have different scales in the two sources.
    await sql`UPDATE origin_fixture SET token_address = token_address + 0.0 WHERE token_address = ${BigInt(legacy).toString()}`;
    await sql`INSERT INTO origin_fixture VALUES (${sn}, 4, 'launchy', ${tokenClass}, 0, ${(2n ** 248n).toString()}, 0)`;
    await sql`INSERT INTO starknet_launchy_symbol_candidates_v1 VALUES
      (${sn}, 4, ${`0x1${"0".repeat(62)}`}), (${sn}, 5, 'SCAT')`;
    await sql`INSERT INTO erc20_tokens VALUES
      (${sn}, ${BigInt(legacy).toString()}, 'LAUNCHY', 'Curated Launchy', 18, ${logo}, 1, 7, NULL),
      (${sn}, ${BigInt(strk).toString()}, 'STRK', 'Starknet Token', 18, NULL, 3, 2, NULL),
      (${sn}, 1, 'SCAT', 'Other Cat', 18, NULL, -1, 0, NULL),
      (1, ${BigInt(scat).toString()}, 'SCAT', 'Other Chain Cat', 18, NULL, 0, 0, NULL)`;
    await sql`INSERT INTO erc20_tokens_latest_price VALUES (${sn}, ${BigInt(legacy).toString()}, 0.125)`;
    await sql`INSERT INTO erc20_tokens_effective_ui_multipliers VALUES (${sn}, ${BigInt(legacy).toString()}, 2e18)`;
    await sql`INSERT INTO erc20_tokens_bridge_relationships VALUES (${sn}, ${BigInt(legacy).toString()}, 1, 7, 'native_issuer', NULL, NULL, NULL, false)`;
  });

  afterAll(async () => {
    await sql?.unsafe(`DROP SCHEMA ${schema} CASCADE`);
    await sql?.end();
  });

  async function read(path: string, status = 200): Promise<unknown> {
    const response = await app.request(path, {}, env);
    expect(response.status).toBe(status);
    return response.json();
  }

  test("pre-sync fallback, visibility, batch order, chain isolation and paging", async () => {
    const fallback = TokenType.parse(await read(exact));
    expect(fallback).toMatchObject({
      tags: ["launchy"],
      address: scat,
      name: "Starknet Cat",
      symbol: "SCAT",
      visibility_priority: -1,
      total_supply: 1_000_000_000,
    });
    const invalid = TokenType.parse(await read(`/tokens/${sn}/0x4`));
    expect(invalid.name).toBe("0x0");
    expect(invalid.symbol).toBe(`0x1${"0".repeat(62)}`);
    const defaults = TokenType.array().parse(await read(list));
    expect(defaults.map((token) => token.address)).toEqual([strk, legacy]);
    expect(defaults[0].tags).toBeUndefined();
    expect(defaults[1]).toMatchObject({
      tags: ["launchy"],
      name: "Curated Launchy",
      logo_url: logo,
      sort_order: 7,
      visibility_priority: 1,
      multiplier: "2",
      usd_price: 0.125,
    });
    expect(defaults[1].bridgeInfos?.["1"].relationship).toBe("native_issuer");
    expect(await read(search)).toEqual([]);
    expect(await read(`${list}&search=NoSuchSymbol123`)).toEqual([]);
    const inclusive = `${search}&minVisibilityPriority=-1&pageSize=1`;
    expect(await read(inclusive)).toMatchObject([
      { symbol: "SCAT", name: "Other Cat" },
    ]);
    expect(await read(`${inclusive}&afterToken=${sn}:0x1`)).toEqual([fallback]);
    expect(await read(`${inclusive}&afterToken=${sn}:${scat}`)).toEqual([]);
    for (const term of [" sc ", "cat", "s_at", "sc%t"]) {
      expect(
        await read(
          `${list}&search=${encodeURIComponent(term)}&minVisibilityPriority=-1&afterToken=${sn}:0x1`,
        ),
      ).toEqual([fallback]);
    }
    expect(await read(`${list}&search=0x1&minVisibilityPriority=-1`)).toEqual([
      invalid,
    ]);
    expect(
      await read(`${inclusive}&afterToken=${sn}:0x1&includePrices=false`),
    ).toMatchObject([{ address: scat, tags: ["launchy"] }]);
    const batch = TokenType.array().parse(
      await read(
        `/tokens/batch?id=${sn}:${scat}&id=1:${scat}&id=${sn}:${scat}&id=${sn}:0x2`,
      ),
    );
    expect(batch).toHaveLength(3);
    expect(batch[0]).toEqual(fallback);
    expect(batch[1].tags).toBeUndefined();
    expect(batch[2]).toEqual(fallback);
    expect(
      await sql`SELECT 1 FROM erc20_tokens WHERE chain_id = ${sn} AND token_address = ${BigInt(scat).toString()}`,
    ).toHaveLength(0);
  });

  test("an inclusive page preserves priority and lets tied fallback addresses compete", async () => {
    const inclusiveList = `${list}&minVisibilityPriority=-1`;
    const all = TokenType.array().parse(await read(inclusiveList));
    expect(all.map((token) => BigInt(token.address))).toEqual([
      BigInt(strk),
      BigInt(legacy),
      1n,
      4n,
      BigInt(scat),
    ]);
    for (const size of [1, 2, 3, 4, 5, 6]) {
      expect(await read(`${inclusiveList}&pageSize=${size}`)).toEqual(
        all.slice(0, size),
      );
    }
  });

  test("list tags add known origins but never launchy", async () => {
    const legacyAddress = BigInt(legacy).toString();
    const strkAddress = BigInt(strk).toString();
    await sql`UPDATE erc20_tokens SET list_tags = '{qubyt,launchy,qubyt,bogus}'
      WHERE chain_id = ${sn} AND token_address IN (${legacyAddress}, ${strkAddress})`;
    try {
      const defaults = TokenType.array().parse(await read(list));
      expect(defaults.map((token) => [token.address, token.tags])).toEqual([
        [strk, ["qubyt"]],
        [legacy, ["launchy", "qubyt"]],
      ]);
      const inclusive = TokenType.array().parse(
        await read(`${list}&minVisibilityPriority=-1`),
      );
      expect(inclusive.map((token) => token.tags)).toEqual([
        ["qubyt"],
        ["launchy", "qubyt"],
        undefined,
        ["launchy"],
        ["launchy"],
      ]);
      const batch = TokenType.array().parse(
        await read(`/tokens/batch?id=${sn}:${strk}&id=${sn}:${scat}`),
      );
      expect(batch.map((token) => token.tags)).toEqual([
        ["qubyt"],
        ["launchy"],
      ]);
    } finally {
      await sql`UPDATE erc20_tokens SET list_tags = '{}'`;
    }
  });

  test("sync parity, stricter independent priority and reorg detagging", async () => {
    const before = await read(exact);
    const address = BigInt(scat).toString();
    // Match the sync contract: insert -1 only while canonical; never persist tags.
    await sql`INSERT INTO erc20_tokens SELECT chain_id, token_address, 'SCAT', 'Starknet Cat', 18, NULL, -1, -1, initial_supply FROM origin_fixture WHERE token_address = ${address}`;
    expect(await read(exact)).toEqual(before);
    expect(await read(search)).toEqual([]);
    expect(
      await read(`${search}&minVisibilityPriority=-1&afterToken=${sn}:0x1`),
    ).toEqual([before]);
    await sql`UPDATE erc20_tokens SET visibility_priority=-2 WHERE chain_id=${sn} AND token_address=${address}`;
    expect(
      await read(`${search}&minVisibilityPriority=-1&afterToken=${sn}:0x1`),
    ).toEqual([]);
    expect(
      await read(`${search}&minVisibilityPriority=-2&afterToken=${sn}:0x1`),
    ).toMatchObject([{ tags: ["launchy"], visibility_priority: -2 }]);
    // A stale writer cannot assert origin on an untagged row.
    await sql`UPDATE erc20_tokens SET launchy_origin = TRUE WHERE chain_id=${sn} AND token_address=${BigInt(strk).toString()}`;
    expect(
      TokenType.array()
        .parse(await read(list))
        .map((token) => token.tags),
    ).toEqual([undefined, ["launchy"]]);
    await sql`DELETE FROM origin_fixture WHERE token_address=${address}`;
    expect(TokenType.parse(await read(exact)).tags).toBeUndefined();
    await sql`DELETE FROM erc20_tokens WHERE chain_id=${sn} AND token_address=${address}`;
    await read(exact, 404);
    // The creation candidate can survive a launch rollback.
    expect(
      await read(`${search}&minVisibilityPriority=-1&afterToken=${sn}:0x1`),
    ).toEqual([]);
  });
});
