/**
 * Langfuse mirror. Requests whose public key is listed in MIRROR_PUBLIC_KEYS are also
 * forwarded, unchanged and with the same Basic auth, to MIRROR_BASE_URL (Langfuse) in the
 * background. BeeTrace's own response never waits on or depends on the mirror.
 *
 * This exists because some clients (T3 Code's Claude/Codex/Pi, Antigravity) send only to
 * BeeTrace, while their Langfuse projects should keep receiving the same traces. Keys are
 * shared between the two, so the original Authorization header works on both sides.
 * Do not list a key whose client already sends to Langfuse itself, or Langfuse gets it twice.
 */
import type { Context } from "hono";
import { parseBasic } from "../auth";
import type { Env } from "../env";

export function mirrorKeys(env: Env): Set<string> {
  return new Set(
    (env.MIRROR_PUBLIC_KEYS ?? "")
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean),
  );
}

export function shouldMirror(env: Env, authorization: string | undefined): boolean {
  if (!env.MIRROR_BASE_URL) return false;
  const creds = parseBasic(authorization);
  return creds !== null && mirrorKeys(env).has(creds.publicKey);
}

/** Forward one ingest request to the mirror. Call only after the request authenticated. */
export function mirror(
  c: Context<{ Bindings: Env }>,
  path: string,
  /** The body, or a function that opens it as a stream (large uploads, read back from R2). */
  body: Uint8Array | string | (() => Promise<ReadableStream | null>),
  contentType: string,
  contentEncoding: string | null,
): void {
  const authorization = c.req.header("authorization");
  if (!shouldMirror(c.env, authorization)) return;
  const target = `${c.env.MIRROR_BASE_URL!.replace(/\/+$/, "")}${path}`;
  const headers: Record<string, string> = {
    authorization: authorization!,
    "content-type": contentType,
    "user-agent": "BeeTrace-mirror/1",
  };
  if (contentEncoding) headers["content-encoding"] = contentEncoding;
  // Langfuse's own headers (x-langfuse-ingestion-version, x-langfuse-sdk-*) change how it ingests.
  c.req.raw.headers.forEach((value, name) => {
    if (name.toLowerCase().startsWith("x-langfuse-")) headers[name.toLowerCase()] = value;
  });
  const send = async () => {
    if (typeof body !== "function") return fetch(target, { method: "POST", headers, body });
    const stream = await body();
    if (!stream) throw new Error("stored upload not found");
    return fetch(target, { method: "POST", headers, body: stream, duplex: "half" } as RequestInit);
  };
  const task = send()
    .then(async (res) => {
      if (!res.ok) console.error(`mirror ${target} -> HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    })
    .catch((err) => console.error(`mirror ${target} failed: ${err}`));
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    // No execution context (tests): the promise still runs.
  }
}
