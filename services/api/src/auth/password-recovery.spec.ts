import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  BadRequestException,
  INestApplication,
  Logger,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { JwtStrategy } from './jwt.strategy.js';
import { PasswordResetEmailService } from './password-reset-email.service.js';
import { RateLimitGuard } from '../common/rate-limit.guard.js';
import { ResendEmailAdapter } from '../integrations/adapters/resend-email.adapter.js';
import { validateEnvironment } from '../common/env.validation.js';

describe('Password Recovery — End-to-End Security & Email Delivery', () => {
  const ACCESS_SECRET = 'test_access_secret_key_for_recovery_123';
  const REFRESH_SECRET = 'test_refresh_secret_key_for_recovery_456';

  let users: any[];
  let refreshTokens: any[];
  let mockPrisma: any;
  let mockJwt: any;
  let envValues: Record<string, string | undefined>;
  let mockConfig: any;
  let mockResendAdapter: any;
  let passwordResetEmailService: PasswordResetEmailService;
  let authService: AuthService;
  let jwtStrategy: JwtStrategy;
  let originalNodeEnv: string | undefined;
  let originalFrontendUrl: string | undefined;
  let originalAppUrl: string | undefined;
  let originalWebOrigin: string | undefined;
  let originalEmailDeliveryEnabled: string | undefined;
  let originalEmailTestRecipient: string | undefined;
  let originalFetch: typeof globalThis.fetch;

  const signToken = (payload: Record<string, any>, secret: string, expiresInSec = 3600) => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const iat = Math.floor(Date.now() / 1000);
    const body = Buffer.from(
      JSON.stringify({
        iat,
        exp: iat + expiresInSec,
        ...payload,
      }),
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
    return `${header}.${body}.${sig}`;
  };

  const verifyToken = (token: string, secret: string) => {
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('jwt malformed');
    const [header, body, sig] = parts;
    const expectedSig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
    if (sig !== expectedSig) throw new Error('invalid signature');
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) {
      throw new Error('jwt expired');
    }
    return payload;
  };

  beforeEach(() => {
    originalNodeEnv = process.env.NODE_ENV;
    originalFrontendUrl = process.env.FRONTEND_URL;
    originalAppUrl = process.env.APP_URL;
    originalWebOrigin = process.env.WEB_ORIGIN;
    originalEmailDeliveryEnabled = process.env.EMAIL_DELIVERY_ENABLED;
    originalEmailTestRecipient = process.env.EMAIL_TEST_RECIPIENT;
    originalFetch = globalThis.fetch;
    process.env.NODE_ENV = 'test';
    delete process.env.FRONTEND_URL;
    delete process.env.APP_URL;
    delete process.env.WEB_ORIGIN;
    delete process.env.EMAIL_DELIVERY_ENABLED;
    delete process.env.EMAIL_TEST_RECIPIENT;

    const initialHash = bcrypt.hashSync('OldPassword@123', 4);

    users = [
      {
        id: 'user_abc',
        email: 'mustak@abc.in',
        passwordHash: initialHash,
        name: 'Mustak <Admin>',
        role: 'ADMIN',
        tenantId: 'tenant_abc',
        isActive: true,
        tokensValidAfter: null,
        tenant: { id: 'tenant_abc', name: 'ABC', slug: 'abc' },
      },
      {
        id: 'user_multi_1',
        email: 'shared@multi.in',
        passwordHash: initialHash,
        name: 'Shared One',
        role: 'MANAGER',
        tenantId: 'tenant_1',
        isActive: true,
        tokensValidAfter: null,
        tenant: { id: 'tenant_1', name: 'Tenant 1', slug: 'tenant-1' },
      },
      {
        id: 'user_multi_2',
        email: 'shared@multi.in',
        passwordHash: initialHash,
        name: 'Shared Two',
        role: 'AGENT',
        tenantId: 'tenant_2',
        isActive: true,
        tokensValidAfter: null,
        tenant: { id: 'tenant_2', name: 'Tenant 2', slug: 'tenant-2' },
      },
      {
        id: 'user_inactive',
        email: 'inactive@abc.in',
        passwordHash: initialHash,
        name: 'Inactive User',
        role: 'AGENT',
        tenantId: 'tenant_abc',
        isActive: false,
        tokensValidAfter: null,
        tenant: { id: 'tenant_abc', name: 'ABC', slug: 'abc' },
      },
    ];

    refreshTokens = [
      {
        id: 'rt_active_1',
        token: 'hashed_rt_1',
        userId: 'user_abc',
        revoked: false,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    ];

    envValues = {
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: ACCESS_SECRET,
      JWT_REFRESH_SECRET: REFRESH_SECRET,
      FRONTEND_URL: 'https://app.mycashflo.com',
      PASSWORD_RESET_EMAIL_ENABLED: 'true',
      RESEND_API_KEY: 're_live_example_1234567890',
      EMAIL_FROM: 'myCashflo <no-reply@mycashflo.com>',
    };

    mockConfig = {
      get: vi.fn((key: string) => envValues[key]),
    };

    mockJwt = {
      sign: vi.fn((payload, options) => signToken(payload, options.secret, options.expiresIn)),
      verify: vi.fn((token, options) => verifyToken(token, options.secret)),
    };

    const matchesEmail = (storedEmail: string, emailFilter: any) => {
      if (typeof emailFilter === 'string') return storedEmail === emailFilter;
      if (emailFilter?.equals && emailFilter?.mode === 'insensitive') {
        return storedEmail.toLowerCase() === String(emailFilter.equals).toLowerCase();
      }
      return storedEmail === emailFilter?.equals;
    };

    mockPrisma = {
      user: {
        findMany: vi.fn(async ({ where, take }) => {
          const found = users.filter(
            (u) =>
              (where.email === undefined || matchesEmail(u.email, where.email)) &&
              (where.isActive === undefined || u.isActive === where.isActive),
          );
          return typeof take === 'number' ? found.slice(0, take) : found;
        }),
        findFirst: vi.fn(async ({ where }) => {
          return (
            users.find(
              (u) =>
                (where.id === undefined || u.id === where.id) &&
                (where.tenantId === undefined || u.tenantId === where.tenantId) &&
                (where.email === undefined || matchesEmail(u.email, where.email)) &&
                (where.isActive === undefined || u.isActive === where.isActive),
            ) || null
          );
        }),
        findUnique: vi.fn(async ({ where }) => {
          return users.find((u) => u.id === where.id) || null;
        }),
        update: vi.fn(async ({ where, data }) => {
          const target = users.find((u) => u.id === where.id);
          if (!target) return null;
          Object.assign(target, data);
          return { ...target };
        }),
      },
      refreshToken: {
        create: vi.fn(async ({ data }) => {
          const rec = { id: `rt_${refreshTokens.length + 1}`, revoked: false, ...data };
          refreshTokens.push(rec);
          return rec;
        }),
        findUnique: vi.fn(async ({ where }) => {
          return refreshTokens.find((rt) => rt.token === where.token) || null;
        }),
        findMany: vi.fn(async ({ where }) => {
          return refreshTokens.filter((rt) => rt.userId === where.userId);
        }),
        update: vi.fn(async ({ where, data }) => {
          const target = refreshTokens.find((rt) => rt.id === where.id);
          if (!target) return null;
          Object.assign(target, data);
          return { ...target };
        }),
        updateMany: vi.fn(async ({ where, data }) => {
          let count = 0;
          for (const rt of refreshTokens) {
            if (rt.userId === where.userId && (where.revoked === undefined || rt.revoked === where.revoked)) {
              Object.assign(rt, data);
              count++;
            }
          }
          return { count };
        }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: 'aud_recovery_1' }),
      },
      $transaction: vi.fn(async (cb) => cb(mockPrisma)),
    };

    mockResendAdapter = {
      send: vi.fn().mockResolvedValue({
        messageId: 're_msg_001',
        provider: 'RESEND',
        status: 'SENT',
        outcomeClass: 'SENT',
        isSimulated: false,
      }),
    };

    passwordResetEmailService = new PasswordResetEmailService(mockConfig, mockResendAdapter);
    authService = new AuthService(mockPrisma, mockJwt, mockConfig, passwordResetEmailService);
    jwtStrategy = new JwtStrategy(mockConfig, mockPrisma);
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalFrontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = originalFrontendUrl;
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
    if (originalWebOrigin === undefined) delete process.env.WEB_ORIGIN;
    else process.env.WEB_ORIGIN = originalWebOrigin;
    if (originalEmailDeliveryEnabled === undefined) delete process.env.EMAIL_DELIVERY_ENABLED;
    else process.env.EMAIL_DELIVERY_ENABLED = originalEmailDeliveryEnabled;
    if (originalEmailTestRecipient === undefined) delete process.env.EMAIL_TEST_RECIPIENT;
    else process.env.EMAIL_TEST_RECIPIENT = originalEmailTestRecipient;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('1 & 2. returns identical generic responses for unknown, inactive, and existing emails without exposing tokens in production', async () => {
    process.env.NODE_ENV = 'production';

    const unknownRes = await authService.forgotPassword({ email: 'missing@abc.in' });
    const inactiveRes = await authService.forgotPassword({ email: 'inactive@abc.in' });
    const existingRes = await authService.forgotPassword({ email: '  MUSTAK@ABC.IN ' });

    expect(unknownRes).toEqual({
      success: true,
      message: 'If an account exists with that email address, password reset instructions have been issued.',
    });
    expect(inactiveRes).toEqual(unknownRes);
    expect(existingRes).toEqual(unknownRes);
    expect((existingRes as any).token).toBeUndefined();
    expect(mockResendAdapter.send).toHaveBeenCalledTimes(1);
  });

  it('3. suppresses reset delivery and never picks an arbitrary account when an email matches multiple tenants', async () => {
    const res = await authService.forgotPassword({ email: 'shared@multi.in' });

    expect(res).toEqual({
      success: true,
      message: 'If an account exists with that email address, password reset instructions have been issued.',
    });
    expect((res as any).token).toBeUndefined();
    expect(mockJwt.sign).not.toHaveBeenCalled();
    expect(mockResendAdapter.send).not.toHaveBeenCalled();
  });

  it('4. sends HTTPS reset link via dedicated Resend path with escaped HTML and independent of EMAIL_DELIVERY_ENABLED', async () => {
    process.env.EMAIL_DELIVERY_ENABLED = 'false';

    const res = await authService.forgotPassword({ email: 'mustak@abc.in' });
    expect(res.token).toBeDefined();
    expect(mockResendAdapter.send).toHaveBeenCalledTimes(1);

    const [mailInput, mailConfig] = mockResendAdapter.send.mock.calls[0];
    const expectedUrl = `https://app.mycashflo.com/reset-password#token=${encodeURIComponent(res.token!)}`;

    expect(mailInput.to).toBe('mustak@abc.in');
    expect(mailInput.text).toContain(expectedUrl);
    expect(mailInput.html).toContain(expectedUrl);
    expect(mailInput.text).not.toContain('/reset-password?token=');
    expect(mailInput.html).not.toContain('/reset-password?token=');
    expect(mailInput.html).toContain('Mustak &lt;Admin&gt;');
    expect(mailInput.html).not.toContain('<Admin>');
    expect(mailConfig.deliveryEnabled).toBe(true);
    expect(mailConfig.testDeliveryEnabled).toBe(false);
  });

  it('4b. rejects non-HTTPS FRONTEND_URL in production and avoids hardcoding any fallback URL', async () => {
    envValues.NODE_ENV = 'production';
    envValues.FRONTEND_URL = 'http://app.mycashflo.com';

    const result = await passwordResetEmailService.sendPasswordResetEmail({
      to: 'mustak@abc.in',
      recipientName: 'Mustak',
      resetToken: 'secret.reset.jwt',
      userId: 'user_abc',
      tenantId: 'tenant_abc',
      tokenHashPrefix: 'abcd1234',
    });

    expect(result.sent).toBe(false);
    expect(result.reason).toContain('https://');
    expect(mockResendAdapter.send).not.toHaveBeenCalled();

    delete envValues.FRONTEND_URL;
    expect(() => passwordResetEmailService.resolveFrontendBaseUrl()).toThrow(
      'FRONTEND_URL (or single-origin WEB_ORIGIN) is required',
    );
  });

  it('5 & 6. handles email provider failure without leaking account existence and never logs raw reset tokens or links', async () => {
    const logSpy = vi.spyOn(Logger.prototype, 'log');
    const warnSpy = vi.spyOn(Logger.prototype, 'warn');
    const errSpy = vi.spyOn(Logger.prototype, 'error');

    mockResendAdapter.send.mockResolvedValueOnce({
      messageId: 'msg_err_1',
      provider: 'RESEND',
      status: 'FAILED',
      outcomeClass: 'UNCERTAIN',
      isSimulated: false,
      error: 'Resend API failed for https://app.mycashflo.com/reset-password#token=leaked',
    });

    process.env.NODE_ENV = 'production';
    const res = await authService.forgotPassword({ email: 'mustak@abc.in' });

    expect(res).toEqual({
      success: true,
      message: 'If an account exists with that email address, password reset instructions have been issued.',
    });
    expect(errSpy).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();

    const signedResetToken = mockJwt.sign.mock.results[0].value;
    const allLogs = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errSpy.mock.calls]
      .flat()
      .map(String)
      .join('\n');

    expect(allLogs).not.toContain(signedResetToken);
    expect(allLogs).not.toContain(encodeURIComponent(signedResetToken));
    expect(allLogs).not.toContain('https://app.mycashflo.com/reset-password');
  });

  it('7, 8, 9 & 10. rejects expired tokens, wrong token types, replayed tokens, and weak passwords', async () => {
    const forgotRes = await authService.forgotPassword({ email: 'mustak@abc.in' });
    const validResetToken = forgotRes.token!;

    // 7. Expired reset token
    const expiredToken = signToken(
      {
        sub: 'user_abc',
        email: 'mustak@abc.in',
        tenantId: 'tenant_abc',
        type: 'PASSWORD_RESET',
        pwdSig: crypto.createHash('sha256').update(users[0].passwordHash).digest('hex').substring(0, 16),
      },
      ACCESS_SECRET,
      -60,
    );
    await expect(
      authService.resetPassword({ token: expiredToken, newPassword: 'StrongPassword@2026' }),
    ).rejects.toThrow('Invalid or expired password reset token');

    // 8. Wrong token type (standard access token signed with same secret)
    const accessToken = signToken(
      { sub: 'user_abc', tenantId: 'tenant_abc', role: 'ADMIN' },
      ACCESS_SECRET,
      3600,
    );
    await expect(
      authService.resetPassword({ token: accessToken, newPassword: 'StrongPassword@2026' }),
    ).rejects.toThrow('Malformed password reset token');

    // 10. Password policy enforced
    await expect(
      authService.resetPassword({ token: validResetToken, newPassword: 'weak' }),
    ).rejects.toThrow(BadRequestException);

    // Valid reset succeeds
    await authService.resetPassword({ token: validResetToken, newPassword: 'NewStrongPassword@2026' });

    // 9. Replay rejected
    await expect(
      authService.resetPassword({ token: validResetToken, newPassword: 'AnotherStrongPassword@2026' }),
    ).rejects.toThrow('Password reset token has already been used or invalidated');
  });

  it('11. updates password and revokes refresh tokens atomically inside a single transaction', async () => {
    const forgotRes = await authService.forgotPassword({ email: 'mustak@abc.in' });
    const oldHash = users[0].passwordHash;

    mockPrisma.refreshToken.updateMany.mockRejectedValueOnce(new Error('DB write error'));
    const rollbackPrisma = {
      ...mockPrisma,
      $transaction: vi.fn(async (cb) => {
        const snapshotHash = users[0].passwordHash;
        const snapshotValidAfter = users[0].tokensValidAfter;
        try {
          return await cb(mockPrisma);
        } catch (e) {
          users[0].passwordHash = snapshotHash;
          users[0].tokensValidAfter = snapshotValidAfter;
          throw e;
        }
      }),
    };
    const rollbackService = new AuthService(rollbackPrisma, mockJwt, mockConfig, passwordResetEmailService);

    await expect(
      rollbackService.resetPassword({
        token: forgotRes.token!,
        newPassword: 'AtomicPassword@2026',
      }),
    ).rejects.toThrow('DB write error');

    expect(users[0].passwordHash).toBe(oldHash);
    expect(users[0].tokensValidAfter).toBeNull();
    expect(refreshTokens[0].revoked).toBe(false);

    // Succeeds when transaction completes
    await authService.resetPassword({
      token: forgotRes.token!,
      newPassword: 'AtomicPassword@2026',
    });
    expect(users[0].passwordHash).not.toBe(oldHash);
    expect(users[0].tokensValidAfter).toBeInstanceOf(Date);
    expect(refreshTokens[0].revoked).toBe(true);
  });

  it('12. invalidates pre-reset access tokens even in the same second/millisecond while accepting immediate post-reset logins', async () => {
    // Freeze system clock at exact same millisecond to test the whole-second & same-ms race condition
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T14:30:00.250Z'));

    try {
      const loginBefore = await authService.login({
        email: '  MUSTAK@ABC.IN ',
        password: 'OldPassword@123',
      });
      const oldPayload = verifyToken(loginBefore.tokens.accessToken, ACCESS_SECRET);

      const forgotRes = await authService.forgotPassword({ email: 'mustak@abc.in' });
      await authService.resetPassword({
        token: forgotRes.token!,
        newPassword: 'PostResetPassword@2026',
      });

      // Pre-reset token minted in the exact same millisecond / Unix second MUST be rejected
      await expect(jwtStrategy.validate(oldPayload)).rejects.toThrow(
        'Access token has been revoked due to password change or session termination',
      );

      // Legacy payload without iatMs minted in the exact same Unix second MUST also be rejected
      const legacySameSecondPayload = {
        sub: oldPayload.sub,
        tenantId: oldPayload.tenantId,
        role: oldPayload.role,
        type: 'ACCESS',
        iat: Math.floor(users[0].tokensValidAfter.getTime() / 1000),
        exp: Math.floor(users[0].tokensValidAfter.getTime() / 1000) + 3600,
      };
      await expect(jwtStrategy.validate(legacySameSecondPayload)).rejects.toThrow(
        'Access token has been revoked due to password change or session termination',
      );

      // Immediate post-reset login in the exact same millisecond MUST succeed and pass JwtStrategy.validate
      const loginAfter = await authService.login({
        email: 'mustak@abc.in',
        password: 'PostResetPassword@2026',
      });
      const newPayload = verifyToken(loginAfter.tokens.accessToken, ACCESS_SECRET);
      const validated = await jwtStrategy.validate(newPayload);
      expect(validated).toEqual({
        userId: 'user_abc',
        tenantId: 'tenant_abc',
        role: 'ADMIN',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('14. normalizes mixed-case and whitespace-padded emails consistently across login and forgotPassword', async () => {
    const loginRes = await authService.login({
      email: '  MuStAk@AbC.iN  ',
      password: 'OldPassword@123',
    });
    expect(loginRes.user.email).toBe('mustak@abc.in');

    const forgotRes = await authService.forgotPassword({ email: '  MuStAk@AbC.iN  ' });
    expect(forgotRes.token).toBeDefined();
    expect(mockResendAdapter.send).toHaveBeenCalledTimes(1);
    expect(mockResendAdapter.send.mock.calls[0][0].to).toBe('mustak@abc.in');
  });

  describe('13. HTTP Rate Limiting on Password Recovery Endpoints', () => {
    let app: INestApplication;

    beforeEach(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [AuthController],
        providers: [
          { provide: AuthService, useValue: authService },
          { provide: APP_GUARD, useClass: RateLimitGuard },
        ],
      }).compile();

      app = moduleRef.createNestApplication();
      app.setGlobalPrefix('api');
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
        }),
      );
      await app.init();
    });

    afterEach(async () => {
      if (app) {
        await app.close();
      }
    });

    it('throttles /api/auth/forgot-password after 20 requests per minute with 429', async () => {
      for (let i = 0; i < 20; i++) {
        await request(app.getHttpServer())
          .post('/api/auth/forgot-password')
          .set('x-forwarded-for', '203.0.113.77')
          .send({ email: 'unknown@abc.in' })
          .expect(200);
      }

      const throttled = await request(app.getHttpServer())
        .post('/api/auth/forgot-password')
        .set('x-forwarded-for', '203.0.113.77')
        .send({ email: 'unknown@abc.in' })
        .expect(429);

      expect(throttled.body.message).toContain('Rate limit exceeded');
    });

    it('throttles /api/auth/reset-password after 20 requests per minute with 429', async () => {
      for (let i = 0; i < 20; i++) {
        await request(app.getHttpServer())
          .post('/api/auth/reset-password')
          .set('x-forwarded-for', '203.0.113.88')
          .send({ token: 'invalid.reset.token', newPassword: 'StrongPassword@2026' })
          .expect(400);
      }

      const throttled = await request(app.getHttpServer())
        .post('/api/auth/reset-password')
        .set('x-forwarded-for', '203.0.113.88')
        .send({ token: 'invalid.reset.token', newPassword: 'StrongPassword@2026' })
        .expect(429);

      expect(throttled.body.message).toContain('Rate limit exceeded');
    });
  });

  describe('15. Real ResendEmailAdapter Independent Delivery, Production Env Validation & Cache Cleanup', () => {
    it('delivers password-reset email via real ResendEmailAdapter (mocked fetch) when EMAIL_DELIVERY_ENABLED=false while unrelated email remains disabled', async () => {
      process.env.NODE_ENV = 'production';
      process.env.EMAIL_DELIVERY_ENABLED = 'false';
      envValues.NODE_ENV = 'production';
      envValues.PASSWORD_RESET_EMAIL_ENABLED = 'true';
      envValues.FRONTEND_URL = 'https://app.mycashflo.com';
      envValues.RESEND_API_KEY = 're_live_example_1234567890';
      envValues.EMAIL_FROM = 'myCashflo <no-reply@mycashflo.com>';

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: 're_live_msg_999' }),
      });
      globalThis.fetch = fetchMock as any;

      const realAdapter = new ResendEmailAdapter();
      const realEmailService = new PasswordResetEmailService(mockConfig, realAdapter);
      const realAuthService = new AuthService(mockPrisma, mockJwt, mockConfig, realEmailService);

      const res = await realAuthService.forgotPassword({ email: 'mustak@abc.in' });
      expect(res).toEqual({
        success: true,
        message: 'If an account exists with that email address, password reset instructions have been issued.',
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, reqInit] = fetchMock.mock.calls[0];
      expect(url).toBe('https://api.resend.com/emails');
      const sentBody = JSON.parse(String(reqInit.body));
      expect(sentBody.to).toEqual(['mustak@abc.in']);
      expect(sentBody.text).toContain('https://app.mycashflo.com/reset-password#token=');
      expect(sentBody.html).toContain('https://app.mycashflo.com/reset-password#token=');

      // Unrelated email/reminder using global EMAIL_DELIVERY_ENABLED=false must stay disabled
      const reminderResult = await realAdapter.send({
        to: 'customer@example.com',
        subject: 'Invoice Reminder',
        text: 'Payment reminder',
      });
      expect(reminderResult.status).toBe('FAILED');
      expect(reminderResult.isSimulated).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('enforces production password-recovery env validation without exposing secret values', () => {
      const validBase = {
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://user:pass@host/db?sslmode=require',
        JWT_ACCESS_SECRET: 'prod_access_secret_at_least_16_chars',
        JWT_REFRESH_SECRET: 'prod_refresh_secret_at_least_16_chars',
        INTEGRATION_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        PASSWORD_RESET_EMAIL_ENABLED: 'true',
      };

      // Missing RESEND_API_KEY and FRONTEND_URL/WEB_ORIGIN fails startup
      expect(() => validateEnvironment({ ...validBase })).toThrow(/RESEND_API_KEY/);

      // Non-HTTPS or multi-origin WEB_ORIGIN without FRONTEND_URL fails startup without leaking values
      const secretMockKey = 'mock_secret_should_not_leak';
      try {
        validateEnvironment({
          ...validBase,
          RESEND_API_KEY: secretMockKey,
          WEB_ORIGIN: 'https://a.mycashflo.com,https://b.mycashflo.com',
        });
        throw new Error('Expected validateEnvironment to fail');
      } catch (err: any) {
        expect(err.message).toContain('RESEND_API_KEY');
        expect(err.message).toContain('FRONTEND_URL');
        expect(err.message).not.toContain(secretMockKey);
      }

      // Missing sender fails startup in production when PASSWORD_RESET_EMAIL_ENABLED is true
      expect(() =>
        validateEnvironment({
          ...validBase,
          RESEND_API_KEY: 're_live_example_1234567890',
          WEB_ORIGIN: 'https://app.mycashflo.com',
        }),
      ).toThrow(/PASSWORD_RESET_EMAIL_FROM or fallback EMAIL_FROM/);

      // Unverified resend.dev sender fails startup in production
      expect(() =>
        validateEnvironment({
          ...validBase,
          RESEND_API_KEY: 're_live_example_1234567890',
          WEB_ORIGIN: 'https://app.mycashflo.com',
          EMAIL_FROM: 'myCashflo <onboarding@resend.dev>',
        }),
      ).toThrow(/verified domain sender/);

      // Single unambiguous HTTPS WEB_ORIGIN + valid live RESEND_API_KEY + verified sender succeeds
      expect(() =>
        validateEnvironment({
          ...validBase,
          RESEND_API_KEY: 're_live_example_1234567890',
          WEB_ORIGIN: 'https://app.mycashflo.com',
          PASSWORD_RESET_EMAIL_FROM: 'myCashflo Security <security@mycashflo.com>',
        }),
      ).not.toThrow();
    });

    it('clears per-user recentlyRotatedTokens grace cache on resetPassword, changePassword, and full logout while keeping normal rotation intact', async () => {
      envValues.REFRESH_TOKEN_GRACE_MS = '30000';

      const login1 = await authService.login({
        email: 'mustak@abc.in',
        password: 'OldPassword@123',
      });
      const rt1 = login1.tokens.refreshToken;
      const rt1Hash = authService.hashToken(rt1);

      // Normal rotation + grace-period mitigation still works
      const rotated1 = await authService.refresh(rt1);
      expect(rotated1.tokens.refreshToken).toBeDefined();
      const graceReplay = await authService.refresh(rt1);
      expect(graceReplay.tokens.refreshToken).toBe(rotated1.tokens.refreshToken);
      expect((authService as any).recentlyRotatedTokens.has(rt1Hash)).toBe(true);

      // Password reset clears per-user grace cache
      const forgotRes = await authService.forgotPassword({ email: 'mustak@abc.in' });
      await authService.resetPassword({
        token: forgotRes.token!,
        newPassword: 'ResetPassword@2026',
      });
      expect((authService as any).recentlyRotatedTokens.has(rt1Hash)).toBe(false);
      await expect(authService.refresh(rt1)).rejects.toThrow('Refresh token has been revoked or reused');

      // Login again, rotate, then changePassword clears grace cache
      const login2 = await authService.login({
        email: 'mustak@abc.in',
        password: 'ResetPassword@2026',
      });
      const rt2 = login2.tokens.refreshToken;
      const rt2Hash = authService.hashToken(rt2);
      await authService.refresh(rt2);
      expect((authService as any).recentlyRotatedTokens.has(rt2Hash)).toBe(true);

      await authService.changePassword('user_abc', 'tenant_abc', {
        currentPassword: 'ResetPassword@2026',
        newPassword: 'ChangedPassword@2026',
      });
      expect((authService as any).recentlyRotatedTokens.has(rt2Hash)).toBe(false);
      await expect(authService.refresh(rt2)).rejects.toThrow('Refresh token has been revoked or reused');

      // Login again, rotate, then full logout clears grace cache
      const login3 = await authService.login({
        email: 'mustak@abc.in',
        password: 'ChangedPassword@2026',
      });
      const rt3 = login3.tokens.refreshToken;
      const rt3Hash = authService.hashToken(rt3);
      await authService.refresh(rt3);
      expect((authService as any).recentlyRotatedTokens.has(rt3Hash)).toBe(true);

      await authService.logout('user_abc');
      expect((authService as any).recentlyRotatedTokens.has(rt3Hash)).toBe(false);
      await expect(authService.refresh(rt3)).rejects.toThrow('Refresh token has been revoked or reused');
    });

    it('isolates recentlyRotatedTokens cleanup so resetting or logging out User A does not remove User B cache entries', async () => {
      envValues.REFRESH_TOKEN_GRACE_MS = '30000';

      const userBHash = bcrypt.hashSync('UserBPassword@123', 4);
      users.push({
        id: 'user_b',
        email: 'userb@other.in',
        passwordHash: userBHash,
        name: 'User B',
        role: 'ADMIN',
        tenantId: 'tenant_other',
        isActive: true,
        tokensValidAfter: null,
        tenant: { id: 'tenant_other', name: 'Other', slug: 'other' },
      });

      const loginA = await authService.login({
        email: 'mustak@abc.in',
        password: 'OldPassword@123',
      });
      const loginB = await authService.login({
        email: 'userb@other.in',
        password: 'UserBPassword@123',
      });

      const rtA = loginA.tokens.refreshToken;
      const rtB = loginB.tokens.refreshToken;
      const rtAHash = authService.hashToken(rtA);
      const rtBHash = authService.hashToken(rtB);

      await authService.refresh(rtA);
      const rotatedB = await authService.refresh(rtB);
      expect((authService as any).recentlyRotatedTokens.has(rtAHash)).toBe(true);
      expect((authService as any).recentlyRotatedTokens.has(rtBHash)).toBe(true);

      // Reset password for User A -> clears A, leaves B intact
      const forgotA = await authService.forgotPassword({ email: 'mustak@abc.in' });
      await authService.resetPassword({
        token: forgotA.token!,
        newPassword: 'UserAReset@2026',
      });

      expect((authService as any).recentlyRotatedTokens.has(rtAHash)).toBe(false);
      expect((authService as any).recentlyRotatedTokens.has(rtBHash)).toBe(true);
      const graceReplayB1 = await authService.refresh(rtB);
      expect(graceReplayB1.tokens.refreshToken).toBe(rotatedB.tokens.refreshToken);

      // Full logout for User A -> still leaves User B intact
      const loginA2 = await authService.login({
        email: 'mustak@abc.in',
        password: 'UserAReset@2026',
      });
      const rtA2 = loginA2.tokens.refreshToken;
      const rtA2Hash = authService.hashToken(rtA2);
      await authService.refresh(rtA2);
      expect((authService as any).recentlyRotatedTokens.has(rtA2Hash)).toBe(true);

      await authService.logout('user_abc');
      expect((authService as any).recentlyRotatedTokens.has(rtA2Hash)).toBe(false);
      expect((authService as any).recentlyRotatedTokens.has(rtBHash)).toBe(true);
      const graceReplayB2 = await authService.refresh(rtB);
      expect(graceReplayB2.tokens.refreshToken).toBe(rotatedB.tokens.refreshToken);
    });
  });

  describe('16. JWT Token-Type Isolation (PASSWORD_RESET vs ACCESS)', () => {
    it('rejects PASSWORD_RESET tokens in JwtStrategy.validate and over HTTP Bearer/query auth while keeping password reset and legitimate access tokens working', async () => {
      const { JwtModule, JwtService } = await import('@nestjs/jwt');
      const { ConfigService } = await import('@nestjs/config');
      const { PrismaService } = await import('../prisma/prisma.service.js');

      const realModule = await Test.createTestingModule({
        imports: [JwtModule.register({})],
        controllers: [AuthController],
        providers: [
          AuthService,
          JwtStrategy,
          { provide: PrismaService, useValue: mockPrisma },
          { provide: ConfigService, useValue: mockConfig },
        ],
      }).compile();

      const httpApp = realModule.createNestApplication();
      httpApp.setGlobalPrefix('api');
      await httpApp.init();

      try {
        const realJwt = realModule.get(JwtService);
        const realStrategy = realModule.get(JwtStrategy);
        const realAuthService = realModule.get(AuthService);

        const forgot = await realAuthService.forgotPassword({ email: 'mustak@abc.in' });
        const resetToken = forgot.token!;
        expect(resetToken).toBeDefined();

        // Direct JwtStrategy check rejects PASSWORD_RESET, untyped, pwdSig-bearing, and REFRESH payloads
        const decodedReset = realJwt.verify(resetToken, { secret: ACCESS_SECRET });
        await expect(realStrategy.validate(decodedReset)).rejects.toThrow(UnauthorizedException);
        await expect(
          realStrategy.validate({
            sub: 'user_abc',
            tenantId: 'tenant_abc',
            role: 'ADMIN',
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 900,
          }),
        ).rejects.toThrow(UnauthorizedException);
        await expect(
          realStrategy.validate({
            sub: 'user_abc',
            tenantId: 'tenant_abc',
            role: 'ADMIN',
            type: 'ACCESS',
            pwdSig: 'forged',
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 900,
          }),
        ).rejects.toThrow(UnauthorizedException);
        await expect(
          realStrategy.validate({
            sub: 'user_abc',
            tenantId: 'tenant_abc',
            role: 'ADMIN',
            type: 'REFRESH',
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 900,
          }),
        ).rejects.toThrow(UnauthorizedException);

        // HTTP protected route rejects untyped and PASSWORD_RESET tokens in both Bearer header and ?token= query param
        const untypedJwt = realJwt.sign(
          { sub: 'user_abc', tenantId: 'tenant_abc', role: 'ADMIN' },
          { secret: ACCESS_SECRET },
        );
        await request(httpApp.getHttpServer())
          .get('/api/auth/me')
          .set('Authorization', `Bearer ${untypedJwt}`)
          .expect(401);

        await request(httpApp.getHttpServer())
          .get('/api/auth/me')
          .set('Authorization', `Bearer ${resetToken}`)
          .expect(401);

        await request(httpApp.getHttpServer())
          .get(`/api/auth/me?token=${encodeURIComponent(resetToken)}`)
          .expect(401);

        // Legitimate login access token (explicit type: ACCESS) succeeds on /api/auth/me
        const loginRes = await realAuthService.login({
          email: 'mustak@abc.in',
          password: 'OldPassword@123',
        });
        const decodedAccess = realJwt.verify(loginRes.tokens.accessToken, { secret: ACCESS_SECRET });
        expect(decodedAccess.type).toBe('ACCESS');

        const meRes = await request(httpApp.getHttpServer())
          .get('/api/auth/me')
          .set('Authorization', `Bearer ${loginRes.tokens.accessToken}`)
          .expect(200);
        expect(meRes.body.id).toBe('user_abc');

        // M-2: Valid ACCESS JWT passed in ?token= query parameter must be rejected (401)
        await request(httpApp.getHttpServer())
          .get(`/api/auth/me?token=${encodeURIComponent(loginRes.tokens.accessToken)}`)
          .expect(401);

        // Password reset itself still succeeds using the same PASSWORD_RESET token
        await request(httpApp.getHttpServer())
          .post('/api/auth/reset-password')
          .send({ token: resetToken, newPassword: 'AfterTypeFix@2026' })
          .expect(200);
      } finally {
        await httpApp.close();
      }
    });

    it('suppresses password-reset emails when PASSWORD_RESET_EMAIL_ENABLED is false even if AUTH_EMAIL_DELIVERY_ENABLED is true', async () => {
      envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'true';
      envValues.PASSWORD_RESET_EMAIL_ENABLED = 'false';

      const res = await authService.forgotPassword({ email: 'mustak@abc.in' });
      expect(res.success).toBe(true);
      expect(mockResendAdapter.send).not.toHaveBeenCalled();
    });
  });
});
