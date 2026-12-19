import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import type { Env } from "../../env";
import * as queriesModule from "../../queries";
import { Queries } from "../../queries";
import { app } from "../../router";

const SQL_FRAGMENT = Symbol("pglite-sql-fragment");

interface PgliteFragment {
  readonly [SQL_FRAGMENT]: true;
  readonly parts: TemplateStringsArray;
  readonly values: readonly unknown[];
}

function isFragment(value: unknown): value is PgliteFragment {
  return (
    typeof value === "object" &&
    value !== null &&
    SQL_FRAGMENT in value &&
    (value as PgliteFragment)[SQL_FRAGMENT] === true
  );
}

function compileFragment(fragment: PgliteFragment, params: unknown[]): string {
  let out = fragment.parts[0] ?? "";
  for (let i = 0; i < fragment.values.length; i++) {
    const val = fragment.values[i];
    if (isFragment(val)) {
      out += compileFragment(val, params);
    } else {
      params.push(typeof val === "bigint" ? val.toString() : val);
      out += `$${params.length.toString()}`;
    }
    out += fragment.parts[i + 1] ?? "";
  }
  return out;
}

function createPgliteQueries(db: PGlite): Queries {
  const tag = (parts: TemplateStringsArray, ...values: unknown[]) => {
    const fragment: PgliteFragment = {
      [SQL_FRAGMENT]: true,
      parts,
      values,
    };
    return Object.assign(fragment, {
      then<TResult1 = unknown, TResult2 = never>(
        onfulfilled?:
          | ((value: unknown[]) => TResult1 | PromiseLike<TResult1>)
          | null,
        onrejected?:
          | ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
          | null,
      ) {
        const params: unknown[] = [];
        const queryText = compileFragment(fragment, params);
        return db
          .query(queryText, params)
          .then(({ rows }) => rows)
          .then(onfulfilled, onrejected);
      },
    });
  };

  return new Queries(
    tag as unknown as ConstructorParameters<typeof Queries>[0],
  );
}

function bindAppToPglite(db: PGlite) {
  const pgliteQueries = createPgliteQueries(db);
  const realFetch = globalThis.fetch;
  spyOn(globalThis, "fetch").mockImplementation(((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("data:")) return realFetch(input, init);
    throw new Error(`Unexpected network fetch in PGlite test: ${url}`);
  }) as typeof fetch);
  spyOn(queriesModule, "createQueries").mockResolvedValue(pgliteQueries);
}

const TEST_ENV = {
  PG_CONNECTION_STRING: "postgres://pglite:pglite@127.0.0.1:1/pglite",
} as Env;

const fetchApp = (path: string) =>
  app.fetch(new Request(`http://localhost${path}`), TEST_ENV);

