import { describe, expect, it } from "bun:test";
import { alignPairPriceRange, MAX_TIMESTAMP_SECONDS } from "./historyRange";

const HISTORY = "https://api.test/price/1/0x1/0x2/history";

function align(url: string): string {
  return alignPairPriceRange(new URL(url)).href;
}

describe("alignPairPriceRange", () => {
  it("widens start down and end up to whole intervals", () => {
    const aligned = new URL(
      align(`${HISTORY}?interval=3600&start=1796202638&end=1796548238`),
    );
    expect(aligned.searchParams.get("start")).toBe("1796202000");
    expect(aligned.searchParams.get("end")).toBe("1796551200");
    expect(aligned.searchParams.get("interval")).toBe("3600");
  });

  it("gives requests a second apart the same URL", () => {
    expect(
      align(`${HISTORY}?interval=900&start=1796198278&end=1796276578`),
    ).toBe(align(`${HISTORY}?interval=900&start=1796198279&end=1796276579`));
  });

  it("counts buckets from the date_bin origin, 2000-01-01 UTC", () => {
    // 7 days is not a divisor of the Unix epoch offset of 2000-01-01.
    const week = 7 * 86_400;
    const origin = 946_684_800;
    const aligned = new URL(
      align(
        `https://api.test/price/1/0x1/0x2/ohlc?interval=${week}&start=${origin + week + 5}&end=${origin + 3 * week - 5}`,
      ),
    );
    expect(aligned.searchParams.get("start")).toBe(String(origin + week));
    expect(aligned.searchParams.get("end")).toBe(String(origin + 3 * week));
  });

  it("leaves aligned, partial, invalid and other requests unchanged", () => {
    for (const url of [
      `${HISTORY}?interval=3600&start=1796202000&end=1796551200`,
      `${HISTORY}?interval=3600&start=1796202638`,
      `${HISTORY}?interval=3600&end=1796548238`,
      `${HISTORY}?start=1796202638&end=1796548238`,
      `${HISTORY}?interval=0x10&start=1796202638&end=1796548238`,
      `${HISTORY}?interval=30&start=1796202638&end=1796202938`,
      `${HISTORY}?interval=3600&start=1796548238&end=1796202638`,
      `${HISTORY}?interval=3600&interval=60&start=1796202638&end=1796548238`,
      "https://api.test/pools/1/0x1/2/price/history?interval=3600&start=1796202638&end=1796548238",
    ]) {
      expect(align(url)).toBe(url);
    }
  });

  it("does not widen a range past the route's limits", () => {
    // Exactly 120 points; widening would make it 121 and fail validation.
    const url = `${HISTORY}?interval=3600&start=1796202638&end=${1796202638 + 120 * 3600}`;
    expect(align(url)).toBe(url);
  });

  it("does not widen a range past the last second of year 9999", () => {
    const url = `${HISTORY}?interval=3600&start=${MAX_TIMESTAMP_SECONDS - 3600}&end=${MAX_TIMESTAMP_SECONDS}`;
    expect(align(url)).toBe(url);
  });
});
