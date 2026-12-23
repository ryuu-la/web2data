interface RateLimitEntry {
  timestamps: number[];
}

export interface RateLimitResult {
  ok: boolean;
  remaining: number;
  retryAfterSec: number;
}

const buckets = new Map<string, RateLimitEntry>();

function pruneExpired(now: number, maxWindowMs: number) {
  for (const [key, entry] of buckets.entries()) {
    const active = entry.timestamps.filter((ts) => now - ts < maxWindowMs);
    if (active.length === 0) {
      buckets.delete(key);
    } else if (active.length !== entry.timestamps.length) {
      entry.timestamps = active;
    }
  }
}

export function getClientIp(req: Request): string {
  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  return 'local';
}

export function checkRateLimit(
  req: Request,
  bucket: string,
  maxRequests: number,
  windowMs: number
): RateLimitResult {
  const now = Date.now();
  if (buckets.size > 500) {
    pruneExpired(now, Math.max(windowMs, 60_000));
  }

  const key = `${bucket}:${getClientIp(req)}`;
  const entry = buckets.get(key) ?? { timestamps: [] };
  const active = entry.timestamps.filter((ts) => now - ts < windowMs);

  if (active.length >= maxRequests) {
    const oldest = active[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    entry.timestamps = active;
    buckets.set(key, entry);
    return {
      ok: false,
      remaining: 0,
      retryAfterSec,
    };
  }

  active.push(now);
  entry.timestamps = active;
  buckets.set(key, entry);

  return {
    ok: true,
    remaining: Math.max(0, maxRequests - active.length),
    retryAfterSec: 0,
  };
}

export function resetRateLimits(): void {
  buckets.clear();
}

export interface Semaphore {
  run: <T>(fn: () => Promise<T>) => Promise<T>;
  getActiveCount: () => number;
}

export function createSemaphore(maxConcurrent: number): Semaphore {
  const limit = Math.max(1, Math.floor(maxConcurrent));
  let active = 0;
  const waiters: Array<() => void> = [];

  const acquire = async () => {
    if (active < limit) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
    active += 1;
  };

  const release = () => {
    active = Math.max(0, active - 1);
    const next = waiters.shift();
    if (next) next();
  };

  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
    getActiveCount: () => active,
  };
}

const browserSemaphore = createSemaphore(2);

export function withBrowserSlot<T>(fn: () => Promise<T>): Promise<T> {
  return browserSemaphore.run(fn);
}
