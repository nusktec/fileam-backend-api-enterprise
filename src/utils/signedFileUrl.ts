import crypto from "crypto";
import { getPresignedUrl, S3_CONFIG } from "../config/s3";

export const SIGNED_FILE_TTL_SECONDS = 15 * 60;

function signingSecret(): string {
  return process.env.JWT_SECRET || process.env.AI_SERVICE_SECRET || "fileam-file-sign";
}

export function extractStorageKey(urlOrKey: string | null | undefined): string | null {
  const raw = (urlOrKey ?? "").trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) return raw.replace(/^\//, "");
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

export function verifySignedFileToken(
  key: string,
  expRaw: string | undefined,
  sig: string | undefined,
): boolean {
  const exp = Number(expRaw);
  if (!key || !sig || !Number.isFinite(exp)) return false;
  if (exp * 1000 < Date.now()) return false;
  const expected = hmacToken(key, exp);
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
  } catch {
    return false;
  }
}

/** Signed link that expires in about 15 minutes. */
export async function toSignedFileUrl(
  urlOrKey: string | null | undefined,
): Promise<string | null> {
  const key = extractStorageKey(urlOrKey);
  if (!key) return urlOrKey ?? null;
  const presigned = await getPresignedUrl(key, SIGNED_FILE_TTL_SECONDS);
  if (presigned) return presigned;
  const exp = Math.floor(Date.now() / 1000) + SIGNED_FILE_TTL_SECONDS;
  const sig = hmacToken(key, exp);
  const base = (process.env.BASE_URL || "http://localhost:3000").replace(/\/$/, "");
  return `${base}/api/v1/media/signed?key=${encodeURIComponent(key)}&exp=${exp}&sig=${sig}`;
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