const BASE_PRE_MIGRATION_SCHEMA = `
  CREATE FUNCTION compute_event_id(
    block_number int8,
    transaction_index int4,
    event_index int4
  ) RETURNS int8 LANGUAGE sql IMMUTABLE AS $$
    SELECT (-9223372036854775807::int8)
      + (block_number << 32)
      + (transaction_index::int8 << 16)
      + event_index::int8
  $$;

  CREATE TABLE blocks (
    chain_id int8 NOT NULL,
    block_number int8 NOT NULL,
    block_hash numeric NOT NULL,
    block_time timestamptz NOT NULL,
    num_events int4 NOT NULL DEFAULT 1,
    PRIMARY KEY (chain_id, block_number)
  );

  CREATE TABLE nonfungible_token_transfers (
    chain_id int8 NOT NULL,
    block_number int8 NOT NULL,
    transaction_index int4 NOT NULL,
    event_index int4 NOT NULL,
    transaction_hash numeric NOT NULL,
    emitter numeric NOT NULL,
    event_id int8 GENERATED ALWAYS AS (
      compute_event_id(block_number, transaction_index, event_index)
    ) STORED,
    token_id numeric NOT NULL,
    from_address numeric NOT NULL,
    to_address numeric NOT NULL,
    PRIMARY KEY (chain_id, event_id),
    FOREIGN KEY (chain_id, block_number)
      REFERENCES blocks (chain_id, block_number) ON DELETE CASCADE
  );

  CREATE TABLE nonfungible_token_owners (
    chain_id int8 NOT NULL,
    nft_address numeric NOT NULL,
    token_id numeric NOT NULL,
    last_transfer_event_id int8 NOT NULL,
    current_owner numeric NOT NULL,
    previous_owner numeric NOT NULL,
    PRIMARY KEY (chain_id, nft_address, token_id)
  );

  CREATE FUNCTION nft_owner_apply_transfer() RETURNS TRIGGER AS $$
  BEGIN
    INSERT INTO nonfungible_token_owners (
      chain_id, nft_address, token_id,
      current_owner, previous_owner, last_transfer_event_id
    ) VALUES (
      NEW.chain_id, NEW.emitter, NEW.token_id,
      NEW.to_address, NEW.from_address, NEW.event_id
    )
    ON CONFLICT (chain_id, nft_address, token_id)
    DO UPDATE SET
      previous_owner = nonfungible_token_owners.current_owner,
      current_owner = EXCLUDED.current_owner,
      last_transfer_event_id = EXCLUDED.last_transfer_event_id
    WHERE EXCLUDED.last_transfer_event_id > nonfungible_token_owners.last_transfer_event_id;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  CREATE TRIGGER trg_nft_owner_apply
    AFTER INSERT ON nonfungible_token_transfers
    FOR EACH ROW EXECUTE FUNCTION nft_owner_apply_transfer();

  CREATE TABLE erc20_tokens (
    chain_id int8 NOT NULL,
    token_address numeric NOT NULL,
    token_symbol varchar NOT NULL,
    token_name varchar NOT NULL,
    token_decimals int2 NOT NULL,
    visibility_priority int2 NOT NULL,
    sort_order int2 NOT NULL,
    logo_url text,
    total_supply numeric,
    launchy_origin boolean NOT NULL DEFAULT false,
    list_tags text[] NOT NULL DEFAULT '{}',
    PRIMARY KEY (chain_id, token_address)
  );

  CREATE TABLE erc20_tokens_latest_price (
    chain_id int8 NOT NULL,
    token_address numeric NOT NULL,
    value float8 NOT NULL,
    PRIMARY KEY (chain_id, token_address)
  );

  CREATE TABLE erc20_tokens_effective_ui_multipliers (
    chain_id int8 NOT NULL,
    token_address numeric NOT NULL,
    ui_multiplier numeric NOT NULL,
    PRIMARY KEY (chain_id, token_address)
  );

  CREATE TABLE erc20_tokens_bridge_relationships (
    source_chain_id int8 NOT NULL,
    source_token_address numeric NOT NULL,
    dest_chain_id int8 NOT NULL,
    dest_token_address numeric NOT NULL,
    relationship text,
    bridge_name text,
    source_name text,
    source_url text,
    inferred_reverse boolean
  );
`;

