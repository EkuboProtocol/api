import { Env } from "./env";
import { UNCACHED_IDENTITY_PREFIX } from "./routes/identity";
import { alignPairPriceRange } from "./routes/prices/historyRange";
import { notModified, withEtag } from "./shared/etag";
import {
  fromStoredResponse,
  refreshOnce,
  toStoredResponse,
} from "./shared/staleWhileRevalidate";

const NUMERICISH_REGEX = /^(?:0x[0-9a-fA-F]+|[+-]?\d+)$/;
const MAX_NUMERICISH_LENGTH = 128;

// Query parameters whose values are integers, so "0x1", "01" and "1" mean the
// same thing and may share a cache entry. Every other parameter is keyed
// exactly as sent: folding free text such as search=0x0 into search=0 would
// serve one search's results for another. Adding a name here is checked
// against the OpenAPI document by cacheKeyContract.test.ts.
export const NUMERIC_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "address",
  "after",
  "chainId",
  "coreAddress",
  "cursor",
  "duration",
  "end",
  "extension",
  "fromBlock",
  "interval",
  "limit",
  "manager",
  "minVisibilityPriority",
  "owner",
  "page",
  "pageSize",
  "poolId",
  "start",
  "toBlock",
  "tokenA",
  "tokenB",
]);

function normalizeNumberishValue(value: string): string {
  if (value.length === 0 || value.length > MAX_NUMERICISH_LENGTH) {
    return value;
  }

  if (!NUMERICISH_REGEX.test(value)) {
    return value;
  }

  try {
    return BigInt(value).toString();
  } catch {
    return value;
  }
}

function normalizeRequestForCache(
  request: Request,
  declared: ReadonlySet<string>,
): URL {
  const normalizedUrl = new URL(request.url);
  for (const key of new Set(normalizedUrl.searchParams.keys())) {
    if (!declared.has(key)) normalizedUrl.searchParams.delete(key);
  }

  // The history page requires exact cursor text and strict decimal limits.
  // Keep its cache key separate from invalid aliases, even on a cache hit.
  if (
    /^\/positions\/[^/]+\/[^/]+\/[^/]+\/history\/page$/.test(
      normalizedUrl.pathname,
    )
  ) {
    return normalizedUrl;
  }

  // Canonicalize integer-like path segments, e.g. /0x123 -> /291. This is only
  // safe because every path parameter is an integer, address or enum, which
  // cacheKeyContract.test.ts enforces.
  const normalizedPathSegments = normalizedUrl.pathname
    .split("/")
    .map((segment) => normalizeNumberishValue(segment));
  normalizedUrl.pathname = normalizedPathSegments.join("/");

  const params = Array.from(normalizedUrl.searchParams.entries());

  if (params.length === 0) {
    return normalizedUrl;
  }

  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const [key] of params) {
    if (seen.has(key)) repeated.add(key);
    seen.add(key);
  }
  const normalizedParams = new URLSearchParams();
  params
    .map(
      ([key, value]) =>
        [
          key,
          NUMERIC_QUERY_PARAMS.has(key) && !repeated.has(key)
            ? normalizeNumberishValue(value)
            : value,
        ] as const,
    )
    // Keep repeated values in the order Hono passes them to the handler.
    .sort(([aKey], [bKey]) => aKey.localeCompare(bKey))
    .forEach(([key, value]) => normalizedParams.append(key, value));
  normalizedUrl.search = normalizedParams.toString();

  return normalizedUrl;
}

type RouteQueryParams = (request: Request) => ReadonlySet<string> | undefined;

function getCacheKey(
  request: Request,
  routeQueryParams: RouteQueryParams,
): URL | null {
  if (request.method.toLowerCase() !== "get") {
    return null;
  }

  // Links in progress and the X callback are per-person and never cached.
  if (new URL(request.url).pathname.startsWith(UNCACHED_IDENTITY_PREFIX)) {
    return null;
  }

  const declared = routeQueryParams(request);
  return declared ? normalizeRequestForCache(request, declared) : null;
}

function preflight(request: Request): Response | null {
  if (request.method !== "OPTIONS") return null;

  const headers = new Headers({
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
    "access-control-max-age": "86400",
  });
  const requestedHeaders = request.headers.get(
    "access-control-request-headers",
  );
  if (requestedHeaders) {
    headers.set("access-control-allow-headers", requestedHeaders);
  }
  return new Response(null, { status: 204, headers });
}

function finalize(request: Request, response: Response): Response {
  const final = notModified(request, response) ?? response;
  const headers = new Headers(final.headers);
  headers.set("access-control-allow-origin", "*");
  return new Response(final.body, {
    status: final.status,
    statusText: final.statusText,
    headers,
  });
}

export interface App {
  fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Response | Promise<Response>;
}

async function store(cacheKey: URL, response: Response): Promise<Response> {
  const tagged = await withEtag(response);
  await caches.default.put(
    cacheKey,
    toStoredResponse(tagged.clone(), Date.now()),
  );
  return tagged;
}

function refreshInBackground(
  app: App,
  request: Request,
  cacheKey: URL,
  env: Env,
  ctx: ExecutionContext,
) {
  const refresh = refreshOnce(cacheKey.href, async () => {
    const response = await app.fetch(
      new Request(request.url, { method: "GET" }),
      env,
      ctx,
    );
    if (response.ok) await store(cacheKey, response);
  });
  if (refresh) ctx.waitUntil(refresh);
}

// Rewrites a request whose parameters can be widened to a shared, cacheable
// form before both the cache lookup and the handler see it, so the cached
// response always matches its key.
function canonicalRequest(request: Request): Request {
  if (request.method !== "GET") return request;
  const url = new URL(request.url);
  const aligned = alignPairPriceRange(url);
  return aligned === url ? request : new Request(aligned, request);
}

export const createWorker = (app: App, routeQueryParams: RouteQueryParams) => ({
  fetch: async (incoming: Request, env: Env, ctx: ExecutionContext) => {
    const preflightResponse = preflight(incoming);
    if (preflightResponse) return preflightResponse;

    const request = canonicalRequest(incoming);

    const cacheKey = getCacheKey(request, routeQueryParams);
    // check cache hits for request
    // we do this outside of the router because we do not want to RE-CACHE a successful response by including the cache logic in the router handler
    if (cacheKey) {
      const cached = await caches.default.match(cacheKey);
      if (cached) {
        const { response, stale } = fromStoredResponse(cached, Date.now());
        if (stale) refreshInBackground(app, request, cacheKey, env, ctx);
        return finalize(request, response);
      }
    }

    let response = await app.fetch(request, env, ctx);

    if (cacheKey && response.ok) {
      response = await store(cacheKey, response);
    }

    return finalize(request, response);
  },
});
