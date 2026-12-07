import { beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { routeQueryParams } from "./router";
import type { Env } from "./env";
import { createWorker } from "./worker";

const entries = new Map<string, { response: Response; expires: number }>();
const cacheStub = {
  async match(key: URL) {
    const entry = entries.get(key.href);
    if (!entry || entry.expires <= Date.now()) return undefined;
    return entry.response.clone();
  },
  async put(key: URL, response: Response) {
    const maxAge = /max-age=(\d+)/.exec(
      response.headers.get("cache-control") ?? "",
    );
    entries.set(key.href, {
      response: response.clone(),
      expires: Date.now() + Number(maxAge?.[1] ?? 0) * 1000,
    });
  },
};
(globalThis as unknown as { caches: unknown }).caches = { default: cacheStub };

let computed = 0;
const app = {
  fetch: async () => {
    computed++;
    return new Response(JSON.stringify({ version: computed }), {
      headers: {
        "content-type": "application/json",
        "cache-control": "public, max-age=600, stale-while-revalidate=86400",
      },
    });
  },
};

const worker = createWorker(app, routeQueryParams);

const body = (response: Response): Promise<unknown> => response.json();

function run(url = "https://api.test/overview/tvl") {
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => waits.push(p),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  return worker
    .fetch(new Request(url), {} as Env, ctx)
    .then(async (response: Response) => ({ response, waits }));
}

describe("worker stale-while-revalidate", () => {
  beforeEach(() => {
    entries.clear();
    computed = 0;
    setSystemTime(new Date("2026-10-06T00:00:00Z"));
  });

  it("serves the stale copy and refreshes it in the background", async () => {
    const first = await run();
    expect(await body(first.response)).toEqual({ version: 1 });

    setSystemTime(new Date("2026-10-06T00:05:00Z"));
    const fresh = await run();
    expect(await body(fresh.response)).toEqual({ version: 1 });
    expect(fresh.waits).toHaveLength(0);

    setSystemTime(new Date("2026-10-06T00:11:00Z"));
    const stale = await run();
    expect(await body(stale.response)).toEqual({ version: 1 });
    expect(stale.response.headers.get("cache-control")).toBe(
      "public, max-age=600, stale-while-revalidate=86400",
    );
    expect(stale.response.headers.get("etag")).not.toBeNull();
    expect(stale.waits).toHaveLength(1);
    await Promise.all(stale.waits);
    expect(computed).toBe(2);

    const refreshed = await run();
    expect(await body(refreshed.response)).toEqual({ version: 2 });
    expect(refreshed.waits).toHaveLength(0);
  });

  it("recomputes once the stale window has passed", async () => {
    await run();
    setSystemTime(new Date("2026-10-07T00:11:00Z"));
    const { response, waits } = await run();
    expect(await body(response)).toEqual({ version: 2 });
    expect(waits).toHaveLength(0);
  });
});

describe("worker cache key", () => {
  beforeEach(() => {
    entries.clear();
    computed = 0;
    setSystemTime(new Date("2026-10-06T00:00:00Z"));
  });

  it("keeps numeric-looking search terms distinct", async () => {
    const searches = ["0x0", "00", "0", "+0", "0x00"];
    for (const [i, search] of searches.entries()) {
      const { response } = await run(
        `https://api.test/tokens?chainId=1&search=${encodeURIComponent(search)}`,
      );
      expect(await body(response)).toEqual({ version: i + 1 });
    }
    expect(computed).toBe(searches.length);
  });

  it("keeps strict history-page parameters distinct on cache hits", async () => {
    const url = "https://api.test/positions/1/10/42/history/page";
    await run(`${url}?limit=25`);
    const { response } = await run(`${url}?limit=0x19`);
    expect(await body(response)).toEqual({ version: 2 });
    expect(computed).toBe(2);
  });

  it("still folds hex and decimal forms of numeric parameters", async () => {
    await run("https://api.test/tokens?chainId=1&search=eth");
    const { response } = await run(
      "https://api.test/tokens?chainId=0x1&search=eth",
    );
    expect(await body(response)).toEqual({ version: 1 });
    expect(computed).toBe(1);
  });
});

describe("worker pair price ranges", () => {
  beforeEach(() => {
    entries.clear();
    computed = 0;
    setSystemTime(new Date("2026-10-06T00:00:00Z"));
  });

  it("serves rolling windows from one aligned cache entry", async () => {
    const seen: string[] = [];
    const recording = createWorker(
      {
        fetch: (request: Request) => {
          seen.push(new URL(request.url).search);
          return app.fetch();
        },
      },
      routeQueryParams,
    );
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const history = "https://api.test/price/1/0x1/0x2/history";
    for (const offset of [0, 1, 2]) {
      const response = await recording.fetch(
        new Request(
          `${history}?interval=3600&start=${1796202638 + offset}&end=${1796548238 + offset}`,
        ),
        {} as Env,
        ctx,
      );
      expect(await body(response)).toEqual({ version: 1 });
    }
    expect(computed).toBe(1);
    expect(seen).toEqual(["?interval=3600&start=1796202000&end=1796551200"]);
  });
});

describe("worker cache key for unlisted parameters", () => {
  beforeEach(() => {
    entries.clear();
    computed = 0;
  });

  it("ignores undeclared inputs even when another route declares the name", async () => {
    for (const path of [
      "/overview/tvl",
      "/overview/tvl/chart",
      "/overview/volume",
      "/overview/volume/chart",
    ]) {
      const url = `https://api.test${path}`;
      await run(`${url}?chainId=1`);
      const { response } = await run(`${url}?chainId=0x1&search=eth&x=random`);
      expect(await body(response)).toEqual({ version: computed });
      await run(`${url}?chainId=2`);
    }
    expect(computed).toBe(8);
  });

  it("keeps declared inputs for the first matching dynamic route", async () => {
    const url = "https://api.test/pair/1/0x1/0x2/tvl/chart";
    await run(`${url}?coreAddress=0x3`);
    await run(`${url}?coreAddress=0x3&chainId=2`);
    await run(`${url}?coreAddress=0x4`);
    expect(computed).toBe(2);
  });

  it("does not treat a repeated scalar as a valid single input", async () => {
    const url = "https://api.test/overview/tvl";
    await run(`${url}?chainId=1`);
    await run(`${url}?chainId=1&chainId=1`);
    expect(computed).toBe(2);
  });
});

describe("worker identity routes", () => {
  beforeEach(() => {
    entries.clear();
    computed = 0;
  });

  it("never caches links in progress, the X callback or the own lookup", async () => {
    for (const path of [
      "/v1/identity/x/link/abc?code=X",
      "/v1/identity/x/callback?state=s",
      "/v1/identity/x/address?chainId=1&address=0x1",
    ]) {
      await run(`https://api.test${path}`);
      await run(`https://api.test${path}`);
    }
    expect(computed).toBe(6);
    expect(entries.size).toBe(0);
  });

  it("still caches the address lookup", async () => {
    const url = "https://api.test/v1/identity/addresses?chainId=1&address=0x1";
    await run(url);
    await run(url);
    expect(computed).toBe(1);
  });

  it("allows the POST and DELETE preflight", async () => {
    const ctx = {} as ExecutionContext;
    const response = await worker.fetch(
      new Request("https://api.test/v1/identity/x/link", {
        method: "OPTIONS",
        headers: { "access-control-request-headers": "content-type" },
      }),
      {} as Env,
      ctx,
    );
    expect(response.headers.get("access-control-allow-methods")).toContain(
      "DELETE",
    );
    expect(response.headers.get("access-control-allow-headers")).toBe(
      "content-type",
    );
  });
});
