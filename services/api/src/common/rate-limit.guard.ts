import {
  Injectable,
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  SetMetadata,
  Logger,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import * as net from 'net';

export const THROTTLE_CONFIG_KEY = 'rate_limit_throttle_config';

export interface ThrottleConfig {
  limit: number;
  ttlSeconds: number;
}

/** Decorator to override rate limit for specific endpoints */
export const Throttle = (config: ThrottleConfig) => SetMetadata(THROTTLE_CONFIG_KEY, config);

interface BucketEntry {
  timestamps: number[];
}

@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);
  private readonly buckets = new Map<string, BucketEntry>();
  private lastPruneTime = Date.now();

  constructor(
    private readonly reflector: Reflector,
    @Optional() private readonly config?: ConfigService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const res = context.switchToHttp().getResponse();

    // Normalize pathname strictly without query strings or fragments so ?/api/health cannot bypass throttling
    const rawUrl: string = req.originalUrl || req.url || req.path || '';
    const pathname = this.normalizePathname(rawUrl);
    if (pathname === '/api/health' || pathname === '/favicon.ico') {
      return true;
    }

    // Determine client IP without blindly trusting client-supplied forwarding headers.
    const clientIp = this.resolveClientIp(req);

    // Route category and tier limits (derived strictly from normalized pathname)
    const routeConfig = this.resolveRouteConfig(pathname, context);
    const { limit, ttlSeconds } = routeConfig;
    const windowMs = ttlSeconds * 1000;
    const now = Date.now();

    // Memory garbage collection every 60 seconds
    if (now - this.lastPruneTime > 60_000) {
      this.pruneExpiredBuckets(now);
    }

    // Bucket key: IP + category prefix
    const bucketKey = `${clientIp}:${this.getCategoryKey(pathname)}`;
    let bucket = this.buckets.get(bucketKey);
    if (!bucket) {
      bucket = { timestamps: [] };
      this.buckets.set(bucketKey, bucket);
    }

    // Filter out timestamps outside the sliding window
    const windowStart = now - windowMs;
    bucket.timestamps = bucket.timestamps.filter((ts) => ts > windowStart);

    const remaining = Math.max(0, limit - bucket.timestamps.length);
    const oldestTimestamp = bucket.timestamps[0] ?? now;
    const resetSeconds = Math.max(1, Math.ceil((oldestTimestamp + windowMs - now) / 1000));

    // Attach standard rate limit headers to response if res is available
    if (res?.setHeader) {
      res.setHeader('RateLimit-Limit', limit.toString());
      res.setHeader('RateLimit-Remaining', Math.max(0, remaining - 1).toString());
      res.setHeader('RateLimit-Reset', resetSeconds.toString());
    }

    if (bucket.timestamps.length >= limit) {
      this.logger.warn(`Rate limit exceeded for IP ${clientIp} on ${pathname} (${limit} req / ${ttlSeconds}s)`);
      if (res?.setHeader) {
        res.setHeader('Retry-After', resetSeconds.toString());
      }
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'Too Many Requests',
          message: `Rate limit exceeded. Try again in ${resetSeconds} seconds.`,
          retryAfter: resetSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // Record request timestamp
    bucket.timestamps.push(now);
    return true;
  }

  private normalizePathname(rawUrl: string): string {
    const rawPath = rawUrl.split('?')[0].split('#')[0];
    let decoded = rawPath;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      decoded = rawPath;
    }
    const collapsed = decoded.replace(/\/{2,}/g, '/').toLowerCase();
    if (collapsed.length > 1) {
      return collapsed.replace(/\/+$/, '');
    }
    return collapsed || '/';
  }

  private resolveRouteConfig(pathname: string, context: ExecutionContext): ThrottleConfig {
    // 1. Check method/class decorator override
    const override = this.reflector.getAllAndOverride<ThrottleConfig>(THROTTLE_CONFIG_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (override) {
      return override;
    }

    // 2. Sensitive Auth endpoints: brute-force defense
    if (
      pathname === '/api/auth/register' ||
      pathname === '/api/auth/resend-verification'
    ) {
      return { limit: 10, ttlSeconds: 60 };
    }

    if (
      pathname === '/api/auth/login' ||
      pathname === '/api/auth/refresh' ||
      pathname === '/api/auth/forgot-password' ||
      pathname === '/api/auth/reset-password' ||
      pathname === '/api/auth/change-password' ||
      pathname === '/api/auth/verify-email' ||
      pathname === '/api/auth/accept-invitation'
    ) {
      return { limit: 20, ttlSeconds: 60 };
    }

    // 3. Payment order & verification endpoints: 20 requests / 60 seconds
    if (pathname === '/api/payments/razorpay/order' || pathname === '/api/payments/razorpay/verify') {
      return { limit: 20, ttlSeconds: 60 };
    }

    // 4. Outbound notifications & telephony: 30 requests / 60 seconds
    if (pathname === '/api/notifications/dispatch' || pathname === '/api/calls/initiate') {
      return { limit: 30, ttlSeconds: 60 };
    }

    // 5. Default standard API limit: 120 requests / 60 seconds
    return { limit: 120, ttlSeconds: 60 };
  }

  private getCategoryKey(pathname: string): string {
    if (pathname === '/api/auth/register') return 'auth_register';
    if (pathname === '/api/auth/verify-email') return 'auth_verify';
    if (pathname === '/api/auth/resend-verification') return 'auth_resend';
    if (pathname === '/api/auth/accept-invitation') return 'auth_accept_invite';
    if (pathname.startsWith('/api/auth/')) return 'auth';
    if (pathname.startsWith('/api/payments/')) return 'payment';
    if (pathname.startsWith('/api/notifications/')) return 'notif';
    if (pathname.startsWith('/api/calls/')) return 'calls';
    return 'general';
  }

  private pruneExpiredBuckets(now: number) {
    this.lastPruneTime = now;
    const maxWindow = 120_000; // 2 minutes
    for (const [key, bucket] of this.buckets.entries()) {
      bucket.timestamps = bucket.timestamps.filter((ts) => now - ts < maxWindow);
      if (bucket.timestamps.length === 0) {
        this.buckets.delete(key);
      }
    }
  }

  private isRailwayXRealIpTrusted(): boolean {
    const raw =
      this.config?.get<string>('TRUST_RAILWAY_X_REAL_IP') ??
      process.env.TRUST_RAILWAY_X_REAL_IP;
    if (typeof raw !== 'string') {
      return false;
    }
    return raw.trim().toLowerCase() === 'true';
  }

  private extractSingleXRealIpHeader(req: any): string | null {
    // Inspect rawHeaders first so duplicate X-Real-IP headers are rejected before Node merges them.
    if (Array.isArray(req?.rawHeaders)) {
      const matches: string[] = [];
      for (let i = 0; i < req.rawHeaders.length - 1; i += 2) {
        if (String(req.rawHeaders[i]).toLowerCase() === 'x-real-ip') {
          matches.push(String(req.rawHeaders[i + 1]));
        }
      }
      if (matches.length !== 1) {
        return null;
      }
      return matches[0];
    }

    const headers = req?.headers;
    if (!headers || typeof headers !== 'object') {
      return null;
    }

    const headerMatches: unknown[] = [];
    for (const [key, val] of Object.entries(headers)) {
      if (key.toLowerCase() === 'x-real-ip') {
        headerMatches.push(val);
      }
    }

    if (headerMatches.length !== 1 || typeof headerMatches[0] !== 'string') {
      return null;
    }

    return headerMatches[0];
  }

  private resolveClientIp(req: any): string {
    const directPeerIp = req?.socket?.remoteAddress || 'unknown-ip';

    // Unless explicitly opted into Railway edge X-Real-IP mode, ignore all forwarding headers.
    if (!this.isRailwayXRealIpTrusted()) {
      return directPeerIp;
    }

    const candidate = this.extractSingleXRealIpHeader(req);
    if (!candidate) {
      return directPeerIp;
    }

    const trimmed = candidate.trim();
    if (!trimmed || trimmed.includes(',') || /\s/.test(trimmed) || net.isIP(trimmed) === 0) {
      return directPeerIp;
    }

    return trimmed;
  }

  /** Reset in-memory rate limit buckets (primarily for isolated test suites) */
  reset() {
    this.buckets.clear();
  }
}
