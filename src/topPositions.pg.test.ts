import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import type { Env } from "./env";
import { createQueries, type Queries } from "./queries";

const URL = process.env.TEST_PG_CONNECTION_STRING;

const SCHEMA = "top_positions_test";
const CHAIN = 1n;
const OTHER_CHAIN = 10n;
const TOKEN0 = 0x10n;
const TOKEN1 = 0x20n;
const CORE = 0xc0n;
// An NFT whose token id is the position salt, under a locker it maps to.
const MAPPED_NFT = 0xaa01n;
const MAPPED_LOCKER = 0xbb01n;
// An NFT that is its own locker and has no mapping.
const UNMAPPED_NFT = 0xaa02n;
// An NFT whose salt is its token id modulo 2^192, as on EVM chains.
const BIT_MOD_NFT = 0xaa03n;
const HIGH_BITS = 7n << 192n;

const TABLES = `
DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
CREATE SCHEMA ${SCHEMA};
SET search_path = ${SCHEMA};
CREATE FUNCTION nft_token_salt(transform jsonb, token_id numeric) RETURNS numeric
  LANGUAGE sql IMMUTABLE AS $$
SELECT CASE
         WHEN transform IS NULL THEN token_id
         WHEN transform ? 'bit_mod' THEN MOD(token_id, POW(2::NUMERIC, (transform ->> 'bit_mod')::int))
         ELSE token_id
       END
$$;
CREATE TABLE pool_keys (
  pool_key_id int8 PRIMARY KEY, chain_id int8 NOT NULL,
  core_address numeric NOT NULL, pool_id numeric NOT NULL,
  token0 numeric NOT NULL, token1 numeric NOT NULL, fee numeric NOT NULL,
  tick_spacing int, pool_extension numeric NOT NULL,
  stableswap_center_tick int, stableswap_amplification numeric);
CREATE TABLE pool_states (
  pool_key_id int8 PRIMARY KEY, sqrt_ratio numeric, tick int, liquidity numeric);
CREATE TABLE position_current_liquidity (
  pool_key_id int8 NOT NULL, locker numeric NOT NULL, salt numeric NOT NULL,
  lower_bound int NOT NULL, upper_bound int NOT NULL, liquidity numeric NOT NULL,
  PRIMARY KEY (pool_key_id, locker, salt, lower_bound, upper_bound));
CREATE TABLE nft_locker_mappings (
  chain_id int8 NOT NULL, nft_address numeric NOT NULL, locker numeric NOT NULL,
  token_id_transform jsonb, PRIMARY KEY (chain_id, nft_address));
CREATE TABLE nonfungible_token_owners (
  chain_id int8 NOT NULL, nft_address numeric NOT NULL, token_id numeric NOT NULL,
  last_transfer_event_id int8, current_owner numeric NOT NULL, previous_owner numeric,
  PRIMARY KEY (chain_id, nft_address, token_id));
CREATE TABLE blocks (
  chain_id int8 NOT NULL, block_number int8 NOT NULL, block_time timestamptz NOT NULL,
  PRIMARY KEY (chain_id, block_number));
CREATE TABLE nonfungible_token_transfers (
  chain_id int8 NOT NULL, event_id int8 NOT NULL, block_number int8 NOT NULL,
  emitter numeric NOT NULL, token_id numeric NOT NULL, from_address numeric NOT NULL);
CREATE VIEW nonfungible_token_positions_view AS
SELECT n.chain_id, n.nft_address, n.token_id, n.last_transfer_event_id,
       n.current_owner, n.previous_owner, pc.pool_key_id, pc.locker, pc.salt,
       pc.lower_bound, pc.upper_bound, pc.liquidity
FROM nonfungible_token_owners n
     LEFT JOIN nft_locker_mappings m ON m.chain_id = n.chain_id AND m.nft_address = n.nft_address
     JOIN position_current_liquidity pc
       ON pc.locker = COALESCE(m.locker, n.nft_address)
      AND pc.salt = nft_token_salt(m.token_id_transform, n.token_id)
     JOIN pool_keys pk ON pk.pool_key_id = pc.pool_key_id AND pk.chain_id = n.chain_id;
`;

