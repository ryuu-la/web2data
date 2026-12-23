import dns from 'node:dns/promises';
import net from 'node:net';

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function isBlockedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true;

  const ranges: Array<[string, number]> = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ];

  for (const [base, prefix] of ranges) {
    const baseInt = ipv4ToInt(base)!;
    const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
    if ((n & mask) === (baseInt & mask)) {
      return true;
    }
  }
  return false;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().split('%')[0];
  const version = net.isIP(ip);
  if (version === 0) return true;
  if (version === 4) return isBlockedIpv4(ip);

  // IPv6 checks
  if (ip === '::' || ip === '::1') return true;
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (net.isIP(tail) === 4) {
      return isBlockedIpv4(tail);
    }
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isBlockedIpv4(ipv4);
      }
    }
    return true;
  }

  // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
  if (/^(fc|fd|fe8|fe9|fea|feb|ff)/i.test(ip)) return true;
  return false;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
]);

export async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid URL format.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked protocol "${parsed.protocol}". Only http and https are allowed.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not permitted.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !hostname ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new Error(`Blocked internal hostname: ${hostname}`);
  }

  // Literal IP check
  if (net.isIP(hostname) !== 0) {
    if (isBlockedIpAddress(hostname)) {
      throw new Error(`Blocked private or loopback IP address: ${hostname}`);
    }
    return parsed;
  }

  // DNS resolution check (guards against DNS pointing at internal IPs)
  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw new Error(`Could not resolve domain: ${hostname}`);
  }

  if (records.length === 0) {
    throw new Error(`Domain resolved to no IP addresses: ${hostname}`);
  }

  for (const rec of records) {
    if (isBlockedIpAddress(rec.address)) {
      throw new Error(`Domain "${hostname}" resolves to a blocked private/internal IP address.`);
    }
  }

  return parsed;
}

async function readResponseWithCap(resp: Response, maxBytes: number): Promise<Uint8Array> {
  if (!resp.body) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Response exceeded maximum allowed size of ${Math.round(maxBytes / 1024 / 1024)} MB.`);
    }
    return buf;
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`Response exceeded maximum allowed size of ${Math.round(maxBytes / 1024 / 1024)} MB.`);
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export interface SafeFetchResult {
  finalUrl: string;
  status: number;
  contentType: string;
  body: Uint8Array;
}

export async function safeFetch(
  rawUrl: string,
  options: { timeoutMs?: number; maxBytes?: number; maxRedirects?: number; accept?: string } = {}
): Promise<SafeFetchResult> {
  const timeoutMs = options.timeoutMs ?? 12000;
  const maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 3;

  let currentUrl = (await assertSafePublicUrl(rawUrl)).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const resp = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Raw2Dataset/1.0',
          Accept: options.accept ?? 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });

      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get('location');
        if (!location) {
          throw new Error(`Redirect response (${resp.status}) missing Location header.`);
        }
        const nextUrl = new URL(location, currentUrl).toString();
        currentUrl = (await assertSafePublicUrl(nextUrl)).toString();
        continue;
      }

      const contentLength = Number(resp.headers.get('content-length') ?? 0);
      if (contentLength > maxBytes) {
        throw new Error(`Remote payload too large (${Math.round(contentLength / 1024 / 1024)} MB).`);
      }

      const body = await readResponseWithCap(resp, maxBytes);
      return {
        finalUrl: currentUrl,
        status: resp.status,
        contentType: resp.headers.get('content-type') ?? '',
        body,
      };
    }

    throw new Error('Too many redirects.');
  } finally {
    clearTimeout(timer);
  }
}

const META_REFRESH_RE =
  /<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]+content\s*=\s*["'][^"']*?url\s*=\s*['"]?([^"'>\s;]+)['"]?[^"']*["'][^>]*>/i;

const META_REFRESH_REV_RE =
  /<meta[^>]+content\s*=\s*["'][^"']*?url\s*=\s*['"]?([^"'>\s;]+)['"]?[^"']*["'][^>]+http-equiv\s*=\s*["']?refresh["']?[^>]*>/i;

export async function safeFetchHtml(rawUrl: string): Promise<{
  finalUrl: string;
  status: number;
  html: string;
}> {
  let target = rawUrl;
  const decoder = new TextDecoder('utf-8', { fatal: false });

  for (let hop = 0; hop <= 2; hop += 1) {
    const res = await safeFetch(target, { timeoutMs: 12000, maxBytes: 10 * 1024 * 1024 });
    const html = decoder.decode(res.body);

    // Follow small HTML <meta http-equiv="refresh"> redirects safely via assertSafePublicUrl
    if (res.status >= 200 && res.status < 300 && html.length < 16384 && hop < 2) {
      const m = html.match(META_REFRESH_RE) ?? html.match(META_REFRESH_REV_RE);
      const refreshTarget = m?.[1]?.trim();
      if (refreshTarget) {
        try {
          const resolved = new URL(refreshTarget, res.finalUrl).toString();
          if (resolved !== res.finalUrl) {
            await assertSafePublicUrl(resolved);
            target = resolved;
            continue;
          }
        } catch {
          // Stop following if target fails URL/SSRF validation
        }
      }
    }

    return {
      finalUrl: res.finalUrl,
      status: res.status,
      html,
    };
  }

  throw new Error('Too many meta refresh redirects.');
}
