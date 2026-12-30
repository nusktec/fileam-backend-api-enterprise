import crypto from "crypto";
import { prisma } from "../config/database";
import { getS3ObjectSize, isS3Configured, MEDIA_CONFIG } from "../config/s3";
import { getRemoteFileSize } from "./remoteFileSize";
import { storedFileKey } from "./signedFileUrl";

const MAX_CONCURRENT_LOOKUPS = 10;
const MAX_CACHE_ENTRIES = 10000;
const HIT_TTL_MS = 6 * 60 * 60 * 1000;
const MISS_TTL_MS = 5 * 60 * 1000;
/** Upper bound on how long one batch waits; unfinished lookups still fill the cache. */
const BATCH_BUDGET_MS = 8000;

const cache = new Map<string, { bytes: number | null; expires: number }>();
const inFlight = new Map<string, Promise<number | null>>();
const queue: Array<() => void> = [];
let active = 0;

function cacheSize(key: string, bytes: number | null): void {
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, {
    bytes,
    expires: Date.now() + (bytes == null ? MISS_TTL_MS : HIT_TTL_MS),
  });
}

const bucketId = (key: string) => `bucket:${key}`;
const rowId = (id: string) => crypto.createHash("sha256").update(id).digest("hex");

async function persistSize(id: string, bytes: number): Promise<void> {
  cacheSize(id, bytes);
  const row = { bytes: BigInt(bytes), measuredAt: new Date() };
  await prisma.storedFileSize
    .upsert({ where: { id: rowId(id) }, create: { id: rowId(id), ...row }, update: row })
    .catch((err) => console.error("Failed to store file size:", err?.message ?? err));
}

/** Records the size of a freshly uploaded bucket object. */
export function rememberFileSize(key: string, bytes: number): Promise<void> {
  return persistSize(bucketId(key), bytes);
}

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT_LOOKUPS) {
    await new Promise<void>((resolve) => queue.push(resolve));
  } else {
    active++;
  }
  try {
    return await fn();
  } finally {
    const next = queue.shift();
    if (next) next();
    else active--;
  }
}

function lookup(id: string, measure: () => Promise<number | null>): Promise<number | null> {
  const hit = cache.get(id);
  if (hit && hit.expires > Date.now()) return Promise.resolve(hit.bytes);
  const running = inFlight.get(id);
  if (running) return running;
  const p = withSlot(measure)
    .catch(() => null)
    .then(async (bytes) => {
      if (bytes == null) cacheSize(id, null);
      else await persistSize(id, bytes);
      inFlight.delete(id);
      return bytes;
    });
  inFlight.set(id, p);
  return p;
}

const UPLOAD_FOLDERS: readonly string[] = Object.keys(MEDIA_CONFIG.UPLOAD_FOLDERS).map(
  (k) => MEDIA_CONFIG.UPLOAD_FOLDERS[k as keyof typeof MEDIA_CONFIG.UPLOAD_FOLDERS],
);

