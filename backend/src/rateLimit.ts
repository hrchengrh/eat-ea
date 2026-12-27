import type { Request, Response, NextFunction } from 'express';

// Tiny in-memory rate limiter (no dependency). Keyed by client IP.
// Render free tier is a single instance, so in-memory counters are enough
// to blunt brute-force / scraping bursts; they reset on restart by design.
interface Bucket { count: number; resetAt: number; }
const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 10000;

export function rateLimit(opts: { windowMs: number; max: number; name: string }) {
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${opts.name}:${ip}`;
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (buckets.size >= MAX_BUCKETS) {
        // Drop expired buckets before growing further (memory guard).
        for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
      }
      bucket = { count: 0, resetAt: now + opts.windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    const remaining = Math.max(0, opts.max - bucket.count);
    res.setHeader('X-RateLimit-Limit', String(opts.max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    if (bucket.count > opts.max) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ error: '請求太頻繁，請稍後再試', retryAfterSeconds: retryAfter });
    }
    next();
  };
}
