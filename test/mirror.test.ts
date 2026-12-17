import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { mirror, shouldMirror } from "../src/ingest/mirror";

const basic = (pk: string, sk = "sk-lf-secret") => "Basic " + btoa(`${pk}:${sk}`);
const env = {
  MIRROR_BASE_URL: "https://fuse.example/",
  MIRROR_PUBLIC_KEYS: "pk-lf-t3code, pk-lf-agy",
} as unknown as Env;

function ctx(authorization: string, e: Env = env) {
  const waits: Promise<unknown>[] = [];
  const c = {
    env: e,
    req: {
      header: (name: string) => (name === "authorization" ? authorization : undefined),
      raw: new Request("https://trace.example/x", {
        headers: { authorization, "x-langfuse-ingestion-version": "4", "x-other": "no" },
      }),
    },
    executionCtx: { waitUntil: (p: Promise<unknown>) => waits.push(p) },
  };
  return { c: c as never, waits };
}

afterEach(() => vi.unstubAllGlobals());

describe("Langfuse mirror", () => {
  it("only mirrors listed public keys, and only when a target is set", () => {
    expect(shouldMirror(env, basic("pk-lf-t3code"))).toBe(true);
    expect(shouldMirror(env, basic("pk-lf-agy"))).toBe(true);
    expect(shouldMirror(env, basic("pk-lf-claude-code-org"))).toBe(false);
    expect(shouldMirror(env, undefined)).toBe(false);
    expect(shouldMirror({ ...env, MIRROR_BASE_URL: undefined } as Env, basic("pk-lf-t3code"))).toBe(false);
  });

  it("forwards the same body, auth and encoding to the mirror path", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => (calls.push({ url, init }), new Response("{}"))));
    const auth = basic("pk-lf-t3code");
    const body = new Uint8Array([1, 2, 3]);
    const { c, waits } = ctx(auth);
    mirror(c, "/api/public/otel/v1/traces", body, "application/x-protobuf", "gzip");
    await Promise.all(waits);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://fuse.example/api/public/otel/v1/traces");
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h.authorization).toBe(auth);
    expect(h["content-type"]).toBe("application/x-protobuf");
    expect(h["content-encoding"]).toBe("gzip");
    expect(h["x-langfuse-ingestion-version"]).toBe("4");
    expect(h["x-other"]).toBeUndefined();
    expect(calls[0]!.init.body).toBe(body);
  });

  it("does nothing for unlisted keys and swallows mirror failures", async () => {
    const f = vi.fn(async () => {
      throw new Error("down");
    });
    vi.stubGlobal("fetch", f);
    const other = ctx(basic("pk-lf-other"));
    mirror(other.c, "/api/public/ingestion", "{}", "application/json", null);
    expect(f).not.toHaveBeenCalled();
    const listed = ctx(basic("pk-lf-agy"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    mirror(listed.c, "/api/public/ingestion", "{}", "application/json", null);
    await expect(Promise.all(listed.waits)).resolves.toBeDefined();
    expect(f).toHaveBeenCalledOnce();
  });
});
