/**
 * Time ranges, kept in the URL so links can be shared and reloads keep the range:
 *   ?range=7d                   a preset ("past 7 days", relative to now)
 *   ?from=<ms>&to=<ms>          a custom range (epoch milliseconds)
 * Old links with ?range=24h still work (it is now "1d").
 *
 * No React or DOM here, so the tests in test/ can import it.
 */

/** Chart bucket sizes, as /api/overview takes them (see src/store/buckets.ts). */
export type Bucket = "minute" | "5min" | "hour" | "day";

export const BUCKET_MS: Record<Bucket, number> = {
  minute: 60_000,
  "5min": 300_000,
  hour: 3_600_000,
  day: 86_400_000,
};

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

export const PRESETS = [
  { key: "5m", label: "Past 5 min", ms: 5 * MIN },
  { key: "30m", label: "Past 30 min", ms: 30 * MIN },
  { key: "1h", label: "Past 1 hour", ms: HOUR },
  { key: "3h", label: "Past 3 hours", ms: 3 * HOUR },
  { key: "1d", label: "Past 1 day", ms: DAY },
  { key: "7d", label: "Past 7 days", ms: 7 * DAY },
  { key: "30d", label: "Past 30 days", ms: 30 * DAY },
  { key: "90d", label: "Past 90 days", ms: 90 * DAY },
  { key: "1y", label: "Past 1 year", ms: 365 * DAY },
] as const;

export type PresetKey = (typeof PRESETS)[number]["key"];

/** Keys from older links. */
const ALIASES: Record<string, PresetKey> = { "24h": "1d" };

export function presetFor(key: string | null | undefined): (typeof PRESETS)[number] | undefined {
  if (!key) return undefined;
  const k = ALIASES[key] ?? key;
  return PRESETS.find((p) => p.key === k);
}

/**
 * Bar size for a range, the same for presets and custom ranges: one-minute bars up to an hour
 * (5m, 30m, 1h), five-minute bars up to 4 hours (3h = 36 bars), hourly bars up to 2 days, then
 * days. Sub-hour bars only exist for the last HOT_DAYS; the API answers older ones by the hour.
 */
export function pickBucket(spanMs: number): Bucket {
  if (spanMs <= HOUR) return "minute";
  if (spanMs <= 4 * HOUR) return "5min";
  if (spanMs <= 2 * DAY) return "hour";
  return "day";
}

export interface TimeRange {
  /** The preset, or "custom" for ?from=&to=. */
  key: PresetKey | "custom";
  from: number;
  to: number;
  bucket: Bucket;
}

function msParam(v: string | null): number | null {
  if (v === null || !/^\d{1,15}$/.test(v)) return null;
  return Number(v);
}

/** Reads the range from URL params; presets end at `now` rounded up to the minute (a stable query key). */
export function parseRange(params: URLSearchParams, defaultKey: PresetKey, now: number): TimeRange {
  const from = msParam(params.get("from"));
  const to = msParam(params.get("to"));
  if (from !== null && to !== null && from < to) return { key: "custom", from, to, bucket: pickBucket(to - from) };
  const preset = presetFor(params.get("range")) ?? presetFor(defaultKey)!;
  const end = Math.ceil(now / MIN) * MIN;
  return { key: preset.key, from: end - preset.ms, to: end, bucket: pickBucket(preset.ms) };
}

/** The URL params for a range, keeping every other param. */
export function withRange(prev: URLSearchParams, next: PresetKey | { from: number; to: number }): URLSearchParams {
  const out = new URLSearchParams(prev);
  out.delete("range");
  out.delete("from");
  out.delete("to");
  if (typeof next === "string") out.set("range", next);
  else {
    out.set("from", String(Math.round(next.from)));
    out.set("to", String(Math.round(next.to)));
  }
  return out;
}

/** "Dec 9, 10:31 PM – Dec 16, 10:31 PM"; the year is added when either end is not in the current year. */
export function formatCustomRange(from: number, to: number, now: number, locale?: string, timeZone?: string): string {
  const year = (ms: number) => new Date(ms).toLocaleString("en-US", { year: "numeric", timeZone });
  const withYear = year(from) !== year(now) || year(to) !== year(now);
  const fmt = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: withYear ? "numeric" : undefined,
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  });
  return `${fmt.format(from)} – ${fmt.format(to)}`;
}

/** Bucket starts covering [from, to); day buckets start at local midnight (matches the API's tz param). */
export function bucketsBetween(from: number, to: number, bucket: Bucket, tzOffsetMin = new Date().getTimezoneOffset()): number[] {
  const size = BUCKET_MS[bucket];
  const shift = bucket === "day" ? tzOffsetMin * 60_000 : 0;
  const out: number[] = [];
  for (let t = Math.floor((from - shift) / size) * size + shift; t < to && out.length < 2000; t += size) out.push(t);
  return out;
}
