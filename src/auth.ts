import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Env } from "./env";

const enc = new TextEncoder();

export async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(data));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function randomToken(bytes = 24): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashSecret(secret: string, scheme: string, env: Env): Promise<string | null> {
  if (scheme === "sha256") return sha256Hex(secret);
  if (scheme === "langfuse") {
    if (!env.LANGFUSE_SALT) return null;
    return sha256Hex(secret + (await sha256Hex(env.LANGFUSE_SALT)));
  }
  return null;
}

// ------------------------------------------------------------------ project keys (ingestion)

interface CachedKey {
  projectId: string;
  secretHash: string;
  scheme: string;
  expires: number;
}

const keyCache = new Map<string, CachedKey | null>();
const KEY_TTL_MS = 60_000;

export function parseBasic(header: string | undefined): { publicKey: string; secretKey: string } | null {
  if (!header) return null;
  const [scheme, value] = header.split(" ", 2);
  if (!scheme || !value) return null;
  if (scheme.toLowerCase() === "basic") {
    try {
      const decoded = atob(value.trim());
      const idx = decoded.indexOf(":");
      if (idx <= 0) return null;
      return { publicKey: decoded.slice(0, idx), secretKey: decoded.slice(idx + 1) };
    } catch {
      return null;
    }
  }
  return null;
}

/** Resolves the project for an ingestion request authenticated with HTTP Basic (public:secret key). */
export async function authenticateProject(env: Env, authorization: string | undefined): Promise<string | null> {
  const creds = parseBasic(authorization);
  if (!creds) return null;
  const now = Date.now();
  let entry = keyCache.get(creds.publicKey);
  if (entry === undefined || (entry && entry.expires < now)) {
    const row = await env.DB.prepare(`SELECT project_id, secret_hash, hash_scheme FROM api_keys WHERE public_key = ?`)
      .bind(creds.publicKey)
      .first<{ project_id: string; secret_hash: string; hash_scheme: string }>();
    entry = row
      ? { projectId: row.project_id, secretHash: row.secret_hash, scheme: row.hash_scheme, expires: now + KEY_TTL_MS }
      : null;
    if (keyCache.size > 1000) keyCache.clear();
    keyCache.set(creds.publicKey, entry);
  }
  if (!entry) return null;
  const hash = await hashSecret(creds.secretKey, entry.scheme, env);
  return hash !== null && timingSafeEqual(hash, entry.secretHash) ? entry.projectId : null;
}

export function forgetKey(publicKey: string): void {
  keyCache.delete(publicKey);
}

// ------------------------------------------------------------------ dashboard session

const SESSION_COOKIE = "lf_session";
const SESSION_DAYS = 30;

async function hmacKey(env: Env): Promise<CryptoKey> {
  const material = await sha256Hex(`beetrace-session:${env.ADMIN_PASSWORD ?? ""}`);
  return crypto.subtle.importKey("raw", enc.encode(material), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

async function sign(env: Env, payload: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function createSession(c: Context<{ Bindings: Env }>): Promise<void> {
  const expires = Date.now() + SESSION_DAYS * 86_400_000;
  const payload = String(expires);
  setCookie(c, SESSION_COOKIE, `${payload}.${await sign(c.env, payload)}`, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_DAYS * 86_400,
  });
}

export function clearSession(c: Context<{ Bindings: Env }>): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

async function validSession(c: Context<{ Bindings: Env }>): Promise<boolean> {
  const cookie = getCookie(c, SESSION_COOKIE);
  if (!cookie) return false;
  const [payload, sig] = cookie.split(".", 2);
  if (!payload || !sig || Number(payload) < Date.now()) return false;
  return timingSafeEqual(await sign(c.env, payload), sig);
}

export function checkPassword(env: Env, password: string): boolean {
  return Boolean(env.ADMIN_PASSWORD) && timingSafeEqual(password, env.ADMIN_PASSWORD!);
}

/** Dashboard API guard: session cookie, or `Authorization: Bearer <ADMIN_PASSWORD>` for scripts. */
export const requireAdmin: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  if (!c.env.ADMIN_PASSWORD) return c.json({ error: "ADMIN_PASSWORD is not configured" }, 503);
  const auth = c.req.header("authorization");
  if (auth?.toLowerCase().startsWith("bearer ") && checkPassword(c.env, auth.slice(7).trim())) return next();
  if (await validSession(c)) return next();
  return c.json({ error: "unauthorized" }, 401);
};
