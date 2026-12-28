export const MAX_HISTORY_POINTS = 120;
export const MAX_HISTORY_DURATION_SECONDS = 30 * 86_400;

// The last second of 9999-12-31 UTC. JavaScript writes a later date with a
// six-digit year ("+010000-01-01T00:00:00.000Z"), which PostgreSQL cannot parse,
// so a later `start` or `end` made the query fail with a 500. Clients that send
// milliseconds by mistake land there.
export const MAX_TIMESTAMP_SECONDS = 253_402_300_799;

// The pair price queries bucket swaps with date_bin from this origin
// (2000-01-01T00:00:00Z), so a bucket boundary is this plus a multiple of the
// interval.
const BUCKET_ORIGIN_SECONDS = 946_684_800;

const PAIR_PRICE_RANGE_PATH =
  /^\/price\/[^/]+\/[^/]+\/[^/]+\/(?:history|ohlc)$/;
const SECONDS = /^\d{1,12}$/;

function readSeconds(params: URLSearchParams, name: string): number | null {
  const values = params.getAll(name);
  if (values.length !== 1 || !SECONDS.test(values[0])) return null;
  return Number(values[0]);
}

function toBucket(seconds: number, interval: number, round: typeof Math.ceil) {
  return (
    BUCKET_ORIGIN_SECONDS +
    round((seconds - BUCKET_ORIGIN_SECONDS) / interval) * interval
  );
}

function withinLimits(start: number, end: number, interval: number) {
  const duration = end - start;
  return (
    start >= 0 &&
    end <= MAX_TIMESTAMP_SECONDS &&
    duration > 0 &&
    duration <= MAX_HISTORY_DURATION_SECONDS &&
    duration / interval <= MAX_HISTORY_POINTS
  );
}

/**
 * Widens an explicit `start`/`end` on the pair price history and OHLC routes
 * to whole buckets: `start` down and `end` up to the next bucket boundary.
 *
 * Clients that chart "the last N days" send `end` as the current second, so
 * every request has a new URL and misses the edge cache, and each miss scans
 * the pair's swaps. Aligned, every request for the same pair, interval and
 * window shares one cache entry per interval. The result covers the requested
 * range, its first and last buckets are complete instead of partial, and the
 * cache's max-age (a quarter interval) bounds staleness as before.
 *
 * Only a request with exactly one decimal `interval`, `start` and `end` is
 * changed, and only when the widened range still passes the route's limits,
 * so anything the route would reject is left for it to reject.
 */
export function alignPairPriceRange(url: URL): URL {
  if (!PAIR_PRICE_RANGE_PATH.test(url.pathname)) return url;

  const params = url.searchParams;
  const interval = readSeconds(params, "interval");
  const start = readSeconds(params, "start");
  const end = readSeconds(params, "end");
  if (interval === null || start === null || end === null) return url;
  if (interval < 60 || start >= end) return url;

  const alignedStart = toBucket(start, interval, Math.floor);
  const alignedEnd = toBucket(end, interval, Math.ceil);
  if (alignedStart === start && alignedEnd === end) return url;
  if (!withinLimits(alignedStart, alignedEnd, interval)) return url;

  const aligned = new URL(url);
  aligned.searchParams.set("start", String(alignedStart));
  aligned.searchParams.set("end", String(alignedEnd));
  return aligned;
}