const DATA = `
INSERT INTO pool_keys VALUES
  (1, ${CHAIN}, ${CORE}, 1, ${TOKEN0}, ${TOKEN1}, 100, 10, 0, NULL, NULL),
  (2, ${CHAIN}, ${CORE}, 2, ${TOKEN0}, ${TOKEN1}, 300, 60, 0, NULL, NULL),
  (3, ${CHAIN}, ${CORE}, 3, ${TOKEN0}, 0x30, 100, 10, 0, NULL, NULL),
  (4, ${OTHER_CHAIN}, ${CORE}, 1, ${TOKEN0}, ${TOKEN1}, 100, 10, 0, NULL, NULL);
INSERT INTO pool_states VALUES (1, 1000, 5, 77), (2, 2000, 6, 88);
INSERT INTO nft_locker_mappings VALUES
  (${CHAIN}, ${MAPPED_NFT}, ${MAPPED_LOCKER}, NULL),
  (${CHAIN}, ${BIT_MOD_NFT}, ${BIT_MOD_NFT}, '{"bit_mod": 192}'),
  (${OTHER_CHAIN}, ${MAPPED_NFT}, ${MAPPED_LOCKER}, NULL);
INSERT INTO nonfungible_token_owners VALUES
  (${CHAIN}, ${MAPPED_NFT}, 1, 1, 0xa1, NULL),
  (${CHAIN}, ${MAPPED_NFT}, 2, 2, 0xa2, NULL),
  (${CHAIN}, ${UNMAPPED_NFT}, 3, 3, 0xa3, NULL),
  (${CHAIN}, ${BIT_MOD_NFT}, ${HIGH_BITS + 4n}, 4, 0xa4, NULL),
  (${CHAIN}, ${BIT_MOD_NFT}, ${HIGH_BITS + 5n}, 5, 0xa5, NULL),
  (${CHAIN}, ${MAPPED_NFT}, 6, 6, 0xa6, NULL),
  (${CHAIN}, ${MAPPED_NFT}, 7, 7, 0xa7, NULL),
  (${OTHER_CHAIN}, ${MAPPED_NFT}, 1, 8, 0xa8, NULL);
INSERT INTO position_current_liquidity VALUES
  -- by key, under the locker the NFT maps to
  (1, ${MAPPED_LOCKER}, 1, -10, 10, 500),
  (2, ${MAPPED_LOCKER}, 2, -60, 60, 400),
  -- the NFT address is the locker itself
  (1, ${UNMAPPED_NFT}, 3, -20, 20, 300),
  -- bit_mod salts
  (1, ${BIT_MOD_NFT}, 4, -30, 30, 600),
  (2, ${BIT_MOD_NFT}, 5, -40, 40, 200),
  -- closed: excluded
  (1, ${MAPPED_LOCKER}, 6, -10, 10, 0),
  -- not an NFT position (no owner row): excluded
  (1, ${MAPPED_LOCKER}, 99, -10, 10, 900),
  -- the mapped NFT's salt under its own address is not its position
  (1, ${MAPPED_NFT}, 7, -10, 10, 950),
  -- another pair
  (3, ${MAPPED_LOCKER}, 7, -10, 10, 700),
  -- another chain
  (4, ${MAPPED_LOCKER}, 1, -10, 10, 800);
INSERT INTO blocks VALUES
  (${CHAIN}, 100, '2026-01-01T00:00:00Z'),
  (${CHAIN}, 101, '2026-01-02T00:00:00Z');
INSERT INTO nonfungible_token_transfers VALUES
  (${CHAIN}, 1, 100, ${MAPPED_NFT}, 1, 0),
  (${CHAIN}, 2, 101, ${MAPPED_NFT}, 1, 0xa1),
  (${CHAIN}, 3, 101, ${BIT_MOD_NFT}, ${HIGH_BITS + 4n}, 0);
`;