const EVM_LIMIT_ORDERS_MIGRATION_SCHEMA = `
  CREATE TABLE limit_order_set_batches (
    chain_id int8 NOT NULL,
    block_number int8 NOT NULL,
    transaction_index int4 NOT NULL,
    event_index int4 NOT NULL,
    transaction_hash numeric NOT NULL,
    emitter numeric NOT NULL,
    event_id int8 GENERATED ALWAYS AS (
      compute_event_id(block_number, transaction_index, event_index)
    ) STORED,
    owner numeric NOT NULL,
    token0 numeric NOT NULL,
    token1 numeric NOT NULL CHECK (token0 < token1),
    operations_count int4 NOT NULL CHECK (operations_count >= 1),
    delta0 numeric NOT NULL,
    delta1 numeric NOT NULL,
    PRIMARY KEY (chain_id, event_id),
    FOREIGN KEY (chain_id, block_number)
      REFERENCES blocks (chain_id, block_number) ON DELETE CASCADE
  );

  CREATE TABLE limit_order_set_operations (
    chain_id int8 NOT NULL,
    block_number int8 NOT NULL,
    event_id int8 NOT NULL,
    op_index int4 NOT NULL CHECK (op_index >= 0),
    emitter numeric NOT NULL,
    owner numeric NOT NULL,
    token0 numeric NOT NULL,
    token1 numeric NOT NULL CHECK (token0 < token1),
    salt numeric NOT NULL,
    is_token1 boolean NOT NULL,
    level int4 NOT NULL CHECK (level BETWEEN -8388608 AND 8388607),
    size numeric NOT NULL CHECK (size >= 0),
    placed boolean NOT NULL,
    previous_level int4 NOT NULL CHECK (previous_level BETWEEN -887228 AND 887228),
    removed numeric NOT NULL CHECK (removed >= 0),
    filled numeric NOT NULL CHECK (filled >= 0),
    CHECK (NOT placed OR (size > 0 AND level BETWEEN -887228 AND 887228)),
    PRIMARY KEY (chain_id, event_id, op_index),
    FOREIGN KEY (chain_id, event_id)
      REFERENCES limit_order_set_batches (chain_id, event_id) ON DELETE CASCADE,
    FOREIGN KEY (chain_id, block_number)
      REFERENCES blocks (chain_id, block_number) ON DELETE CASCADE
  );

  CREATE INDEX ON limit_order_set_operations (
    chain_id, emitter, owner, salt, event_id DESC, op_index DESC
  );
`;

const MANAGER = "0xDd44796a7334Fac01130da54EB436f840f40Ec25";
const MANAGER_LOWER = "0xdd44796a7334fac01130da54eb436f840f40ec25";
const MANAGER_DEC = BigInt(MANAGER).toString();

const SECOND_MANAGER = "0x000000000000000000000000000000000000beef";
const SECOND_MANAGER_DEC = BigInt(SECOND_MANAGER).toString();

const BOOK = "0x4595274bb18aaa81fefcf9e4dbcb018dd0d4b05a";
const BOOK_DEC = BigInt(BOOK).toString();

const NATIVE_ETH = "0x0000000000000000000000000000000000000000";
const LEADING_ZERO_TOKEN = "0x0000000000000000000000000000000000000001";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDC_DEC = BigInt(USDC).toString();
const WETH = "0x4200000000000000000000000000000000000006";
const WETH_DEC = BigInt(WETH).toString();

const OWNER_A = "0x0000000000000000000000001111111111111111";
const OWNER_A_DEC = BigInt(OWNER_A).toString();
const OWNER_B = "0x2222222222222222222222222222222222222222";
const OWNER_B_DEC = BigInt(OWNER_B).toString();

// Two 77-digit uint256 token IDs differing only in the least-significant digit
// (which IEEE-754 Number() would collapse to the same float!).
const TOKEN_ID_A =
  "98765432109876543210987654321098765432109876543210987654321098765432109876542";
const TOKEN_ID_B =
  "98765432109876543210987654321098765432109876543210987654321098765432109876543";

