/**
 * Chart bucket sizes for /api/overview.
 *
 * "hour" and "day" come from the hourly rollups (kept forever). "minute" and "5min" can't: they
 * are summed from the spans in the store, which cover the hot window (HOT_DAYS, less for a
 * store that is nearly full). A sub-hour request that reaches past the hot window, or spans more than
 * MAX_FINE_SPAN_MS, is served with hour buckets instead and the response says so.
 */
export type Bucket = "minute" | "5min" | "hour" | "day";

export const BUCKET_MS: Record<Bucket, number> = {
  minute: 60_000,
  "5min": 300_000,
  hour: 3_600_000,
  day: 86_400_000,
};

/** Longest range served with sub-hour buckets (every observation in it is read). */
export const MAX_FINE_SPAN_MS = 6 * 3_600_000;

export function parseBucket(v: string | undefined): Bucket {
  return v === "minute" || v === "5min" || v === "hour" ? v : "day";
}

export function isSubHour(b: Bucket): boolean {
  return b === "minute" || b === "5min";
}

/** The bucket actually served for a request, given where the hot window starts. */
export function effectiveBucket(requested: Bucket, from: number, to: number, hotCutoff: number): Bucket {
  if (!isSubHour(requested)) return requested;
  if (from < hotCutoff || to - from > MAX_FINE_SPAN_MS) return "hour";
  return requested;
}
