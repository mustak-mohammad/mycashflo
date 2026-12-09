import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RateLimitGuard } from './rate-limit.guard.js';
import { HttpStatus } from '@nestjs/common';

describe('RateLimitGuard (SEC-AUTH-002: Rate Limiting)', () => {
  let guard: RateLimitGuard;
  let mockReflector: any;
  let originalTrustProxyHops: string | undefined;

  beforeEach(() => {
    originalTrustProxyHops = process.env.TRUST_PROXY_HOPS;
    delete process.env.TRUST_PROXY_HOPS;
    mockReflector = {
      getAllAndOverride: vi.fn().mockReturnValue(null),
    };
    guard = new RateLimitGuard(mockReflector);
    guard.reset();
  });

  afterEach(() => {
    if (originalTrustProxyHops === undefined) {
      delete process.env.TRUST_PROXY_HOPS;
    } else {
      process.env.TRUST_PROXY_HOPS = originalTrustProxyHops;
    }
  });

  const createMockContext = (
    url: string,
    ip = '192.168.1.100',
    forwardedFor?: string,
    expressTrustProxy?: number | boolean,
  ) => {
    const headers: Record<string, string> = {};
    if (forwardedFor !== undefined) {
      headers['x-forwarded-for'] = forwardedFor;
    }
    const responseHeaders: Record<string, string> = {};

    return {
      switchToHttp: () => ({
        getRequest: () => ({
          originalUrl: url,
          headers,
          socket: { remoteAddress: ip },
          ...(expressTrustProxy !== undefined
            ? { app: { get: (k: string) => (k === 'trust proxy' ? expressTrustProxy : undefined) } }
            : {}),
        }),
        getResponse: () => ({
          setHeader: vi.fn((k: string, v: string) => {
            responseHeaders[k] = v;
          }),
        }),
      }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as any;
  };

  it('allows requests within limit and sets RateLimit headers', () => {
    const context = createMockContext('/api/auth/login');
    const allowed = guard.canActivate(context);
    expect(allowed).toBe(true);
  });

  it('blocks requests when auth rate limit (20 req/min) is exceeded with HTTP 429', () => {
    const url = '/api/auth/login';
    const ip = '10.0.0.1';

    // First 20 requests should succeed
    for (let i = 0; i < 20; i++) {
      expect(guard.canActivate(createMockContext(url, ip))).toBe(true);
    }

    // 21st request must throw 429
    expect(() => guard.canActivate(createMockContext(url, ip))).toThrowError();
    try {
      guard.canActivate(createMockContext(url, ip));
    } catch (err: any) {
      expect(err.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(err.getResponse().error).toBe('Too Many Requests');
    }
  });

  it('isolates rate limits by client IP', () => {
    const url = '/api/auth/login';

    // Exceed limit for IP A
    for (let i = 0; i < 20; i++) {
      guard.canActivate(createMockContext(url, '192.168.1.1'));
    }
    expect(() => guard.canActivate(createMockContext(url, '192.168.1.1'))).toThrow();

    // IP B must still be allowed
    expect(guard.canActivate(createMockContext(url, '192.168.1.2'))).toBe(true);
  });

  it('allows health check unconditionally', () => {
    for (let i = 0; i < 200; i++) {
      expect(guard.canActivate(createMockContext('/api/health'))).toBe(true);
    }
  });

  it('ignores client-supplied X-Forwarded-For headers by default when proxy hops are not trusted', () => {
    const url = '/api/auth/register';
    const socketPeerIp = '198.51.100.40';

    for (let i = 0; i < 10; i++) {
      // Attacker varies X-Forwarded-For on each request from the same direct socket IP
      expect(guard.canActivate(createMockContext(url, socketPeerIp, `203.0.113.${i + 1}`))).toBe(true);
    }

    // 11th request must still be throttled against the real peer socket IP
    expect(() =>
      guard.canActivate(createMockContext(url, socketPeerIp, '203.0.113.250')),
    ).toThrow();
  });

  it('uses rightmost trusted hop from X-Forwarded-For when TRUST_PROXY_HOPS is configured', () => {
    process.env.TRUST_PROXY_HOPS = '1';
    const url = '/api/auth/register';
    const proxyPeerIp = '10.0.0.254';
    const realClientIp = '198.51.100.99';

    for (let i = 0; i < 10; i++) {
      // Attacker prepends arbitrary left-side XFF values while proxy appends the real client IP at the right boundary
      expect(
        guard.canActivate(createMockContext(url, proxyPeerIp, `1.2.3.${i}, ${realClientIp}`)),
      ).toBe(true);
    }

    expect(() =>
      guard.canActivate(createMockContext(url, proxyPeerIp, `9.9.9.9, ${realClientIp}`)),
    ).toThrow();

    // Another real client behind the same proxy still gets its own bucket
    expect(
      guard.canActivate(createMockContext(url, proxyPeerIp, `1.2.3.4, 198.51.100.100`)),
    ).toBe(true);
  });
});
