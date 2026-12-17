import { describe, expect, it } from "vitest";
import { MAX_FINE_SPAN_MS, effectiveBucket, parseBucket } from "../src/store/buckets";
import { PRESETS, bucketsBetween, formatCustomRange, parseRange, pickBucket, withRange } from "../web/src/range";

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-16T22:31:20Z");

describe("pickBucket", () => {
  it("uses minutes up to 1h, 5 minutes up to 4h, hours up to 2 days, then days", () => {
    const byPreset = Object.fromEntries(PRESETS.map((p) => [p.key, pickBucket(p.ms)]));
    expect(byPreset).toEqual({
      "5m": "minute",
      "30m": "minute",
      "1h": "minute",
      "3h": "5min",
      "1d": "hour",
      "7d": "day",
      "30d": "day",
      "90d": "day",
      "1y": "day",
    });
    expect(pickBucket(HOUR + 1)).toBe("5min");
    expect(pickBucket(4 * HOUR)).toBe("5min");
    expect(pickBucket(4 * HOUR + 1)).toBe("hour");
    expect(pickBucket(2 * DAY)).toBe("hour");
    expect(pickBucket(2 * DAY + 1)).toBe("day");
  });
});

describe("parseRange", () => {
  const parse = (qs: string, def: Parameters<typeof parseRange>[1] = "7d") => parseRange(new URLSearchParams(qs), def, NOW);
  const end = Math.ceil(NOW / MIN) * MIN;

  it("reads presets, ending at now rounded up to the minute", () => {
    expect(parse("range=5m")).toEqual({ key: "5m", from: end - 5 * MIN, to: end, bucket: "minute" });
    expect(parse("range=1y")).toMatchObject({ key: "1y", from: end - 365 * DAY, bucket: "day" });
  });

  it("maps old 24h links to 1d", () => {
    expect(parse("range=24h")).toEqual({ key: "1d", from: end - DAY, to: end, bucket: "hour" });
  });

  it("falls back to the page default for missing or unknown ranges", () => {
    expect(parse("")).toMatchObject({ key: "7d", from: end - 7 * DAY });
    expect(parse("range=bogus", "30d")).toMatchObject({ key: "30d" });
  });

  it("reads custom ranges from from/to and picks the bucket by length", () => {
    const from = Date.parse("2026-12-09T22:31:00Z");
    const to = Date.parse("2026-12-16T22:31:00Z");
    expect(parse(`from=${from}&to=${to}`)).toEqual({ key: "custom", from, to, bucket: "day" });
    expect(parse(`from=${to - 2 * HOUR}&to=${to}&range=7d`)).toMatchObject({ key: "custom", bucket: "5min" });
  });

  it("ignores broken custom ranges", () => {
    expect(parse("from=10&to=5")).toMatchObject({ key: "7d" });
    expect(parse("from=abc&to=5")).toMatchObject({ key: "7d" });
    expect(parse("from=5")).toMatchObject({ key: "7d" });
    expect(parse("from=-5&to=10&range=1h")).toMatchObject({ key: "1h" });
  });
});

describe("withRange", () => {
  it("switches between preset and custom, keeping other params", () => {
    const custom = withRange(new URLSearchParams("range=7d&errors=1"), { from: 1000, to: 2000 });
    expect(custom.toString()).toBe("errors=1&from=1000&to=2000");
    expect(withRange(custom, "3h").toString()).toBe("errors=1&range=3h");
  });
});

describe("bucketsBetween", () => {
  const end = Math.ceil(NOW / MIN) * MIN;
  it("covers a range with the bucket's size", () => {
    expect(bucketsBetween(end - 5 * MIN, end, "minute")).toHaveLength(5);
    // 19:32–22:32 by 5 minutes: 19:30 … 22:30.
    const five = bucketsBetween(end - 3 * HOUR, end, "5min");
    expect(five).toHaveLength(37);
    expect(new Date(five[0]!).toISOString().slice(11, 16)).toBe("19:30");
    expect(bucketsBetween(end - DAY, end, "hour")).toHaveLength(25);
  });
  it("starts day buckets at local midnight", () => {
    const days = bucketsBetween(end - 7 * DAY, end, "day", 300); // EST
    expect(days).toHaveLength(8);
    expect(new Date(days[0]!).toISOString()).toBe("2026-12-09T05:00:00.000Z");
  });
});

describe("formatCustomRange", () => {
  it("is compact, with the year only when needed", () => {
    const from = Date.parse("2026-12-09T22:31:00Z");
    const to = Date.parse("2026-12-16T22:31:00Z");
    expect(formatCustomRange(from, to, NOW, "en-US", "UTC").replace(/ /g, " ")).toBe("Dec 9, 10:31 PM – Dec 16, 10:31 PM");
    expect(formatCustomRange(Date.parse("2025-12-30T00:00:00Z"), to, NOW, "en-US", "UTC").replace(/ /g, " ")).toBe(
      "Dec 30, 2025, 12:00 AM – Dec 16, 2026, 10:31 PM",
    );
  });
});

describe("server bucket", () => {
  const hotCutoff = NOW - 14 * DAY;
  it("parses the bucket param, defaulting to day", () => {
    expect(["minute", "5min", "hour", "day", "week", undefined].map(parseBucket)).toEqual(["minute", "5min", "hour", "day", "day", "day"]);
  });
  it("serves sub-hour buckets only inside the hot window and for short ranges", () => {
    expect(effectiveBucket("minute", NOW - 5 * MIN, NOW, hotCutoff)).toBe("minute");
    expect(effectiveBucket("5min", NOW - 3 * HOUR, NOW, hotCutoff)).toBe("5min");
    expect(effectiveBucket("5min", hotCutoff - HOUR, hotCutoff + 2 * HOUR, hotCutoff)).toBe("hour");
    expect(effectiveBucket("minute", NOW - MAX_FINE_SPAN_MS - 1, NOW, hotCutoff)).toBe("hour");
    expect(effectiveBucket("day", 0, NOW, hotCutoff)).toBe("day");
    expect(effectiveBucket("hour", 0, NOW, hotCutoff)).toBe("hour");
  });
});