/** Bucket key for a stored URL or a bare key inside one of our upload folders. */
export function fileKeyForSize(url: string | null | undefined): string | null {
  const raw = (url ?? "").trim();
  if (!raw) return null;
  const key = storedFileKey(raw);
  if (key) return key;
  const media = /\/media\/(?:view|presigned)\?([^#]*)/.exec(raw);
  if (media) return new URLSearchParams(media[1]).get("key") || null;
  const bare = raw.replace(/^\//, "");
  return UPLOAD_FOLDERS.some((f) => bare.startsWith(`${f}/`)) ? bare : null;
}

/** Same file regardless of how its URL was written. */
export function fileIdentity(url: string | null | undefined): string | null {
  const raw = (url ?? "").trim();
  if (!raw) return null;
  const key = fileKeyForSize(raw);
  return key ? bucketId(key) : `url:${raw}`;
}

function dataUriSize(url: string): number | null {
  const m = /^data:[^,]*?(;base64)?,/i.exec(url);
  if (!m) return null;
  const body = url.slice(m[0].length);
  try {
    return m[1]
      ? Buffer.from(body, "base64").length
      : Buffer.byteLength(decodeURIComponent(body));
  } catch {
    return null;
  }
}

async function loadPersisted(ids: string[]): Promise<void> {
  const wanted = ids.filter((id) => !((cache.get(id)?.expires ?? 0) > Date.now()));
  if (wanted.length === 0) return;
  const byRow = new Map(wanted.map((id) => [rowId(id), id]));
  const rows = await prisma.storedFileSize
    .findMany({ where: { id: { in: [...byRow.keys()] } } })
    .catch(() => []);
  for (const r of rows) cacheSize(byRow.get(r.id)!, Number(r.bytes));
}

/**
 * Actual byte size of files: recorded sizes first, then the bucket object or
 * the public host. Unreachable files resolve to null.
 */
export async function getFileSizes(
  urls: Array<string | null | undefined>,
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const pending: Array<{ url: string; id: string; measure: () => Promise<number | null> }> = [];
  for (const url of urls) {
    if (!url || out.has(url)) continue;
    out.set(url, null);
    const raw = url.trim();
    const inline = dataUriSize(raw);
    if (inline != null) {
      out.set(url, inline);
      continue;
    }
    const id = fileIdentity(raw);
    if (!id) continue;
    const key = fileKeyForSize(raw);
    if (key) {
      pending.push({
        url,
        id,
        measure: () => (isS3Configured() ? getS3ObjectSize(key) : Promise.resolve(null)),
      });
    } else if (/^https?:\/\//i.test(raw)) {
      pending.push({ url, id, measure: () => getRemoteFileSize(raw) });
    }
  }
  if (pending.length > 0) {
    await loadPersisted([...new Set(pending.map((p) => p.id))]);
    const work = pending.map((p) =>
      lookup(p.id, p.measure).then((bytes) => {
        out.set(p.url, bytes);
      }),
    );
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(work),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, BATCH_BUDGET_MS);
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
  return new Map(out);
}

export async function getFileSize(url: string | null | undefined): Promise<number | null> {
  if (!url) return null;
  return (await getFileSizes([url])).get(url) ?? null;
}

const suppliedId = (userId: string, id: string) => `supplied:${userId}:${id}`;

/** Keeps a size the owner supplied for a file that has no vault row of its own. */
export async function rememberSuppliedFileSize(
  userId: string,
  url: string,
  kb: number,
): Promise<void> {
  const id = fileIdentity(url);
  if (id && kb > 0) await persistSize(suppliedId(userId, id), Math.round(kb * 1024));
}

/** Sizes (KB) the owner supplied, keyed by file identity. */
export async function getSuppliedFileSizes(
  userId: string,
  urls: Array<string | null | undefined>,
): Promise<Map<string, number>> {
  const byRow = new Map<string, string>();
  for (const url of urls) {
    const id = fileIdentity(url);
    if (id) byRow.set(rowId(suppliedId(userId, id)), id);
  }
  const out = new Map<string, number>();
  if (byRow.size === 0) return out;
  const rows = await prisma.storedFileSize
    .findMany({ where: { id: { in: [...byRow.keys()] } } })
    .catch(() => []);
  for (const r of rows) out.set(byRow.get(r.id)!, Math.ceil(Number(r.bytes) / 1024));
  return out;
}

/** Whole kilobytes, rounded up so a non-empty file is never 0 KB. */
export function bytesToKb(bytes: number): number {
  return Math.ceil(bytes / 1024);
}

/**
 * Size in bytes (exact when measured) and whole KB (stored value kept when set).
 * A file that cannot be reached and has no recorded size reports 0 with
 * fileSizeAvailable false.
 */
export function resolveFileSize(
  measured: number | null | undefined,
  storedKb: number | null | undefined,
): { fileSize: number; fileSizeKb: number; fileSizeAvailable: boolean } {
  if (measured != null) {
    return {
      fileSize: measured,
      fileSizeKb: storedKb != null && storedKb > 0 ? storedKb : bytesToKb(measured),
      fileSizeAvailable: true,
    };
  }
  if (storedKb != null && storedKb > 0) {
    return { fileSize: storedKb * 1024, fileSizeKb: storedKb, fileSizeAvailable: true };
  }
  return { fileSize: 0, fileSizeKb: 0, fileSizeAvailable: false };
}
