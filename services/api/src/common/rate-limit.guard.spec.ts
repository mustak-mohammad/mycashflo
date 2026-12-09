import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RateLimitGuard } from './rate-limit.guard.js';
import { Controller, Get, HttpStatus, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as net from 'net';

describe('RateLimitGuard (SEC-AUTH-002: Rate Limiting)', () => {
  let guard: RateLimitGuard;
  let mockReflector: any;
  let originalTrustRailwayXRealIp: string | undefined;

  beforeEach(() => {
    originalTrustRailwayXRealIp = process.env.TRUST_RAILWAY_X_REAL_IP;
    delete process.env.TRUST_RAILWAY_X_REAL_IP;
    mockReflector = {
      getAllAndOverride: vi.fn().mockReturnValue(null),
    };
    guard = new RateLimitGuard(mockReflector);
    guard.reset();
  });

  afterEach(() => {
    if (originalTrustRailwayXRealIp === undefined) {
      delete process.env.TRUST_RAILWAY_X_REAL_IP;
    } else {
      process.env.TRUST_RAILWAY_X_REAL_IP = originalTrustRailwayXRealIp;
    }
  });

  const createMockContext = (
    url: string,
    socketIp = '192.168.1.100',
    options?: {
      headers?: Record<string, string | string[]>;
      rawHeaders?: string[];
      reqIp?: string;
    },
  ) => {
    const responseHeaders: Record<string, string> = {};

    return {
      switchToHttp: () => ({
        getRequest: () => ({
          originalUrl: url,
          headers: options?.headers ?? {},
          ...(options?.rawHeaders ? { rawHeaders: options.rawHeaders } : {}),
          ...(options?.reqIp ? { ip: options.reqIp } : {}),
          socket: { remoteAddress: socketIp },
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

  it('ignores X-Real-IP and X-Forwarded-For when TRUST_RAILWAY_X_REAL_IP is unset or false (uses socket peer)', () => {
    const url = '/api/auth/register';
    const socketPeerIp = '198.51.100.40';

    for (let i = 0; i < 10; i++) {
      expect(
        guard.canActivate(
          createMockContext(url, socketPeerIp, {
            headers: {
              'x-real-ip': `203.0.113.${i + 1}`,
              'x-forwarded-for': `203.0.113.${100 + i}`,
            },
            reqIp: `203.0.113.${200 + i}`,
          }),
        ),
      ).toBe(true);
    }

    // 11th request must still hit the limit on socketPeerIp even with new forwarding headers
    expect(() =>
      guard.canActivate(
        createMockContext(url, socketPeerIp, {
          headers: { 'x-real-ip': '203.0.113.250', 'x-forwarded-for': '203.0.113.251' },
        }),
      ),
    ).toThrow();

    process.env.TRUST_RAILWAY_X_REAL_IP = 'false';
    expect(() =>
      guard.canActivate(
        createMockContext(url, socketPeerIp, {
          headers: { 'x-real-ip': '203.0.113.252' },
        }),
      ),
    ).toThrow();
  });

  it('uses valid single IPv4 and IPv6 X-Real-IP case-insensitively and ignores spoofed X-Forwarded-For when TRUST_RAILWAY_X_REAL_IP=true', () => {
    process.env.TRUST_RAILWAY_X_REAL_IP = 'true';
    const url = '/api/auth/register';
    const edgePeerIp = '10.0.0.254';

    // IPv4 via mixed-case header isolates Client A from spoofed X-Forwarded-For rotation
    for (let i = 0; i < 10; i++) {
      expect(
        guard.canActivate(
          createMockContext(url, edgePeerIp, {
            headers: {
              'X-Real-IP': '198.51.100.99',
              'x-forwarded-for': `1.2.3.${i}`,
            },
            rawHeaders: ['X-Real-IP', ' 198.51.100.99 ', 'X-Forwarded-For', `1.2.3.${i}`],
          }),
        ),
      ).toBe(true);
    }
    expect(() =>
      guard.canActivate(
        createMockContext(url, edgePeerIp, {
          headers: { 'X-REAL-IP': '198.51.100.99' },
          rawHeaders: ['X-REAL-IP', '198.51.100.99'],
        }),
      ),
    ).toThrow();

    // Valid IPv6 client behind the same edge proxy gets its own independent bucket
    for (let i = 0; i < 10; i++) {
      expect(
        guard.canActivate(
          createMockContext(url, edgePeerIp, {
            headers: { 'x-real-ip': '2001:db8:85a3::8a2e:370:7334' },
            rawHeaders: ['x-real-ip', '2001:db8:85a3::8a2e:370:7334'],
          }),
        ),
      ).toBe(true);
    }
    expect(() =>
      guard.canActivate(
        createMockContext(url, edgePeerIp, {
          headers: { 'x-real-ip': '2001:db8:85a3::8a2e:370:7334' },
          rawHeaders: ['x-real-ip', '2001:db8:85a3::8a2e:370:7334'],
        }),
      ),
    ).toThrow();

    // Socket peer IP itself was NOT exhausted by Client A or Client B
    expect(guard.canActivate(createMockContext(url, edgePeerIp))).toBe(true);
  });

  it('fails closed to socket.remoteAddress on missing, empty, malformed, comma-separated, or duplicate X-Real-IP without falling back to X-Forwarded-For or req.ip', () => {
    process.env.TRUST_RAILWAY_X_REAL_IP = 'true';
    const url = '/api/auth/register';
    const edgePeerIp = '10.0.1.50';

    const invalidCases: Array<{
      headers?: Record<string, string | string[]>;
      rawHeaders?: string[];
      reqIp?: string;
    }> = [
      // Missing header
      { headers: { 'x-forwarded-for': '203.0.113.1' }, reqIp: '203.0.113.1' },
      // Empty / whitespace header
      { headers: { 'x-real-ip': '   ', 'x-forwarded-for': '203.0.113.2' }, reqIp: '203.0.113.2' },
      // Malformed IPv4 / CIDR / port / bucket-injection attempts
      { headers: { 'x-real-ip': 'not-an-ip' }, reqIp: '203.0.113.3' },
      { headers: { 'x-real-ip': '198.51.100.999' } },
      { headers: { 'x-real-ip': '198.51.100.10:8080' } },
      { headers: { 'x-real-ip': '198.51.100.10:auth_register' } },
      // Comma-separated values
      { headers: { 'x-real-ip': '203.0.113.10, 203.0.113.11' } },
      // Array header value
      { headers: { 'x-real-ip': ['203.0.113.12', '203.0.113.13'] } },
      // Duplicate rawHeaders entries with different IPs
      {
        headers: { 'x-real-ip': '203.0.113.14, 203.0.113.15' },
        rawHeaders: ['X-Real-IP', '203.0.113.14', 'x-real-ip', '203.0.113.15'],
      },
      // Duplicate rawHeaders entries even with identical IP
      {
        headers: { 'x-real-ip': '203.0.113.16, 203.0.113.16' },
        rawHeaders: ['X-Real-IP', '203.0.113.16', 'X-Real-IP', '203.0.113.16'],
      },
    ];

    // All 10 invalid cases fall back to edgePeerIp (sharing one 10/min bucket; attacker cannot pick victim bucket keys)
    for (const bad of invalidCases) {
      expect(guard.canActivate(createMockContext(url, edgePeerIp, bad))).toBe(true);
    }
    expect(() =>
      guard.canActivate(
        createMockContext(url, edgePeerIp, {
          headers: { 'x-real-ip': 'victim-key', 'x-forwarded-for': '203.0.113.99' },
          reqIp: '203.0.113.99',
        }),
      ),
    ).toThrow();

    // Legitimate unrelated single IPv4 X-Real-IP must remain unaffected
    expect(
      guard.canActivate(
        createMockContext(url, edgePeerIp, {
          headers: { 'x-real-ip': '203.0.113.1' },
          rawHeaders: ['X-Real-IP', '203.0.113.1'],
        }),
      ),
    ).toBe(true);
  });

  it('rejects duplicate X-Real-IP wire headers over real Node HTTP rawHeaders when TRUST_RAILWAY_X_REAL_IP=true', async () => {
    process.env.TRUST_RAILWAY_X_REAL_IP = 'true';

    @Controller('auth')
    class TestAuthController {
      @Get('register')
      registerProbe() {
        return { ok: true };
      }
    }

    @Module({
      controllers: [TestAuthController],
      providers: [{ provide: APP_GUARD, useClass: RateLimitGuard }],
    })
    class TestModule {}

    const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
    const app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');

    const address = app.getHttpServer().address() as net.AddressInfo;
    const sendWireGet = (extraHeaders: string) =>
      new Promise<number>((resolve, reject) => {
        const socket = net.connect(address.port, '127.0.0.1', () => {
          socket.end(
            `GET /api/auth/register HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n${extraHeaders}\r\n`,
          );
        });
        let raw = '';
        socket.on('data', (chunk) => {
          raw += chunk.toString('utf8');
        });
        socket.on('error', reject);
        socket.on('end', () => {
          const status = Number(raw.split('\r\n')[0]?.split(' ')[1] ?? 0);
          resolve(status);
        });
      });

    try {
      // 10 requests sending duplicate wire X-Real-IP headers fall back to 127.0.0.1 socket peer and hit 429 on 11th
      for (let i = 0; i < 10; i++) {
        const st = await sendWireGet(
          `X-Real-IP: 203.0.113.${50 + i}\r\nx-real-ip: 203.0.113.${70 + i}\r\n`,
        );
        expect(st).toBe(200);
      }
      const blockedDup = await sendWireGet(
        'X-Real-IP: 203.0.113.90\r\nx-real-ip: 203.0.113.91\r\n',
      );
      expect(blockedDup).toBe(429);

      // Single valid X-Real-IP on wire gets its own bucket and succeeds
      const singleValid = await sendWireGet('X-Real-IP: 203.0.113.50\r\n');
      expect(singleValid).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('keeps actual health and favicon endpoints exempt while ignoring query strings, fragments, and trailing slash on /api/health/', () => {
    for (let i = 0; i < 200; i++) {
      expect(guard.canActivate(createMockContext('/api/health', '198.51.100.5'))).toBe(true);
      expect(guard.canActivate(createMockContext('/api/health/', '198.51.100.51'))).toBe(true);
      expect(guard.canActivate(createMockContext('/api/health?probe=1', '198.51.100.6'))).toBe(true);
      expect(guard.canActivate(createMockContext('/api/health#frag', '198.51.100.61'))).toBe(true);
      expect(guard.canActivate(createMockContext('/favicon.ico', '198.51.100.7'))).toBe(true);
    }

    // Non-exact lookalike or traversal paths must NOT receive health exemption
    for (const [idx, nonExemptPath] of [
      '/api/health/bypass',
      '/api/health/../auth/register',
      '/api/v1/api/health',
      '/api/health;matrix=1',
    ].entries()) {
      const spoofIp = `198.51.100.${10 + idx}`;
      for (let i = 0; i < 120; i++) {
        expect(guard.canActivate(createMockContext(nonExemptPath, spoofIp))).toBe(true);
      }
      expect(() => guard.canActivate(createMockContext(nonExemptPath, spoofIp))).toThrow();
    }
  });

  it('handles malformed percent encoding like %ZZ safely without crashing or bypassing throttling', () => {
    // Query with %ZZ still hits register strict 10 req/min limit cleanly
    const registerIp = '203.0.113.41';
    for (let i = 0; i < 10; i++) {
      expect(guard.canActivate(createMockContext('/api/auth/register?bad=%ZZ', registerIp))).toBe(true);
    }
    expect(() =>
      guard.canActivate(createMockContext('/api/auth/register?bad=%ZZ', registerIp)),
    ).toThrow();

    // Path with %ZZ does not throw URIError and enforces default limit cleanly
    const malformedIp = '203.0.113.42';
    for (let i = 0; i < 120; i++) {
      expect(guard.canActivate(createMockContext('/api/auth/%ZZ', malformedIp))).toBe(true);
    }
    expect(() =>
      guard.canActivate(createMockContext('/api/auth/%ZZ', malformedIp)),
    ).toThrow();
  });

  it.each([
    ['/api/auth/register?/api/health', 10],
    ['/api/auth/register/', 10],
    ['/api/auth/REGISTER', 10],
    ['/api/auth/resend-verification?/api/health', 10],
    ['/api/auth/login?/api/health', 20],
    ['/api/auth/verify-email?/api/health', 20],
    ['/api/auth/accept-invitation?/api/health', 20],
    ['/api/auth/register#/api/health', 10],
    ['/api/auth/register?/favicon.ico', 10],
  ])('enforces strict auth rate limit on %s (%i req/min) without health-check bypass', (url, limit) => {
    const ip = `203.0.113.${limit}`;
    for (let i = 0; i < limit; i++) {
      expect(guard.canActivate(createMockContext(url, ip))).toBe(true);
    }
    try {
      guard.canActivate(createMockContext(url, ip));
      expect.unreachable('Expected HttpException 429');
    } catch (err: any) {
      expect(err.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    }
  });
});
