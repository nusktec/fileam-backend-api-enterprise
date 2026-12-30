import crypto from "crypto";
import {
  generateS3Url,
  getPresignedUrl,
  isS3Configured,
  S3_CONFIG,
} from "../config/s3";

export const SIGNED_FILE_TTL_SECONDS = 15 * 60;

function signingSecret(): string {
  return process.env.JWT_SECRET || process.env.AI_SERVICE_SECRET || "fileam-file-sign";
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseHttpUrl(raw: string): URL | null {
  if (!/^https?:\/\//i.test(raw)) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

const HTTP_PREFIX_RE = /^https?:\/\/([^/?#\s]+)(\/.*)?$/i;
const FALLBACK_SIGNED_PATH_RE = /^\/api\/v[^/]+\/media\/signed$/;

const publicBase = (() => {
  const u = parseHttpUrl(S3_CONFIG.BUCKET_URL || "");
  return u ? { host: u.host.toLowerCase(), path: u.pathname.replace(/\/$/, "") } : null;
})();
const endpointHost = parseHttpUrl(S3_CONFIG.ENDPOINT || "")?.host.toLowerCase() ?? null;
const bucketName = S3_CONFIG.BUCKET_NAME || "";

type StoredFileRef = {
  key: string;
  /** Expiry (ms since epoch) when the URL is already a signed link. */
  signedUntil: number | null;
};

function presignedExpiry(u: URL): number {
  const date = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(
    u.searchParams.get("X-Amz-Date") ?? "",
  );
  const ttl = Number(u.searchParams.get("X-Amz-Expires"));
  if (!date || !Number.isFinite(ttl)) return 0;
  const [, y, mo, d, h, mi, s] = date.map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, s) + ttl * 1000;
}

/**
 * Recognises URLs that point at this app's bucket. Unlike extractStorageKey,
 * foreign URLs and bare keys return null.
 */
function parseStoredFileUrl(value: string): StoredFileRef | null {
  const raw = value.trim();
  const m = HTTP_PREFIX_RE.exec(raw);
  if (!m || !m[2]) return null;
  const host = m[1].toLowerCase();
  // generateS3Url appends the key unencoded, so read the raw remainder.
  const rest = m[2];

  const canonical = (key: string): StoredFileRef | null =>
    key ? { key: safeDecode(key), signedUntil: null } : null;

  if (publicBase && host === publicBase.host) {
    if (!rest.startsWith(publicBase.path + "/")) return null;
    return canonical(rest.slice(publicBase.path.length + 1));
  }
  if (host.endsWith(".r2.dev")) return canonical(rest.slice(1));

  if (host.endsWith(".r2.cloudflarestorage.com")) {
    const u = parseHttpUrl(raw);
    if (!u || !bucketName) return null;
    const signed = u.searchParams.has("X-Amz-Signature");
    const path = signed ? u.pathname : rest;
    let key: string | null = null;
    if (host === endpointHost) {
      const prefix = `/${bucketName}/`;
      if (path.startsWith(prefix)) key = path.slice(prefix.length);
    } else if (
      host === `${bucketName}.r2.cloudflarestorage.com`.toLowerCase() ||
      (endpointHost && host === `${bucketName}.${endpointHost}`.toLowerCase())
    ) {
      key = path.slice(1);
    }
    if (!key) return null;
    return { key: safeDecode(key), signedUntil: signed ? presignedExpiry(u) : null };
  }

  if (rest.includes("/media/signed?")) {
    const u = parseHttpUrl(raw);
    if (!u || !FALLBACK_SIGNED_PATH_RE.test(u.pathname)) return null;
    const key = u.searchParams.get("key");
    const exp = Number(u.searchParams.get("exp"));
    const sig = u.searchParams.get("sig");
    if (!key || !sig || !Number.isFinite(exp)) return null;
    if (!tokenMatches(key, exp, sig)) return null;
    return { key, signedUntil: exp * 1000 };
  }
  return null;
}

/** Storage key for a URL in this app's bucket, or null for anything else. */
export function storedFileKey(url: string | null | undefined): string | null {
  return url ? (parseStoredFileUrl(url)?.key ?? null) : null;
}

export function extractStorageKey(urlOrKey: string | null | undefined): string | null {
  const raw = (urlOrKey ?? "").trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) return raw.replace(/^\//, "");
  const known = storedFileKey(raw);
  if (known) return known;
  try {
    const u = new URL(raw);
    const publicBase = (S3_CONFIG.BUCKET_URL || "").replace(/\/$/, "");
    if (publicBase && raw.startsWith(publicBase + "/")) {
      return decodeURIComponent(raw.slice(publicBase.length + 1));
    }
    const path = u.pathname.replace(/^\//, "");
    if (path.startsWith(`${S3_CONFIG.BUCKET_NAME}/`)) {
      return decodeURIComponent(path.slice(S3_CONFIG.BUCKET_NAME.length + 1));
    }
    return decodeURIComponent(path);
  } catch {
    return null;
  }
}

function hmacToken(key: string, exp: number): string {
  return crypto
    .createHmac("sha256", signingSecret())
    .update(`${key}:${exp}`)
    .digest("hex");
}

function tokenMatches(key: string, exp: number, sig: string): boolean {
  const expected = hmacToken(key, exp);
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
  } catch {
    return false;
  }
}

export function verifySignedFileToken(
  key: string,
  expRaw: string | undefined,
  sig: string | undefined,
): boolean {
  const exp = Number(expRaw);
  if (!key || !sig || !Number.isFinite(exp)) return false;
  if (exp * 1000 < Date.now()) return false;
  return tokenMatches(key, exp, sig);
}

async function signKey(key: string): Promise<string> {
  const presigned = isS3Configured()
    ? await getPresignedUrl(key, SIGNED_FILE_TTL_SECONDS)
    : null;
  if (presigned) return presigned;
  const exp = Math.floor(Date.now() / 1000) + SIGNED_FILE_TTL_SECONDS;
  const sig = hmacToken(key, exp);
  const base = (process.env.BASE_URL || "http://localhost:3000").replace(/\/$/, "");
  const version = process.env.API_VERSION || "1";
  return `${base}/api/v${version}/media/signed?key=${encodeURIComponent(key)}&exp=${exp}&sig=${sig}`;
}

/** Signed link that expires in about 15 minutes. */
export async function toSignedFileUrl(
  urlOrKey: string | null | undefined,
): Promise<string | null> {
  const key = extractStorageKey(urlOrKey);
  if (!key) return urlOrKey ?? null;
  return signKey(key);
}

export async function signUrlFields<T extends Record<string, unknown>>(
  row: T,
  fields: Array<keyof T>,
): Promise<T> {
  const next = { ...row };
  for (const field of fields) {
    const value = next[field];
    if (typeof value === "string" && value.trim()) {
      (next as Record<string, unknown>)[field as string] =
        (await toSignedFileUrl(value)) ?? value;
    }
  }
  return next;
}

/* ---------- Bulk rewriting for API payloads ---------- */

const MAX_REMEMBERED = 5000;
/** key -> the exact URL stored in the DB, so echoed links round-trip unchanged. */
const storedUrlByKey = new Map<string, string>();
const signedCache = new Map<string, { url: string; reuseUntil: number }>();
const SIGNED_REUSE_MS = 60 * 1000;
const MIN_REMAINING_MS = 60 * 1000;

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.size >= MAX_REMEMBERED && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function canonicalUrlForKey(key: string): string {
  return storedUrlByKey.get(key) ?? generateS3Url(key);
}

/** Maps a signed link for our bucket back to the canonical stored URL. */
export function toCanonicalFileUrl(value: string): string {
  const ref = parseStoredFileUrl(value);
  if (!ref || ref.signedUntil == null) return value;
  return canonicalUrlForKey(ref.key);
}

const EMBEDDED_URL_RE = /https?:\/\/[^\s"'<>\\,;]+/gi;

function mayContainFileUrl(value: string): boolean {
  if (value.length < 12 || value.indexOf("://") < 0) return false;
  return (
    /r2\.dev|cloudflarestorage\.com|\/media\/signed/i.test(value) ||
    (publicBase != null && value.toLowerCase().includes(publicBase.host))
  );
}

/** Whole-string match first: stored keys may contain spaces. */
function wholeFileUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!/^https?:\/\/\S/i.test(trimmed) || /[\r\n]/.test(trimmed)) return null;
  if (/https?:\/\//i.test(trimmed.slice(8))) return null;
  return parseStoredFileUrl(trimmed) ? trimmed : null;
}

function mapFileUrls(value: string, fn: (url: string) => string): string {
  if (!mayContainFileUrl(value)) return value;
  const whole = wholeFileUrl(value);
  if (whole) return fn(whole);
  return value.replace(EMBEDDED_URL_RE, (match) => {
    const url = match.replace(/[.)\]]+$/, "");
    return parseStoredFileUrl(url) ? fn(url) + match.slice(url.length) : match;
  });
}

async function cachedSignedUrl(key: string): Promise<string> {
  const now = Date.now();
  const hit = signedCache.get(key);
  if (hit && hit.reuseUntil > now) return hit.url;
  const url = await signKey(key);
  remember(signedCache, key, { url, reuseUntil: now + SIGNED_REUSE_MS });
  return url;
}

function keyNeedingSignature(url: string): string | null {
  const ref = parseStoredFileUrl(url);
  if (!ref) return null;
  if (ref.signedUntil == null) {
    remember(storedUrlByKey, ref.key, url);
    return ref.key;
  }
  // Keep links that are still valid (e.g. longer-lived /media/presigned links).
  return ref.signedUntil - Date.now() > MIN_REMAINING_MS ? null : ref.key;
}

/**
 * Serialises a payload, replacing bucket URLs with signed links.
 * Returns null when nothing needs rewriting. The input is never mutated.
 */
export async function serializeWithSignedFileUrls(
  payload: unknown,
  keys?: Set<string>,
): Promise<string | null> {
  const pending = keys ?? collectKeysNeedingSignature(payload);
  if (pending.size === 0) return null;
  const signed = new Map<string, string>();
  await Promise.all(
    Array.from(pending).map(async (key) => {
      signed.set(key, await cachedSignedUrl(key));
    }),
  );
  return JSON.stringify(payload, (_k, v) =>
    typeof v === "string"
      ? mapFileUrls(v, (url) => {
          const key = keyNeedingSignature(url);
          return (key && signed.get(key)) || url;
        })
      : v,
  );
}

export function scanForFileUrls(payload: unknown): {
  json: string | undefined;
  keys: Set<string>;
} {
  const keys = new Set<string>();
  const json = JSON.stringify(payload, (_k, v) => {
    if (typeof v === "string") {
      mapFileUrls(v, (url) => {
        const key = keyNeedingSignature(url);
        if (key) keys.add(key);
        return url;
      });
    }
    return v;
  });
  return { json, keys };
}

export function collectKeysNeedingSignature(payload: unknown): Set<string> {
  return scanForFileUrls(payload).keys;
}

/** Serialises a payload with bucket URLs masked (used for error bodies that echo input). */
export function serializeWithMaskedFileUrls(payload: unknown): string {
  return JSON.stringify(payload, (_k, v) =>
    typeof v === "string" ? mapFileUrls(v, () => "[file link hidden]") : v,
  );
}

export async function withSignedFileUrls<T>(payload: T): Promise<T> {
  const json = await serializeWithSignedFileUrls(payload);
  return json == null ? payload : (JSON.parse(json) as T);
}

/** In-place rewrite of signed links in a request body back to canonical URLs. */
export function normalizeSignedFileUrlsInPlace(node: unknown, depth = 0): void {
  if (node == null || typeof node !== "object" || depth > 50) return;
  if (Buffer.isBuffer(node)) return;
  const obj = node as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (typeof v === "string") {
      if (v.indexOf("X-Amz-Signature") >= 0 || v.indexOf("/media/signed?") >= 0) {
        const next = mapFileUrls(v, toCanonicalFileUrl);
        if (next !== v) obj[k] = next;
      }
    } else if (v && typeof v === "object") {
      normalizeSignedFileUrlsInPlace(v, depth + 1);
    }
  }
}