describe("EVM limit order routes against PostgreSQL (PGlite)", () => {
  afterEach(() => mock.restore());

  test("rolling-deploy safety: returns 404 on NFT routes and empty orders on owner route before migration 00153", async () => {
    const db = new PGlite();
    try {
      await db.exec(BASE_PRE_MIGRATION_SCHEMA);
      bindAppToPglite(db);

      const metaRes = await fetchApp(
        `/limit-orders/1/${MANAGER}/${TOKEN_ID_A}`,
      );
      expect(metaRes.status).toBe(404);

      const svgRes = await fetchApp(
        `/limit-orders/1/${MANAGER}/${TOKEN_ID_A}/image.svg`,
      );
      expect(svgRes.status).toBe(404);

      const ownerRes = await fetchApp(`/limit-orders/evm/1/owners/${OWNER_A}`);
      expect(ownerRes.status).toBe(200);
      expect(await ownerRes.json()).toEqual({ orders: [] });
    } finally {
      await db.close();
    }
  });

  test("handles 77-digit uint256 IDs, leading-zero EVM addresses, UI multipliers, transfers, multi-order NFTs, and closed/burned fallback", async () => {
    const db = new PGlite();
    try {
      await db.exec(BASE_PRE_MIGRATION_SCHEMA);
      await db.exec(EVM_LIMIT_ORDERS_MIGRATION_SCHEMA);
      await db.exec(`
        INSERT INTO blocks (chain_id, block_number, block_hash, block_time) VALUES
          (1, 100, 1000, '2026-12-19T10:00:00Z'),
          (1, 101, 1001, '2026-12-19T10:01:00Z'),
          (1, 102, 1002, '2026-12-19T10:02:00Z'),
          (1, 103, 1003, '2026-12-19T10:03:00Z'),
          (1, 104, 1004, '2026-12-19T10:04:00Z');

        INSERT INTO erc20_tokens (
          chain_id, token_address, token_symbol, token_name,
          token_decimals, visibility_priority, sort_order
        ) VALUES
          (1, 0, 'ETH', 'Ether', 18, 10, 1),
          (1, 1, 'STK', 'Split Stock Token', 18, 5, 1),
          (1, ${WETH_DEC}, 'WETH', 'Wrapped Ether', 18, 9, 1),
          (1, ${USDC_DEC}, 'USDC', 'USD Coin', 6, 10, 2);

        -- STK has a 2x UI multiplier (2e18)
        INSERT INTO erc20_tokens_effective_ui_multipliers VALUES
          (1, 1, 2000000000000000000);

        -- Block 100: Mint TOKEN_ID_A and TOKEN_ID_B to OWNER_A, plus NFT 7 on SECOND_MANAGER
        INSERT INTO nonfungible_token_transfers (
          chain_id, block_number, transaction_index, event_index,
          transaction_hash, emitter, token_id, from_address, to_address
        ) VALUES
          (1, 100, 0, 0, 9001, ${MANAGER_DEC}, ${TOKEN_ID_A}, 0, ${OWNER_A_DEC}),
          (1, 100, 1, 0, 9002, ${MANAGER_DEC}, ${TOKEN_ID_B}, 0, ${OWNER_A_DEC}),
          (1, 100, 2, 0, 9003, ${SECOND_MANAGER_DEC}, 7, 0, ${OWNER_A_DEC});

        -- Block 100 tx 0: TOKEN_ID_A places two orders:
        --   Order 1: (0x000...000 ETH, USDC, is_token1 = false) at level -200296, size 1.5e18
        --   Order 2: (0x000...001 STK, WETH, is_token1 = true) at level 100, size 2e18
        INSERT INTO limit_order_set_batches (
          chain_id, block_number, transaction_index, event_index,
          transaction_hash, emitter, owner, token0, token1,
          operations_count, delta0, delta1
        ) VALUES
          (1, 100, 0, 1, 9001, ${BOOK_DEC}, ${MANAGER_DEC}, 0, ${USDC_DEC}, 1, 1500000000000000000, 0),
          (1, 100, 0, 2, 9001, ${BOOK_DEC}, ${MANAGER_DEC}, 1, ${WETH_DEC}, 1, 0, 2000000000000000000),
          (1, 100, 1, 1, 9002, ${BOOK_DEC}, ${MANAGER_DEC}, 1, ${USDC_DEC}, 1, 1000000000000000000, 0),
          (1, 100, 2, 1, 9003, ${BOOK_DEC}, ${SECOND_MANAGER_DEC}, 1, ${WETH_DEC}, 1, 500000000000000000, 0);

        INSERT INTO limit_order_set_operations (
          chain_id, block_number, event_id, op_index, emitter, owner,
          token0, token1, salt, is_token1, level, size, placed,
          previous_level, removed, filled
        ) VALUES
          (1, 100, compute_event_id(100, 0, 1), 0, ${BOOK_DEC}, ${MANAGER_DEC}, 0, ${USDC_DEC}, ${TOKEN_ID_A}, false, -200296, 1500000000000000000, true, 0, 0, 0),
          (1, 100, compute_event_id(100, 0, 2), 0, ${BOOK_DEC}, ${MANAGER_DEC}, 1, ${WETH_DEC}, ${TOKEN_ID_A}, true, 100, 2000000000000000000, true, 0, 0, 0),
          (1, 100, compute_event_id(100, 1, 1), 0, ${BOOK_DEC}, ${MANAGER_DEC}, 1, ${USDC_DEC}, ${TOKEN_ID_B}, false, -230258, 1000000000000000000, true, 0, 0, 0),
          (1, 100, compute_event_id(100, 2, 1), 0, ${BOOK_DEC}, ${SECOND_MANAGER_DEC}, 1, ${WETH_DEC}, 7, false, 0, 500000000000000000, true, 0, 0, 0);
      `);

      bindAppToPglite(db);

      // 1. Verify TOKEN_ID_A vs TOKEN_ID_B never collide despite sharing first 76 digits,
      // and TOKEN_ID_B applies the 2x UI multiplier on STK (1 raw STK -> "2 STK" @ "50.002 USDC / STK").
      const metaBRes = await fetchApp(
        `/limit-orders/1/${MANAGER}/${TOKEN_ID_B}`,
      );
      expect(metaBRes.status).toBe(200);
      const metaB = (await metaBRes.json()) as {
        name: string;
        description: string;
        attributes: { trait_type: string; value: string | null }[];
      };
      expect(metaB.name).toBe("Ekubo Limit Order: Sell STK for USDC");
      expect(metaB.description).toContain("2 STK");
      expect(metaB.description).toContain("50.0031 USDC / STK");
      const traitsB = new Map(
        metaB.attributes.map((a) => [a.trait_type, a.value]),
      );
      expect(traitsB.get("token_id")).toBe(TOKEN_ID_B);
      expect(traitsB.get("token0")).toBe(LEADING_ZERO_TOKEN);

      // 2. Verify OWNER_A sees all keys across both managers, with 42-char padded lowercase addresses,
      // and ?manager= filters to a single LimitOrdersManager.
      const ownerAAllRes = await fetchApp(
        `/limit-orders/evm/1/owners/${OWNER_A}`,
      );
      expect(ownerAAllRes.status).toBe(200);
      expect(await ownerAAllRes.json()).toEqual({
        orders: [
          {
            id: "7",
            manager: SECOND_MANAGER,
            book: BOOK,
            token0: LEADING_ZERO_TOKEN,
            token1: WETH,
            is_token1: false,
          },
          {
            id: TOKEN_ID_A,
            manager: MANAGER_LOWER,
            book: BOOK,
            token0: NATIVE_ETH,
            token1: USDC,
            is_token1: false,
          },
          {
            id: TOKEN_ID_A,
            manager: MANAGER_LOWER,
            book: BOOK,
            token0: LEADING_ZERO_TOKEN,
            token1: WETH,
            is_token1: true,
          },
          {
            id: TOKEN_ID_B,
            manager: MANAGER_LOWER,
            book: BOOK,
            token0: LEADING_ZERO_TOKEN,
            token1: USDC,
            is_token1: false,
          },
        ],
      });

      const ownerAFilteredRes = await fetchApp(
        `/limit-orders/evm/1/owners/${OWNER_A}?manager=${MANAGER}`,
      );
      expect(ownerAFilteredRes.status).toBe(200);
      const filteredJson = (await ownerAFilteredRes.json()) as {
        orders: { id: string; manager: string }[];
      };
      expect(filteredJson.orders.map((o) => o.id)).toEqual([
        TOKEN_ID_A,
        TOKEN_ID_A,
        TOKEN_ID_B,
      ]);

      // 3. Block 101: Transfer TOKEN_ID_A from OWNER_A to OWNER_B.
      // Block 102: On TOKEN_ID_A, cancel Order 2 (event_id 102 > 100, size = 0)
      // and run a two-op collect() batch on Order 1 (op_index 0 size=0, op_index 1 size=900000000000000000).
      await db.exec(`
        INSERT INTO nonfungible_token_transfers (
          chain_id, block_number, transaction_index, event_index,
          transaction_hash, emitter, token_id, from_address, to_address
        ) VALUES
          (1, 101, 0, 0, 9004, ${MANAGER_DEC}, ${TOKEN_ID_A}, ${OWNER_A_DEC}, ${OWNER_B_DEC});

        INSERT INTO limit_order_set_batches (
          chain_id, block_number, transaction_index, event_index,
          transaction_hash, emitter, owner, token0, token1,
          operations_count, delta0, delta1
        ) VALUES
          (1, 102, 0, 0, 9005, ${BOOK_DEC}, ${MANAGER_DEC}, 1, ${WETH_DEC}, 1, 0, -2000000000000000000),
          (1, 102, 1, 0, 9006, ${BOOK_DEC}, ${MANAGER_DEC}, 0, ${USDC_DEC}, 2, 0, -1200000000);

        INSERT INTO limit_order_set_operations (
          chain_id, block_number, event_id, op_index, emitter, owner,
          token0, token1, salt, is_token1, level, size, placed,
          previous_level, removed, filled
        ) VALUES
          (1, 102, compute_event_id(102, 0, 0), 0, ${BOOK_DEC}, ${MANAGER_DEC}, 1, ${WETH_DEC}, ${TOKEN_ID_A}, true, 0, 0, false, 100, 2000000000000000000, 0),
          (1, 102, compute_event_id(102, 1, 0), 0, ${BOOK_DEC}, ${MANAGER_DEC}, 0, ${USDC_DEC}, ${TOKEN_ID_A}, false, -200296, 0, false, -200296, 900000000000000000, 600000000000000000),
          (1, 102, compute_event_id(102, 1, 0), 1, ${BOOK_DEC}, ${MANAGER_DEC}, 0, ${USDC_DEC}, ${TOKEN_ID_A}, false, -200296, 900000000000000000, true, 0, 0, 0);
      `);

      // OWNER_B now owns TOKEN_ID_A and discovers both distinct historical keys (without duplicates!)
      const ownerBRes = await fetchApp(`/limit-orders/evm/1/owners/${OWNER_B}`);
      expect(ownerBRes.status).toBe(200);
      expect(await ownerBRes.json()).toEqual({
        orders: [
          {
            id: TOKEN_ID_A,
            manager: MANAGER_LOWER,
            book: BOOK,
            token0: NATIVE_ETH,
            token1: USDC,
            is_token1: false,
          },
          {
            id: TOKEN_ID_A,
            manager: MANAGER_LOWER,
            book: BOOK,
            token0: LEADING_ZERO_TOKEN,
            token1: WETH,
            is_token1: true,
          },
        ],
      });

      // Even if Order 1 had an earlier event_id than a cancelled Order 2, let's cancel Order 2 at block 103
      // AFTER Order 1's collect at block 102 to verify active Order 1 (size > 0) wins over later cancelled Order 2!
      await db.exec(`
        INSERT INTO limit_order_set_batches (
          chain_id, block_number, transaction_index, event_index,
          transaction_hash, emitter, owner, token0, token1,
          operations_count, delta0, delta1
        ) VALUES
          (1, 103, 0, 0, 9007, ${BOOK_DEC}, ${MANAGER_DEC}, 1, ${WETH_DEC}, 1, 0, 0);

        INSERT INTO limit_order_set_operations (
          chain_id, block_number, event_id, op_index, emitter, owner,
          token0, token1, salt, is_token1, level, size, placed,
          previous_level, removed, filled
        ) VALUES
          (1, 103, compute_event_id(103, 0, 0), 0, ${BOOK_DEC}, ${MANAGER_DEC}, 1, ${WETH_DEC}, ${TOKEN_ID_A}, true, 0, 0, false, 0, 0, 0);
      `);

      const metaAActiveRes = await fetchApp(
        `/limit-orders/1/${MANAGER}/${TOKEN_ID_A}`,
      );
      expect(metaAActiveRes.status).toBe(200);
      const metaAActive = (await metaAActiveRes.json()) as {
        attributes: { trait_type: string; value: string | null }[];
      };
      const activeTraits = new Map(
        metaAActive.attributes.map((a) => [a.trait_type, a.value]),
      );
      expect(activeTraits.get("status")).toBe("open");
      expect(activeTraits.get("sell_token")).toBe(NATIVE_ETH);
      expect(activeTraits.get("buy_token")).toBe(USDC);
      expect(activeTraits.get("sell_amount")).toBe("900000000000000000");
      expect(activeTraits.get("level")).toBe("-200296");

      // 4. Block 104: Cancel Order 1 on TOKEN_ID_A (level=0, size=0, previous_level=-200296) and burn TOKEN_ID_A.
      await db.exec(`
        INSERT INTO limit_order_set_batches (
          chain_id, block_number, transaction_index, event_index,
          transaction_hash, emitter, owner, token0, token1,
          operations_count, delta0, delta1
        ) VALUES
          (1, 104, 0, 0, 9008, ${BOOK_DEC}, ${MANAGER_DEC}, 0, ${USDC_DEC}, 1, -900000000000000000, 0);

        INSERT INTO limit_order_set_operations (
          chain_id, block_number, event_id, op_index, emitter, owner,
          token0, token1, salt, is_token1, level, size, placed,
          previous_level, removed, filled
        ) VALUES
          (1, 104, compute_event_id(104, 0, 0), 0, ${BOOK_DEC}, ${MANAGER_DEC}, 0, ${USDC_DEC}, ${TOKEN_ID_A}, false, 0, 0, false, -200296, 900000000000000000, 0);

        INSERT INTO nonfungible_token_transfers (
          chain_id, block_number, transaction_index, event_index,
          transaction_hash, emitter, token_id, from_address, to_address
        ) VALUES
          (1, 104, 0, 1, 9008, ${MANAGER_DEC}, ${TOKEN_ID_A}, ${OWNER_B_DEC}, 0);
      `);

      // Burned NFT is no longer owned by OWNER_B or zero address
      expect(
        await (await fetchApp(`/limit-orders/evm/1/owners/${OWNER_B}`)).json(),
      ).toEqual({ orders: [] });
      expect(
        await (
          await fetchApp(`/limit-orders/evm/1/owners/${NATIVE_ETH}`)
        ).json(),
      ).toEqual({ orders: [] });

      // Burned/closed NFT still renders clean 200 historical metadata & SVG preserving previous_level!
      const metaAClosedRes = await fetchApp(
        `/limit-orders/1/${MANAGER}/${TOKEN_ID_A}`,
      );
      expect(metaAClosedRes.status).toBe(200);
      const metaAClosed = (await metaAClosedRes.json()) as {
        attributes: { trait_type: string; value: string | null }[];
      };
      const closedTraits = new Map(
        metaAClosed.attributes.map((a) => [a.trait_type, a.value]),
      );
      expect(closedTraits.get("status")).toBe("closed");
      expect(closedTraits.get("sell_amount")).toBe("0");
      expect(closedTraits.get("level")).toBe("-200296");
      expect(closedTraits.get("limit_tick")).toBe("-20029600");

      const svgAClosedRes = await fetchApp(
        `/limit-orders/1/${MANAGER}/${TOKEN_ID_A}/image.svg`,
      );
      expect(svgAClosedRes.status).toBe(200);
      const closedSvg = await svgAClosedRes.text();
      expect(closedSvg).toContain("Buy USDC with ETH");
      expect(closedSvg).toContain("2,001.06 USDC / ETH");
    } finally {
      await db.close();
    }
  });
});
