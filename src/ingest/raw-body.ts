/**
 * Stores an upload in R2 while it is still arriving, so a 60 MB request never sits in memory
 * (Workers have 128 MB, shared by everything running in the same isolate).
 */

/** R2 multipart parts must be equal in size, except the last, and at least 5 MiB. */
export const PART_BYTES = 5 * 1024 * 1024;

export type StoredBody =
  | { status: "stored"; size: number; /** The body itself, when it fit in one part. */ bytes: Uint8Array | null }
  | { status: "empty" }
  | { status: "too_large" };

export async function storeBody(
  bucket: R2Bucket,
  key: string,
  body: ReadableStream<Uint8Array> | null,
  options: R2PutOptions & R2MultipartOptions,
  maxBytes: number,
): Promise<StoredBody> {
  if (!body) return { status: "empty" };
  const reader = body.getReader();
  let chunks: Uint8Array[] = [];
  let buffered = 0;
  let size = 0;
  let upload: R2MultipartUpload | null = null;
  const parts: R2UploadedPart[] = [];

  /** Takes the first n buffered bytes. */
  const take = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    let at = 0;
    const rest: Uint8Array[] = [];
    for (const c of chunks) {
      const use = Math.min(c.length, n - at);
      out.set(c.subarray(0, use), at);
      at += use;
      if (use < c.length) rest.push(c.subarray(use));
    }
    chunks = rest;
    buffered -= n;
    return out;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      buffered += value.length;
      size += value.length;
      if (size > maxBytes) {
        await upload?.abort();
        await reader.cancel().catch(() => {});
        return { status: "too_large" };
      }
      while (buffered > PART_BYTES) {
        upload ??= await bucket.createMultipartUpload(key, options);
        parts.push(await upload.uploadPart(parts.length + 1, take(PART_BYTES)));
      }
    }
    if (size === 0) return { status: "empty" };
    const last = take(buffered);
    if (!upload) {
      await bucket.put(key, last, options);
      return { status: "stored", size, bytes: last };
    }
    parts.push(await upload.uploadPart(parts.length + 1, last));
    await upload.complete(parts);
    return { status: "stored", size, bytes: null };
  } catch (err) {
    // Leaves no half-written object behind; the client gets an error and sends the upload again.
    await upload?.abort().catch(() => {});
    throw err;
  }
}