// The query getTopPositions used before it stopped going through the view.
const viewQuery = (sql: ReturnType<typeof postgres>, condition: string) =>
  sql.unsafe(`
    SELECT nfp.chain_id, nfp.nft_address, pk.core_address,
           COALESCE(nlm.locker, nfp.nft_address) AS positions_address,
           nfp.current_owner AS owner, nfp.token_id, pk.token0, pk.token1, pk.fee,
           pk.tick_spacing, pk.pool_extension AS "extension", nfp.lower_bound,
           nfp.upper_bound, nfp.liquidity, mint.minted_timestamp,
           ps.sqrt_ratio AS pool_state_sqrt_ratio, ps.tick AS pool_state_tick,
           ps.liquidity AS pool_state_liquidity, pk.stableswap_center_tick,
           pk.stableswap_amplification
    FROM ${SCHEMA}.nonfungible_token_positions_view AS nfp
         LEFT JOIN ${SCHEMA}.nft_locker_mappings nlm USING (chain_id, nft_address)
         JOIN ${SCHEMA}.pool_keys pk USING (pool_key_id)
         LEFT JOIN LATERAL (
           SELECT b.block_time AS minted_timestamp
           FROM ${SCHEMA}.nonfungible_token_transfers nft
                JOIN ${SCHEMA}.blocks b USING (chain_id, block_number)
           WHERE nft.chain_id = nfp.chain_id AND nft.emitter = nfp.nft_address
             AND nft.token_id = nfp.token_id AND nft.from_address = 0
           ORDER BY nft.event_id LIMIT 1) mint ON TRUE
         LEFT JOIN ${SCHEMA}.pool_states ps ON pk.pool_key_id = ps.pool_key_id
    WHERE nfp.chain_id = ${CHAIN} AND ${condition} AND nfp.liquidity != 0
    ORDER BY nfp.liquidity DESC`);

// Both sides as JSON, with bigints (chain_id here) as strings like the admin
// connection returns them.
const plain = (rows: object[]) =>
  JSON.parse(
    JSON.stringify(rows, (_, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value,
    ),
  ) as unknown;

describe.skipIf(!URL)("getTopPositions", () => {
  let admin: ReturnType<typeof postgres>;
  let queries: Queries;

  beforeAll(async () => {
    admin = postgres(URL, { max: 1, onnotice: () => {} });
    await admin.unsafe(TABLES + DATA);
    queries = await createQueries({
      PG_CONNECTION_STRING: `${URL}${URL?.includes("?") ? "&" : "?"}search_path=${SCHEMA}`,
    } as Env);
  });

  afterAll(async () => {
    await admin?.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  test("returns a pair's NFT positions by liquidity, as the view matches them", async () => {
    const rows = await queries.getTopPositionsByPair({
      chainId: CHAIN,
      pair: { token0: TOKEN0, token1: TOKEN1 },
      limit: 50,
    });
    expect(rows.map((r) => [r.token_id, r.liquidity, r.owner])).toEqual([
      [(HIGH_BITS + 4n).toString(), "600", "164"],
      ["1", "500", "161"],
      ["2", "400", "162"],
      ["3", "300", "163"],
      [(HIGH_BITS + 5n).toString(), "200", "165"],
    ]);
    expect(plain(rows)).toEqual(
      plain(
        await viewQuery(
          admin,
          `pk.token0 = ${TOKEN0} AND pk.token1 = ${TOKEN1}`,
        ),
      ),
    );
  });

  test("filters by pool and applies the limit", async () => {
    const rows = await queries.getTopPositionsByPool({
      chainId: CHAIN,
      coreAddress: CORE,
      poolId: 1n,
      limit: 2,
    });
    expect(plain(rows)).toEqual(
      plain(
        (
          await viewQuery(admin, `pk.core_address = ${CORE} AND pk.pool_id = 1`)
        ).slice(0, 2),
      ),
    );
    expect(rows.map((r) => r.minted_timestamp)).toEqual([
      new Date("2026-01-02T00:00:00Z"),
      new Date("2026-01-01T00:00:00Z"),
    ]);
  });
});
