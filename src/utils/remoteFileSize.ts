import dns from "dns";
import http from "http";
import https from "https";
import net from "net";

const TIMEOUT_MS = 4000;
const MAX_REDIRECTS = 3;
const MAX_COUNTED_BYTES = 25 * 1024 * 1024;

const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as Array<[string, number]>) {
  blocked.addSubnet(addr, prefix, "ipv4");
}
// Only global unicast IPv6 is reachable, minus tunnelling and documentation ranges.
const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
blocked.addSubnet("2001::", 23, "ipv6");
blocked.addSubnet("2001:db8::", 32, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) {
    return globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
  }
  return false;
}

/** Resolves at connect time, so the checked address is the one used. */
const safeLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err, "", 4);
    if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) {
      return callback(new Error("Blocked address"), "", 4);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

function parseRemoteUrl(raw: string, base?: URL): URL | null {
  try {
    const u = new URL(raw, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.port && u.port !== "80" && u.port !== "443") return null;
    if (u.username || u.password) return null;
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host) && !isPublicAddress(host)) return null;
    return u;
  } catch {
    return null;
  }
}

type Probe = { bytes?: number; redirect?: string };

function contentLength(res: http.IncomingMessage): number | undefined {
  const raw = res.headers["content-length"];
  if (raw == null || !/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

function probe(url: URL, method: "HEAD" | "GET", signal: AbortSignal): Promise<Probe> {
  return new Promise((resolve) => {
    const client = url.protocol === "https:" ? https : http;
    const req = client.request(
      url,
      {
        method,
        signal,
        agent: false,
        lookup: safeLookup,
        headers: {
          "accept-encoding": "identity",
          "user-agent": "FileAm",
          ...(method === "GET" ? { range: "bytes=0-0" } : {}),
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const done = (p: Probe) => {
          resolve(p);
          res.destroy();
        };
        if (status >= 300 && status < 400 && res.headers.location) {
          return done({ redirect: res.headers.location });
        }
        if (status === 206) {
          const total = /\/(\d+)$/.exec(res.headers["content-range"] ?? "")?.[1];
          return done(total ? { bytes: Number(total) } : {});
        }
        if (status !== 200) return done({});
        const length = contentLength(res);
        if (method === "HEAD") return done(length ? { bytes: length } : {});
        if (length != null) return done({ bytes: length });
        let counted = 0;
        res.on("data", (chunk: Buffer) => {
          counted += chunk.length;
          if (counted > MAX_COUNTED_BYTES) done({});
        });
        res.on("end", () => resolve({ bytes: counted }));
        res.on("error", () => resolve({}));
        res.on("close", () => resolve({}));
      },
    );
    req.on("error", () => resolve({}));
    req.end();
  });
}

async function follow(start: URL, method: "HEAD" | "GET", signal: AbortSignal) {
  let url: URL | null = start;
  for (let i = 0; url && i <= MAX_REDIRECTS; i++) {
    const r = await probe(url, method, signal);
    if (!r.redirect) return r.bytes ?? null;
    url = parseRemoteUrl(r.redirect, url);
  }
  return null;
}

/** Byte size of a publicly hosted file. Private and internal addresses are refused. */
export async function getRemoteFileSize(raw: string): Promise<number | null> {
  const url = parseRemoteUrl(raw);
  if (!url) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return (
      (await follow(url, "HEAD", controller.signal)) ??
      (controller.signal.aborted ? null : await follow(url, "GET", controller.signal))
    );
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
