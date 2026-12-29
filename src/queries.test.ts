import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { inspect } from "node:util";
import postgres from "postgres";
import { Env } from "./env";
import { createQueries } from "./queries";
import { app } from "./router";
import { startFakePostgres, type FakePostgres } from "./testing/fakePostgres";

const PARAMETER = "987654321";
const SQL_FRAGMENT = "head_block_number IS NOT NULL";

const FAILURE = { code: "42P01", message: "relation does not exist" };

let server: FakePostgres | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const envFor = (url: string) => ({ PG_CONNECTION_STRING: url }) as Env;

function renderings(error: unknown): string[] {
  return [
    inspect(error, { depth: 5, showHidden: false }),
    Bun.inspect(error),
    JSON.stringify(error, (_, v: unknown) =>
      typeof v === "bigint" ? v.toString() : v,
    ),
    String((error as Error).stack),
  ];
}

async function latestBlockError(url: string) {
  const queries = await createQueries(envFor(url));
  return queries.getLatestBlock(BigInt(PARAMETER)).then(
    () => {
      throw new Error("expected the query to fail");
    },
    (error: unknown) => error,
  );
}

describe("createQueries", () => {
  test("runs queries", async () => {
    server = await startFakePostgres({
      rows: [{ number: "42", hash: "0xab", timestamp: "2026-10-09 00:00:00" }],
    });
    const queries = await createQueries(envFor(server.url));

    expect(await queries.getLatestBlock(1n)).toEqual({
      number: "42",
      hash: "0xab",
      timestamp: "2026-10-09 00:00:00",
    });
  });

  test("query errors keep the database diagnostics", async () => {
    server = await startFakePostgres({ error: FAILURE });
    const error = (await latestBlockError(server.url)) as Error &
      Record<string, unknown>;

    expect(error).toBeInstanceOf(postgres.PostgresError);
    expect(error.message).toBe(FAILURE.message);
    expect(error.code).toBe(FAILURE.code);
    expect(error.severity).toBe("ERROR");
    expect(error.routine).toBe("fake_routine");
    expect(error.stack).toContain("getLatestBlock");
  });

  test("query errors do not expose the SQL or its parameters", async () => {
    server = await startFakePostgres({ error: FAILURE });
    const error = await latestBlockError(server.url);

    for (const key of ["query", "parameters", "args", "types"]) {
      expect(Object.keys(error as object)).not.toContain(key);
    }
    expect(inspect(error)).toContain(FAILURE.code);
    for (const rendered of renderings(error)) {
      expect(rendered).not.toContain(SQL_FRAGMENT);
      expect(rendered).not.toContain(PARAMETER);
    }
  });

  test("debug mode would expose them", async () => {
    server = await startFakePostgres({ error: FAILURE });
    const sql = postgres(server.url, {
      max: 1,
      fetch_types: false,
      debug: true,
    });
    const error = await sql`SELECT ${SQL_FRAGMENT}, ${PARAMETER}::int8`.then(
      () => null,
      (e: unknown) => e,
    );
    await sql.end();

    expect(Object.keys(error as object)).toEqual(
      expect.arrayContaining(["query", "parameters"]),
    );
    const rendered = inspect(error);
    expect(rendered).toContain(SQL_FRAGMENT);
    expect(rendered).toContain(PARAMETER);
  });

  test("the app logs a failing query without SQL or parameters", async () => {
    server = await startFakePostgres({ error: FAILURE });
    const logged: unknown[][] = [];
    const consoleError = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        logged.push(args);
      },
    );
    try {
      const response = await app.fetch(
        new Request(`http://localhost/blocks/${PARAMETER}/latest`),
        envFor(server.url),
      );

      expect(response.status).toBe(500);
      expect(await response.json<unknown>()).toEqual({
        status: 500,
        error: "Internal server error",
      });
    } finally {
      consoleError.mockRestore();
    }

    expect(logged).toHaveLength(1);
    const rendered = logged[0]!.flatMap(renderings).join("\n");
    expect(rendered).toContain(FAILURE.message);
    expect(rendered).toContain(FAILURE.code);
    expect(rendered).not.toContain(SQL_FRAGMENT);
    expect(rendered).not.toContain(PARAMETER);
  });
});

describe("getVolumeWeightedPrice", () => {
  async function prices(total: string, k_volume: string) {
    server = await startFakePostgres({ rows: [{ total, k_volume }] });
    const queries = await createQueries(envFor(server.url));
    return Promise.all([
      queries.getVolumeWeightedPrice({ baseToken: 1n, quoteToken: 2n }),
      queries.getVolumeWeightedPrice({ baseToken: 2n, quoteToken: 1n }),
    ]);
  }

  test("prices either token in the other", async () => {
    expect(await prices("40", "10")).toEqual([
      { price: 4, k_volume: 10n },
      { price: 0.25, k_volume: 10n },
    ]);
  });

  test("has no price for hours without volume", async () => {
    expect(await prices("9", "0")).toEqual([null, null]);
  });
});

describe("getPositionsByAddress", () => {
  const pagination = { page: 1, pageSize: 10 };

  test("the zero address lists no positions without querying", async () => {
    // Every query against this server fails, so an empty result means none ran.
    server = await startFakePostgres({ error: FAILURE });
    const queries = await createQueries(envFor(server.url));

    for (const state of [null, "opened", "closed"] as const) {
      expect(
        await queries.getPositionsByAddress([0n], state, null, pagination),
      ).toEqual({ rows: [], totalCount: 0 });
    }
  });

  test("other addresses in the same request are still queried", async () => {
    server = await startFakePostgres({ error: FAILURE });
    const queries = await createQueries(envFor(server.url));

    const error = await queries
      .getPositionsByAddress([0n, 1n], null, null, pagination)
      .then(
        () => null,
        (e: unknown) => e,
      );

    expect(error).toBeInstanceOf(postgres.PostgresError);
    expect((error as Error).message).toBe(FAILURE.message);
  });
});
