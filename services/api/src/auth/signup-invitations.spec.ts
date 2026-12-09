import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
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
import { AuthEmailService } from './auth-email.service.js';
import { JwtStrategy } from './jwt.strategy.js';
import { UsersController } from '../users/users.controller.js';
import { UsersService } from '../users/users.service.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import { RolesGuard } from './roles.guard.js';
import { RateLimitGuard } from '../common/rate-limit.guard.js';
import { ResendEmailAdapter } from '../integrations/adapters/resend-email.adapter.js';

describe('Public Signup, Email Verification & Workspace Invitations', () => {
  const ACCESS_SECRET = 'signup_test_access_secret_at_least_16_chars';
  const REFRESH_SECRET = 'signup_test_refresh_secret_at_least_16_chars';

  let tenants: any[];
  let users: any[];
  let verificationTokens: any[];
  let invitations: any[];
  let refreshTokens: any[];
  let auditLogs: any[];
  let mockPrisma: any;
  let mockJwt: any;
  let mockConfig: any;
  let envValues: Record<string, string | undefined>;
  let mockResendAdapter: any;
  let authEmailService: AuthEmailService;
  let authService: AuthService;
  let usersService: UsersService;
  let jwtStrategy: JwtStrategy;
  let originalNodeEnv: string | undefined;
  let originalEmailDeliveryEnabled: string | undefined;
  let originalEmailTestRecipient: string | undefined;
  let originalFetch: typeof globalThis.fetch;

  const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

  const matchesEmail = (stored: string, filter: any) => {
    if (typeof filter === 'string') return stored === filter;
    if (filter?.equals && filter?.mode === 'insensitive') {
      return stored.toLowerCase() === String(filter.equals).toLowerCase();
    }
    return stored === filter?.equals;
  };

  const ALL_PROTECTED_TENANT_RELATIONS = [
    'customers',
    'invoices',
    'payments',
    'paymentRefunds',
    'paymentOrderIntents',
    'collectionCases',
    'followUpTasks',
    'callSessions',
    'recordingPlaybackTickets',
    'notifications',
    'notificationOutbox',
    'integrationCfgs',
    'actionProposals',
    'voicePrompts',
    'documentDeliveryRequests',
    'deliveryAttempts',
    'workspaceInvitations',
  ] as const;

  const hydrateUser = (found: any, include?: any) => {
    if (!found) return null;
    if (!include) return { ...found };
    const tenant = tenants.find((t) => t.id === found.tenantId);
    const tenantUsers = users.filter((u) => u.tenantId === found.tenantId);
    const tenantInvites = invitations.filter((i) => i.tenantId === found.tenantId);
    const overrides = ((tenant as any)?._protectedOverrides ?? {}) as Record<string, number>;
    let userTokens = verificationTokens
      .filter((vt) => vt.userId === found.id)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    if (include.emailVerificationTokens?.where?.usedAt === null) {
      userTokens = userTokens.filter((vt) => vt.usedAt === null);
    }
    const counts: Record<string, number> = {
      users: overrides.users ?? tenantUsers.length,
    };
    for (const rel of ALL_PROTECTED_TENANT_RELATIONS) {
      counts[rel] =
        overrides[rel] ?? (rel === 'workspaceInvitations' ? tenantInvites.length : 0);
    }
    if ((tenant as any)?._customersCount) {
      counts.customers = (tenant as any)._customersCount;
    }

    return {
      ...found,
      ...(include.tenant
        ? {
            tenant: {
              ...tenant,
              users: tenantUsers,
              _count: counts,
            },
          }
        : {}),
      ...(include.emailVerificationTokens ? { emailVerificationTokens: userTokens } : {}),
    };
  };

  beforeEach(() => {
    originalNodeEnv = process.env.NODE_ENV;
    originalEmailDeliveryEnabled = process.env.EMAIL_DELIVERY_ENABLED;
    originalEmailTestRecipient = process.env.EMAIL_TEST_RECIPIENT;
    originalFetch = globalThis.fetch;
    process.env.NODE_ENV = 'test';
    delete process.env.EMAIL_DELIVERY_ENABLED;
    delete process.env.EMAIL_TEST_RECIPIENT;

    const abcHash = bcrypt.hashSync('AbcAdmin@2026', 4);
    const inactiveHash = bcrypt.hashSync('LegacyInactive@2026', 4);

    tenants = [
      { id: 'tenant_abc', name: 'ABC', slug: 'abc', createdAt: new Date('2026-12-01T00:00:00Z') },
    ];
    users = [
      {
        id: 'user_abc_admin',
        email: 'mustakmohammad396@gmail.com',
        passwordHash: abcHash,
        name: 'mustak',
        role: 'ADMIN',
        isActive: true,
        emailVerifiedAt: new Date('2026-12-01T00:00:00Z'),
        tenantId: 'tenant_abc',
        tokensValidAfter: null,
        createdAt: new Date('2026-12-01T00:00:00Z'),
        updatedAt: new Date('2026-12-01T00:00:00Z'),
      },
      {
        id: 'user_legacy_inactive',
        email: 'disabled.legacy@abc.in',
        passwordHash: inactiveHash,
        name: 'Disabled Legacy',
        role: 'AGENT',
        isActive: false,
        emailVerifiedAt: null,
        tenantId: 'tenant_abc',
        tokensValidAfter: null,
        createdAt: new Date('2026-12-01T00:00:00Z'),
        updatedAt: new Date('2026-12-01T00:00:00Z'),
      },
    ];
    verificationTokens = [];
    invitations = [];
    refreshTokens = [];
    auditLogs = [];

    envValues = {
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: ACCESS_SECRET,
      JWT_REFRESH_SECRET: REFRESH_SECRET,
      FRONTEND_URL: 'https://app.mycashflo.com',
      AUTH_EMAIL_DELIVERY_ENABLED: 'true',
      RESEND_API_KEY: 're_live_example_1234567890',
      EMAIL_FROM: 'myCashflo <no-reply@mycashflo.com>',
    };

    mockConfig = {
      get: vi.fn((key: string) => envValues[key]),
    };

    mockJwt = {
      sign: vi.fn((payload, options) => {
        const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
        const iat = Math.floor(Date.now() / 1000);
        const body = Buffer.from(JSON.stringify({ iat, exp: iat + (options.expiresIn || 3600), ...payload })).toString('base64url');
        const sig = crypto.createHmac('sha256', options.secret).update(`${header}.${body}`).digest('base64url');
        return `${header}.${body}.${sig}`;
      }),
      verify: vi.fn(),
    };

    mockPrisma = {
      tenant: {
        findUnique: vi.fn(async ({ where }) => {
          return tenants.find((t) => (where.id ? t.id === where.id : t.slug === where.slug)) || null;
        }),
        create: vi.fn(async ({ data }) => {
          if (tenants.some((t) => t.slug === data.slug)) {
            const p2002: any = new Error('Unique constraint failed on Tenant.slug');
            p2002.code = 'P2002';
            p2002.meta = { target: ['slug'] };
            throw p2002;
          }
          const t = { id: `tenant_${tenants.length + 1}`, createdAt: new Date(), ...data };
          tenants.push(t);
          return t;
        }),
        update: vi.fn(async ({ where, data }) => {
          const idx = tenants.findIndex((t) => t.id === where.id);
          if (idx === -1) {
            const p2025: any = new Error('Record to update not found');
            p2025.code = 'P2025';
            throw p2025;
          }
          if (data.slug && tenants.some((t, i) => i !== idx && t.slug === data.slug)) {
            const p2002: any = new Error('Unique constraint failed on Tenant.slug');
            p2002.code = 'P2002';
            p2002.meta = { target: ['slug'] };
            throw p2002;
          }
          tenants[idx] = { ...tenants[idx], ...data, updatedAt: new Date() };
          return { ...tenants[idx] };
        }),
        delete: vi.fn(async ({ where }) => {
          const hasAudits = auditLogs.some((a) => a.tenantId === where.id);
          if (hasAudits) {
            const p2003: any = new Error('Foreign key constraint failed on AuditLog_userId_fkey');
            p2003.code = 'P2003';
            throw p2003;
          }
          tenants = tenants.filter((t) => t.id !== where.id);
          users = users.filter((u) => u.tenantId !== where.id);
          verificationTokens = verificationTokens.filter((v) => v.tenantId !== where.id);
          return { id: where.id };
        }),
        deleteMany: vi.fn(async ({ where }) => {
          const matches = tenants.filter((t) => {
            const matchId = where.id === undefined || t.id === where.id;
            const matchNoUsers =
              !where.users?.none || users.filter((u) => u.tenantId === t.id).length === 0;
            return matchId && matchNoUsers;
          });
          const removeIds = new Set(matches.map((t) => t.id));
          tenants = tenants.filter((t) => !removeIds.has(t.id));
          return { count: removeIds.size };
        }),
      },
      user: {
        findFirst: vi.fn(async ({ where, include }) => {
          const found = users.find(
            (u) =>
              (where.id === undefined || u.id === where.id) &&
              (where.tenantId === undefined || u.tenantId === where.tenantId) &&
              (where.isActive === undefined || u.isActive === where.isActive) &&
              (where.emailVerifiedAt === undefined ||
                (where.emailVerifiedAt === null ? u.emailVerifiedAt === null : true)) &&
              (where.email === undefined || matchesEmail(u.email, where.email)),
          );
          return hydrateUser(found, include);
        }),
        findMany: vi.fn(async ({ where, include }) => {
          return users
            .filter(
              (u) =>
                (where.tenantId === undefined || u.tenantId === where.tenantId) &&
                (where.isActive === undefined || u.isActive === where.isActive) &&
                (where.email === undefined || matchesEmail(u.email, where.email)),
            )
            .map((u) => hydrateUser(u, include ?? { tenant: true }));
        }),
        findUnique: vi.fn(async ({ where }) => {
          return users.find((u) => (where.id ? u.id === where.id : u.email === where.email)) || null;
        }),
        create: vi.fn(async ({ data }) => {
          if (users.some((u) => u.email.toLowerCase() === data.email.toLowerCase())) {
            const p2002: any = new Error('Unique constraint failed on User.email');
            p2002.code = 'P2002';
            p2002.meta = { target: ['email'] };
            throw p2002;
          }
          const created = {
            id: `user_${users.length + 1}`,
            isActive: true,
            tokensValidAfter: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
          };
          users.push(created);
          return created;
        }),
        update: vi.fn(async ({ where, data }) => {
          const u = users.find((x) => x.id === where.id);
          if (!u) return null;
          Object.assign(u, data, { updatedAt: data.updatedAt ?? new Date() });
          return { ...u };
        }),
        updateMany: vi.fn(async ({ where, data }) => {
          let count = 0;
          for (const u of users) {
            const matchId = where.id === undefined || u.id === where.id;
            const matchTenant = where.tenantId === undefined || u.tenantId === where.tenantId;
            const matchActive = where.isActive === undefined || u.isActive === where.isActive;
            const matchRole = where.role === undefined || u.role === where.role;
            const matchVerified =
              where.emailVerifiedAt === undefined ||
              (where.emailVerifiedAt === null ? u.emailVerifiedAt === null : true);
            const matchUpdatedAt =
              where.updatedAt === undefined ||
              (u.updatedAt instanceof Date &&
                where.updatedAt instanceof Date &&
                u.updatedAt.getTime() === where.updatedAt.getTime());
            if (matchId && matchTenant && matchActive && matchRole && matchVerified && matchUpdatedAt) {
              Object.assign(u, data, { updatedAt: data.updatedAt ?? new Date() });
              count++;
            }
          }
          return { count };
        }),
        deleteMany: vi.fn(async ({ where }) => {
          const targets = users.filter(
            (u) =>
              (where.id === undefined || u.id === where.id) &&
              (where.tenantId === undefined || u.tenantId === where.tenantId) &&
              (where.isActive === undefined || u.isActive === where.isActive) &&
              (where.role === undefined || u.role === where.role) &&
              (where.emailVerifiedAt === undefined ||
                (where.emailVerifiedAt === null ? u.emailVerifiedAt === null : true)),
          );
          for (const u of targets) {
            if (auditLogs.some((a) => a.userId === u.id)) {
              const p2003: any = new Error('Foreign key constraint failed on AuditLog_userId_fkey');
              p2003.code = 'P2003';
              throw p2003;
            }
          }
          const removeIds = new Set(targets.map((u) => u.id));
          users = users.filter((u) => !removeIds.has(u.id));
          verificationTokens = verificationTokens.filter((vt) => !removeIds.has(vt.userId));
          return { count: removeIds.size };
        }),
      },
      emailVerificationToken: {
        findUnique: vi.fn(async ({ where, include }) => {
          const rec = verificationTokens.find((v) => v.tokenHash === where.tokenHash);
          if (!rec) return null;
          return {
            ...rec,
            ...(include?.user ? { user: users.find((u) => u.id === rec.userId) } : {}),
          };
        }),
        create: vi.fn(async ({ data }) => {
          const rec = { id: `evt_${verificationTokens.length + 1}`, usedAt: null, createdAt: new Date(), ...data };
          verificationTokens.push(rec);
          return rec;
        }),
        updateMany: vi.fn(async ({ where, data }) => {
          let count = 0;
          for (const rec of verificationTokens) {
            const matchId = where.id === undefined || rec.id === where.id;
            const matchUser = where.userId === undefined || rec.userId === where.userId;
            const matchUsed = where.usedAt === undefined || (where.usedAt === null ? rec.usedAt === null : true);
            const matchExp = !where.expiresAt?.gt || rec.expiresAt > where.expiresAt.gt;
            if (matchId && matchUser && matchUsed && matchExp) {
              Object.assign(rec, data);
              count++;
            }
          }
          return { count };
        }),
      },
      workspaceInvitation: {
        findUnique: vi.fn(async ({ where }) => invitations.find((i) => i.tokenHash === where.tokenHash) || null),
        findFirst: vi.fn(async ({ where }) => {
          return (
            invitations.find(
              (i) =>
                (where.id === undefined || i.id === where.id) &&
                (where.tenantId === undefined || i.tenantId === where.tenantId),
            ) || null
          );
        }),
        findMany: vi.fn(async ({ where }) =>
          invitations.filter((i) => where.tenantId === undefined || i.tenantId === where.tenantId),
        ),
        create: vi.fn(async ({ data }) => {
          const inv = {
            id: `inv_${invitations.length + 1}`,
            acceptedAt: null,
            revokedAt: null,
            createdAt: new Date(),
            ...data,
          };
          invitations.push(inv);
          return inv;
        }),
        update: vi.fn(async ({ where, data }) => {
          const inv = invitations.find((i) => i.id === where.id);
          if (inv) Object.assign(inv, data);
          return inv;
        }),
        updateMany: vi.fn(async ({ where, data }) => {
          let count = 0;
          for (const inv of invitations) {
            const mId = where.id === undefined || inv.id === where.id;
            const mTenant = where.tenantId === undefined || inv.tenantId === where.tenantId;
            const mEmail = where.email === undefined || matchesEmail(inv.email, where.email);
            const mAccepted = where.acceptedAt === undefined || (where.acceptedAt === null ? inv.acceptedAt === null : true);
            const mRevoked = where.revokedAt === undefined || (where.revokedAt === null ? inv.revokedAt === null : true);
            const mExp = !where.expiresAt?.gt || inv.expiresAt > where.expiresAt.gt;
            if (mId && mTenant && mEmail && mAccepted && mRevoked && mExp) {
              Object.assign(inv, data);
              count++;
            }
          }
          return { count };
        }),
      },
      refreshToken: {
        create: vi.fn(async ({ data }) => {
          const rt = { id: `rt_${refreshTokens.length + 1}`, revoked: false, ...data };
          refreshTokens.push(rt);
          return rt;
        }),
        count: vi.fn(async ({ where }) => {
          return refreshTokens.filter((rt) => where?.userId === undefined || rt.userId === where.userId).length;
        }),
      },
      paymentPromise: {
        count: vi.fn(async ({ where }) => {
          const t = tenants.find((x) => x.id === where?.tenantId);
          return Number((t as any)?._protectedOverrides?.paymentPromises ?? 0);
        }),
      },
      auditLog: {
        create: vi.fn(async ({ data }) => {
          const row = { id: `aud_${auditLogs.length + 1}`, createdAt: new Date(), ...data };
          auditLogs.push(row);
          return row;
        }),
        count: vi.fn(async ({ where }) => {
          return auditLogs.filter((a) => {
            const matchTenant = where?.tenantId === undefined || a.tenantId === where.tenantId;
            const matchActionNotIn =
              !where?.action?.notIn || !where.action.notIn.includes(a.action);
            return matchTenant && matchActionNotIn;
          }).length;
        }),
      },
      $transaction: vi.fn(async (cb) => {
        const snapTenants = tenants.map((t) => ({ ...t }));
        const snapUsers = users.map((u) => ({ ...u }));
        const snapTokens = verificationTokens.map((v) => ({ ...v }));
        const snapInvites = invitations.map((i) => ({ ...i }));
        const snapAudit = auditLogs.map((a) => ({ ...a }));
        let txMutated = false;
        const wrapModel = (model: any) => {
          if (!model || typeof model !== 'object') return model;
          const wrapped: any = { ...model };
          for (const op of ['create', 'update', 'delete'] as const) {
            if (typeof model[op] === 'function') {
              wrapped[op] = async (...args: any[]) => {
                const res = await model[op](...args);
                txMutated = true;
                return res;
              };
            }
          }
          for (const op of ['updateMany', 'deleteMany'] as const) {
            if (typeof model[op] === 'function') {
              wrapped[op] = async (...args: any[]) => {
                const res = await model[op](...args);
                if (res && res.count > 0) txMutated = true;
                return res;
              };
            }
          }
          return wrapped;
        };
        const txClient = {
          ...mockPrisma,
          tenant: wrapModel(mockPrisma.tenant),
          user: wrapModel(mockPrisma.user),
          emailVerificationToken: wrapModel(mockPrisma.emailVerificationToken),
          workspaceInvitation: wrapModel(mockPrisma.workspaceInvitation),
          refreshToken: wrapModel(mockPrisma.refreshToken),
          auditLog: wrapModel(mockPrisma.auditLog),
        };
        try {
          return await cb(txClient);
        } catch (err) {
          if (txMutated) {
            tenants = snapTenants;
            users = snapUsers;
            verificationTokens = snapTokens;
            invitations = snapInvites;
            auditLogs = snapAudit;
          }
          throw err;
        }
      }),
    };

    mockResendAdapter = {
      send: vi.fn().mockResolvedValue({
        messageId: 're_msg_signup_1',
        provider: 'RESEND',
        status: 'SENT',
        outcomeClass: 'SENT',
        isSimulated: false,
      }),
    };

    const mockAuditLogsService = {
      log: vi.fn(async (params: any) => {
        auditLogs.push({ id: `aud_${auditLogs.length + 1}`, ...params });
      }),
    } as any;

    authEmailService = new AuthEmailService(mockConfig, mockResendAdapter);
    authService = new AuthService(mockPrisma, mockJwt, mockConfig, undefined, authEmailService);
    usersService = new UsersService(mockPrisma, mockAuditLogsService, authEmailService);
    jwtStrategy = new JwtStrategy(mockConfig, mockPrisma);
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalEmailDeliveryEnabled === undefined) delete process.env.EMAIL_DELIVERY_ENABLED;
    else process.env.EMAIL_DELIVERY_ENABLED = originalEmailDeliveryEnabled;
    if (originalEmailTestRecipient === undefined) delete process.env.EMAIL_TEST_RECIPIENT;
    else process.env.EMAIL_TEST_RECIPIENT = originalEmailTestRecipient;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('1. preserves existing provisioned ABC ADMIN login compatibility and blocks unverified / legacy inactive accounts', async () => {
    // Existing provisioned ABC ADMIN logs in cleanly
    const abcLogin = await authService.login({
      email: '  MustakMohammad396@Gmail.com ',
      password: 'AbcAdmin@2026',
    });
    expect(abcLogin.user.role).toBe('ADMIN');
    expect(abcLogin.tokens.accessToken).toBeDefined();

    // Legacy inactive user remains inactive and receives generic error (never offered self-service verification)
    let legacyLoginErr: any = null;
    try {
      await authService.login({ email: 'disabled.legacy@abc.in', password: 'LegacyInactive@2026' });
    } catch (err) {
      legacyLoginErr = err;
    }
    expect(legacyLoginErr).toBeInstanceOf(UnauthorizedException);
    expect(legacyLoginErr.message).toBe('Invalid email or password');
    expect(legacyLoginErr.message).not.toMatch(/verif/i);

    await authService.resendVerification({ email: 'disabled.legacy@abc.in' });
    expect(mockResendAdapter.send).not.toHaveBeenCalled();
    expect(users.find((u) => u.id === 'user_legacy_inactive').isActive).toBe(false);

    await expect(
      jwtStrategy.validate({
        sub: 'user_legacy_inactive',
        tenantId: 'tenant_abc',
        role: 'AGENT',
        type: 'ACCESS',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ).rejects.toThrow('User account is inactive or not found');
  });

  it('2. registers pending ADMIN workspace atomically, blocks unverified login/JWT, verifies once, and activates account', async () => {
    const logSpy = vi.spyOn(Logger.prototype, 'log');
    const warnSpy = vi.spyOn(Logger.prototype, 'warn');

    const regRes = await authService.register({
      companyName: 'Sunrise Logistics Pvt Ltd',
      name: 'Neha <Founder>',
      email: '  NEHA@SUNRISE.IN  ',
      password: 'StrongSignup@2026',
    });

    expect(regRes).toEqual({
      success: true,
      message:
        'If your registration can be completed, a verification link has been sent to your work email address.',
    });

    const newUser = users.find((u) => u.email === 'neha@sunrise.in');
    const newTenant = tenants.find((t) => t.id === newUser.tenantId);
    expect(newUser).toBeDefined();
    expect(newUser.role).toBe('ADMIN');
    expect(newUser.isActive).toBe(false);
    expect(newUser.emailVerifiedAt).toBeNull();
    expect(newTenant.slug).toMatch(/^sunrise-logistics-pvt-ltd-[a-f0-9]{8}$/);
    expect(verificationTokens).toHaveLength(1);

    // Email uses #token= fragment and escaped HTML; raw token never logged
    expect(mockResendAdapter.send).toHaveBeenCalledTimes(1);
    const [mailInput] = mockResendAdapter.send.mock.calls[0];
    expect(mailInput.html).toContain('Neha &lt;Founder&gt;');
    expect(mailInput.text).toContain('https://app.mycashflo.com/verify-email#token=');
    expect(mailInput.text).not.toContain('?token=');

    const tokenFragment = mailInput.text.match(/#token=([^\s]+)/)![1];
    const rawToken = decodeURIComponent(tokenFragment);
    expect(verificationTokens[0].tokenHash).toBe(hashToken(rawToken));
    expect(verificationTokens[0].tokenHash).not.toBe(rawToken);

    const logDump = [...logSpy.mock.calls, ...warnSpy.mock.calls].flat().map(String).join('\n');
    expect(logDump).not.toContain(rawToken);
    expect(logDump).not.toContain('/verify-email#token=');

    // Login and JwtStrategy reject unverified account
    await expect(
      authService.login({ email: 'neha@sunrise.in', password: 'StrongSignup@2026' }),
    ).rejects.toThrow('Email verification required before signing in');

    await expect(
      jwtStrategy.validate({
        sub: newUser.id,
        tenantId: newUser.tenantId,
        role: 'ADMIN',
        type: 'ACCESS',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ).rejects.toThrow('User account is inactive or not found');

    // Defense-in-depth: even if an unverified user were marked isActive=true, JwtStrategy still requires verification
    newUser.isActive = true;
    await expect(
      jwtStrategy.validate({
        sub: newUser.id,
        tenantId: newUser.tenantId,
        role: 'ADMIN',
        type: 'ACCESS',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ).rejects.toThrow('Email verification is required');
    newUser.isActive = false;

    // Verification activates user & sets emailVerifiedAt
    const verifyRes = await authService.verifyEmail({ token: rawToken });
    expect(verifyRes.success).toBe(true);
    expect(newUser.isActive).toBe(true);
    expect(newUser.emailVerifiedAt).toBeInstanceOf(Date);

    // Replay rejected
    await expect(authService.verifyEmail({ token: rawToken })).rejects.toThrow(BadRequestException);

    // Login succeeds after verification
    const loginRes = await authService.login({
      email: 'neha@sunrise.in',
      password: 'StrongSignup@2026',
    });
    expect(loginRes.user.role).toBe('ADMIN');
    expect(loginRes.tokens.accessToken).toBeDefined();
  });

  it('3. rolls back Tenant, User, EmailVerificationToken, and AuditLog atomically if transaction fails', async () => {
    const startTenants = tenants.length;
    const startUsers = users.length;
    mockPrisma.auditLog.create.mockRejectedValueOnce(new Error('Audit write failure'));

    await expect(
      authService.register({
        companyName: 'Rollback Corp',
        name: 'Rollback Admin',
        email: 'rollback@corp.in',
        password: 'StrongPassword@2026',
      }),
    ).rejects.toThrow('Audit write failure');

    expect(tenants).toHaveLength(startTenants);
    expect(users).toHaveLength(startUsers);
    expect(verificationTokens).toHaveLength(0);
    expect(mockResendAdapter.send).not.toHaveBeenCalled();
  });

  it('4. prevents duplicate registration enumeration, protects pending passwords, and recovers expired abandoned signups', async () => {
    // Existing verified account -> identical generic response, no new tenant/user
    const dupRes = await authService.register({
      companyName: 'Spoof ABC',
      name: 'Attacker',
      email: 'MUSTAKMOHAMMAD396@GMAIL.COM',
      password: 'AttackerPassword@2026',
    });
    expect(dupRes.success).toBe(true);
    expect(tenants).toHaveLength(1);
    expect(mockResendAdapter.send).not.toHaveBeenCalled();

    // First pending registration
    await authService.register({
      companyName: 'Pending Co',
      name: 'First Owner',
      email: 'owner@pending.in',
      password: 'OwnerPassword@2026',
    });
    const firstHash = users.find((u) => u.email === 'owner@pending.in').passwordHash;

    // Repeated attempt while unexpired does not create another tenant or overwrite passwordHash
    await authService.register({
      companyName: 'Hijack Co',
      name: 'Hijacker',
      email: 'owner@pending.in',
      password: 'HijackPassword@2026',
    });
    expect(tenants.filter((t) => t.name === 'Hijack Co')).toHaveLength(0);
    expect(users.find((u) => u.email === 'owner@pending.in').passwordHash).toBe(firstHash);

    // Expire pending token -> expired verification fails, and re-registration safely replaces abandoned pending tenant
    verificationTokens[0].expiresAt = new Date(Date.now() - 60_000);
    const expiredRawToken = decodeURIComponent(
      mockResendAdapter.send.mock.calls[0][0].text.match(/#token=([^\s]+)/)![1],
    );
    await expect(authService.verifyEmail({ token: expiredRawToken })).rejects.toThrow(
      'Invalid or expired email verification token',
    );

    await authService.register({
      companyName: 'Fresh Pending Co',
      name: 'Real Owner',
      email: 'owner@pending.in',
      password: 'FreshOwnerPassword@2026',
    });
    expect(tenants.filter((t) => t.name === 'Pending Co')).toHaveLength(0);
    expect(tenants.filter((t) => t.name === 'Fresh Pending Co')).toHaveLength(1);
    // Preserves audit integrity without deleting original registration AuditLog or hitting P2003
    const ownerUser = users.find((u) => u.email === 'owner@pending.in');
    const ownerAudits = auditLogs.filter((a) => a.userId === ownerUser.id).map((a) => a.action);
    expect(ownerAudits).toContain('auth.workspace_registered');
    expect(ownerAudits).toContain('auth.workspace_reregistered');

    // New verification token activates workspace while old expired token remains invalid
    const newRawToken = decodeURIComponent(
      mockResendAdapter.send.mock.calls[1][0].text.match(/#token=([^\s]+)/)![1],
    );
    await expect(authService.verifyEmail({ token: expiredRawToken })).rejects.toThrow(
      'Invalid or expired email verification token',
    );
    const verifyNew = await authService.verifyEmail({ token: newRawToken });
    expect(verifyNew.success).toBe(true);
    expect(users.find((u) => u.email === 'owner@pending.in').isActive).toBe(true);
  });

  it('4d. enforces 60s resend cooldown, atomic concurrent CAS, and preserves unexpired tokens', async () => {
    await authService.register({
      companyName: 'Resend Co',
      name: 'Resend Owner',
      email: 'resend.owner@co.in',
      password: 'ResendOwner@2026',
    });

    const firstTokenMatch = mockResendAdapter.send.mock.calls[0][0].text.match(/#token=([^\s]+)/)!;
    const firstRawToken = decodeURIComponent(firstTokenMatch[1]);
    const owner = users.find((u) => u.email === 'resend.owner@co.in');

    // Immediate resend (< 60s cooldown) -> suppressed without extra email or token
    const suppressed = await authService.resendVerification({ email: '  RESEND.OWNER@CO.IN ' });
    expect(suppressed.success).toBe(true);
    expect(mockResendAdapter.send).toHaveBeenCalledTimes(1);
    expect(verificationTokens.filter((t) => t.userId === owner.id)).toHaveLength(1);

    // Move first token createdAt past the 60s cooldown while keeping expiresAt valid
    verificationTokens
      .filter((t) => t.userId === owner.id)
      .forEach((t) => {
        t.createdAt = new Date(Date.now() - 61_000);
      });

    // Simulate concurrent resend requests hitting the same user snapshot before CAS commit
    const [res1, res2] = await Promise.allSettled([
      authService.resendVerification({ email: 'resend.owner@co.in' }),
      authService.resendVerification({ email: 'resend.owner@co.in' }),
    ]);
    expect(res1.status).toBe('fulfilled');
    expect(res2.status).toBe('fulfilled');
    expect((res1 as PromiseFulfilledResult<any>).value).toEqual(
      (res2 as PromiseFulfilledResult<any>).value,
    );

    const ownerTokens = verificationTokens.filter((t) => t.userId === owner.id);
    expect(ownerTokens).toHaveLength(2);
    expect(mockResendAdapter.send).toHaveBeenCalledTimes(2);
    // Original unexpired token must NOT have been invalidated by the resend
    expect(ownerTokens.every((t) => t.usedAt === null)).toBe(true);

    // Clicking the earlier email link still succeeds and activates the account
    const verifyRes = await authService.verifyEmail({ token: firstRawToken });
    expect(verifyRes.success).toBe(true);
    expect(owner.isActive).toBe(true);
    expect(owner.emailVerifiedAt).toBeInstanceOf(Date);
  });

  it('4b. handles simultaneous registrations, concurrent expired pending updates, protected relations, and narrow P2002/P2025/P2003 errors', async () => {
    // 1. Simultaneous registration for identical new email -> both see existingUser=null pre-commit, second hits email P2002
    let firstFindCount = 0;
    const origFindFirst = mockPrisma.user.findFirst;
    mockPrisma.user.findFirst = vi.fn(async (args: any) => {
      if (args?.where?.email?.equals === 'race@concurrent.in' && firstFindCount < 2) {
        firstFindCount++;
        return null;
      }
      return origFindFirst(args);
    });

    const [dup1, dup2] = await Promise.allSettled([
      authService.register({
        companyName: 'Concurrent One',
        name: 'Founder A',
        email: 'race@concurrent.in',
        password: 'ConcurrentPass@2026',
      }),
      authService.register({
        companyName: 'Concurrent Two',
        name: 'Founder B',
        email: 'RACE@concurrent.in',
        password: 'ConcurrentPass@2026',
      }),
    ]);

    expect(dup1.status).toBe('fulfilled');
    expect(dup2.status).toBe('fulfilled');
    expect((dup1 as PromiseFulfilledResult<any>).value).toEqual((dup2 as PromiseFulfilledResult<any>).value);
    expect(users.filter((u) => u.email === 'race@concurrent.in')).toHaveLength(1);

    mockPrisma.user.findFirst = origFindFirst;

    // 2. Simultaneous replacement of the same expired pending signup -> optimistic CAS on updatedAt allows one winner cleanly
    await authService.register({
      companyName: 'Abandoned Co',
      name: 'Owner',
      email: 'expired.race@co.in',
      password: 'ExpiredRace@2026',
    });
    const abandonedUser = users.find((u) => u.email === 'expired.race@co.in');
    verificationTokens
      .filter((t) => t.userId === abandonedUser.id)
      .forEach((t) => {
        t.expiresAt = new Date(Date.now() - 60_000);
      });

    // Interleave both concurrent transactions after reading the same pre-update user snapshot
    const origUpdateMany = mockPrisma.user.updateMany;
    let firstSnapshotReads = 0;
    let releaseSecondReader: (() => void) | null = null;
    const secondReadGate = new Promise<void>((resolve) => {
      releaseSecondReader = resolve;
    });
    mockPrisma.user.findFirst = vi.fn(async (args: any) => {
      if (args?.where?.email?.equals === 'expired.race@co.in') {
        firstSnapshotReads++;
        const snap = await origFindFirst(args);
        if (firstSnapshotReads === 1) {
          await secondReadGate;
        } else if (firstSnapshotReads === 2) {
          releaseSecondReader?.();
        }
        return snap;
      }
      return origFindFirst(args);
    });

    const [rep1, rep2] = await Promise.all([
      authService.register({
        companyName: 'Replaced Co 1',
        name: 'Real Owner 1',
        email: 'expired.race@co.in',
        password: 'ReplacedPass1@2026',
      }),
      authService.register({
        companyName: 'Replaced Co 2',
        name: 'Real Owner 2',
        email: 'expired.race@co.in',
        password: 'ReplacedPass2@2026',
      }),
    ]);

    mockPrisma.user.findFirst = origFindFirst;
    mockPrisma.user.updateMany = origUpdateMany;

    expect(rep1.success).toBe(true);
    expect(rep2.success).toBe(true);
    expect(users.filter((u) => u.email === 'expired.race@co.in')).toHaveLength(1);
    expect(tenants.filter((t) => t.name === 'Replaced Co 1' || t.name === 'Replaced Co 2')).toHaveLength(1);
    expect(users.find((u) => u.id === 'user_abc_admin')?.isActive).toBe(true);
    expect(auditLogs.some((a) => a.userId === abandonedUser.id && a.action === 'auth.workspace_registered')).toBe(
      true,
    );

    // 3. Narrow error handling: email P2002 -> genericResponse; slug P2002 -> retries cleanly; unrelated P2002/P2025/P2003 -> re-thrown
    mockPrisma.user.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint on User_email_normalized_unique_idx'), {
        code: 'P2002',
        meta: { target: 'User_email_normalized_unique_idx' },
      }),
    );
    const emailConflictRes = await authService.register({
      companyName: 'Norm Conflict Co',
      name: 'Norm User',
      email: 'norm.conflict@co.in',
      password: 'StrongPassword@2026',
    });
    expect(emailConflictRes.success).toBe(true);

    mockPrisma.tenant.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint on slug'), {
        code: 'P2002',
        meta: { target: ['slug'] },
      }),
    );
    await authService.register({
      companyName: 'Slug Retry Co',
      name: 'Slug Owner',
      email: 'slug.retry@co.in',
      password: 'StrongPassword@2026',
    });
    expect(tenants.some((t) => t.name === 'Slug Retry Co')).toBe(true);

    mockPrisma.emailVerificationToken.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint on tokenHash'), {
        code: 'P2002',
        meta: { target: ['tokenHash'] },
      }),
    );
    await expect(
      authService.register({
        companyName: 'TokenHash Conflict Co',
        name: 'Owner',
        email: 'tokenhash.err@co.in',
        password: 'StrongPassword@2026',
      }),
    ).rejects.toThrow(/tokenHash/);

    mockPrisma.user.create.mockRejectedValueOnce(
      Object.assign(new Error('Foreign key constraint failed on AuditLog_userId_fkey'), {
        code: 'P2003',
      }),
    );
    await expect(
      authService.register({
        companyName: 'Unexpected FK Co',
        name: 'Owner',
        email: 'fk.err@co.in',
        password: 'StrongPassword@2026',
      }),
    ).rejects.toThrow(/P2003|Foreign key/i);

    mockPrisma.user.create.mockRejectedValueOnce(
      Object.assign(new Error('Record not found'), { code: 'P2025' }),
    );
    await expect(
      authService.register({
        companyName: 'Unexpected P2025 Co',
        name: 'Owner',
        email: 'p2025.err@co.in',
        password: 'StrongPassword@2026',
      }),
    ).rejects.toThrow(/Record not found/i);
  }, 15000);

  it('4c. prevents abandoned-signup replacement when tenant contains ANY protected relation, RefreshToken, or non-signup AuditLog', async () => {
    await authService.register({
      companyName: 'Protected Guard Co',
      name: 'Pending Owner',
      email: 'protected.rel@co.in',
      password: 'ProtectedRel@2026',
    });

    const guardedUser = users.find((u) => u.email === 'protected.rel@co.in');
    const guardedTenant = tenants.find((t) => t.id === guardedUser.tenantId);

    for (const rel of [
      ...ALL_PROTECTED_TENANT_RELATIONS,
      'users',
      'paymentPromises',
    ] as const) {
      verificationTokens
        .filter((t) => t.userId === guardedUser.id)
        .forEach((t) => {
          t.expiresAt = new Date(Date.now() - 60_000);
        });
      guardedTenant._protectedOverrides = { [rel]: rel === 'users' ? 2 : 1 };
      const hashBefore = guardedUser.passwordHash;

      await authService.register({
        companyName: `Blocked By ${rel}`,
        name: 'Attacker',
        email: 'protected.rel@co.in',
        password: 'OtherPassword@2026',
      });
      expect(tenants.some((t) => t.name === `Blocked By ${rel}`)).toBe(false);
      expect(guardedUser.passwordHash).toBe(hashBefore);
    }
    delete guardedTenant._protectedOverrides;

    // RefreshToken or non-signup AuditLog also blocks replacement
    verificationTokens
      .filter((t) => t.userId === guardedUser.id)
      .forEach((t) => {
        t.expiresAt = new Date(Date.now() - 60_000);
      });
    refreshTokens.push({ id: 'rt_guard_1', userId: guardedUser.id, revoked: false });
    const hashBeforeRt = guardedUser.passwordHash;
    await authService.register({
      companyName: 'Blocked By RefreshToken',
      name: 'Attacker',
      email: 'protected.rel@co.in',
      password: 'OtherPassword@2026',
    });
    expect(guardedUser.passwordHash).toBe(hashBeforeRt);
    refreshTokens = [];

    auditLogs.push({
      id: 'aud_non_signup',
      tenantId: guardedTenant.id,
      userId: guardedUser.id,
      action: 'platform.tenant_status_updated',
    });
    await authService.register({
      companyName: 'Blocked By NonSignupAudit',
      name: 'Attacker',
      email: 'protected.rel@co.in',
      password: 'OtherPassword@2026',
    });
    expect(guardedUser.passwordHash).toBe(hashBeforeRt);
  }, 15000);

  it('5. enforces Admin-only invitation restrictions (AGENT/MANAGER only), tenant isolation, and atomic concurrent acceptance', async () => {
    const adminCtx = { userId: 'user_abc_admin', tenantId: 'tenant_abc', role: 'ADMIN' as const };
    const managerCtx = { userId: 'user_mgr', tenantId: 'tenant_abc', role: 'MANAGER' as const };
    const otherAdminCtx = { userId: 'other_admin', tenantId: 'tenant_other', role: 'ADMIN' as const };

    // Non-admin blocked
    await expect(
      usersService.createInvitation(managerCtx, { email: 'a@abc.in', role: 'AGENT' }),
    ).rejects.toThrow(ForbiddenException);

    // ADMIN and SUPER_ADMIN roles forbidden for invitations
    await expect(
      usersService.createInvitation(adminCtx, { email: 'a@abc.in', role: 'ADMIN' as any }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      usersService.createInvitation(adminCtx, { email: 'a@abc.in', role: 'SUPER_ADMIN' as any }),
    ).rejects.toThrow(BadRequestException);

    // Duplicate global email blocked
    await expect(
      usersService.createInvitation(adminCtx, { email: 'mustakmohammad396@gmail.com', role: 'AGENT' }),
    ).rejects.toThrow(ConflictException);

    // Valid AGENT invite
    const createdInvite = await usersService.createInvitation(adminCtx, {
      email: '  New.Agent@Abc.In ',
      name: 'New Agent',
      role: 'AGENT',
    });
    expect(createdInvite.email).toBe('new.agent@abc.in');
    expect(createdInvite.role).toBe('AGENT');
    expect(createdInvite.emailDeliverySent).toBe(true);

    // Tenant isolation on list & revoke
    expect(await usersService.listInvitations(otherAdminCtx)).toHaveLength(0);
    await expect(usersService.revokeInvitation(createdInvite.id, otherAdminCtx)).rejects.toThrow(
      'Invitation not found in current tenant',
    );

    const inviteToken = decodeURIComponent(
      mockResendAdapter.send.mock.calls[0][0].text.match(/#token=([^\s]+)/)![1],
    );

    // Concurrent acceptance: exactly one succeeds and creates verified AGENT bound to tenant_abc
    const [res1, res2] = await Promise.allSettled([
      authService.acceptInvitation({
        token: inviteToken,
        name: 'Accepted Agent',
        password: 'AgentPassword@2026',
      }),
      authService.acceptInvitation({
        token: inviteToken,
        name: 'Race Agent',
        password: 'RacePassword@2026',
      }),
    ]);

    expect([res1.status, res2.status].sort()).toEqual(['fulfilled', 'rejected']);
    const invitedUser = users.find((u) => u.email === 'new.agent@abc.in');
    expect(invitedUser.tenantId).toBe('tenant_abc');
    expect(invitedUser.role).toBe('AGENT');
    expect(invitedUser.isActive).toBe(true);
    expect(invitedUser.emailVerifiedAt).toBeInstanceOf(Date);

    // Revoked invite rejected
    const secondInvite = await usersService.createInvitation(adminCtx, {
      email: 'revoked.mgr@abc.in',
      role: 'MANAGER',
    });
    const secondToken = decodeURIComponent(
      mockResendAdapter.send.mock.calls[1][0].text.match(/#token=([^\s]+)/)![1],
    );
    await usersService.revokeInvitation(secondInvite.id, adminCtx);
    await expect(
      authService.acceptInvitation({
        token: secondToken,
        name: 'Revoked User',
        password: 'ManagerPassword@2026',
      }),
    ).rejects.toThrow('Invalid, expired, or revoked workspace invitation');

    // 5b. Concurrent CAS race: acceptInvitation wins vs revokeInvitation -> exact winner/loser, accurate conflict error & audit logs
    const thirdInvite = await usersService.createInvitation(adminCtx, {
      email: 'race.cas@abc.in',
      role: 'AGENT',
    });
    const thirdToken = decodeURIComponent(
      mockResendAdapter.send.mock.calls[2][0].text.match(/#token=([^\s]+)/)![1],
    );
    const auditBeforeRace = auditLogs.length;

    const [raceAccept, raceRevoke] = await Promise.allSettled([
      authService.acceptInvitation({
        token: thirdToken,
        name: 'Accepted First',
        password: 'RaceCasPassword@2026',
      }),
      usersService.revokeInvitation(thirdInvite.id, adminCtx),
    ]);

    // Exactly one succeeds and one rejects accurately
    expect([raceAccept.status, raceRevoke.status].sort()).toEqual(['fulfilled', 'rejected']);
    const storedThird = invitations.find((i) => i.id === thirdInvite.id);
    const postRaceAudits = auditLogs.slice(auditBeforeRace).map((a) => a.action);
    if (raceAccept.status === 'fulfilled') {
      expect((raceRevoke as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);
      expect(storedThird.acceptedAt).toBeInstanceOf(Date);
      expect(storedThird.revokedAt).toBeNull();
      expect(postRaceAudits).toContain('user.invitation_accepted');
      expect(postRaceAudits).not.toContain('user.invitation_revoked');
    } else {
      expect(storedThird.acceptedAt).toBeNull();
      expect(storedThird.revokedAt).toBeInstanceOf(Date);
      expect(postRaceAudits).toContain('user.invitation_revoked');
      expect(postRaceAudits).not.toContain('user.invitation_accepted');
    }

    // Explicit acceptance-then-revocation order always rejects with ConflictException and never reports REVOKED
    const fourthInvite = await usersService.createInvitation(adminCtx, {
      email: 'accepted.then.revoke@abc.in',
      role: 'MANAGER',
    });
    const fourthToken = decodeURIComponent(
      mockResendAdapter.send.mock.calls[3][0].text.match(/#token=([^\s]+)/)![1],
    );
    await authService.acceptInvitation({
      token: fourthToken,
      name: 'Manager Accepted',
      password: 'ManagerAccepted@2026',
    });
    await expect(usersService.revokeInvitation(fourthInvite.id, adminCtx)).rejects.toThrow(
      ConflictException,
    );
    expect(invitations.find((i) => i.id === fourthInvite.id).revokedAt).toBeNull();
  });

  it('5b. translates acceptInvitation email P2002 collision to ConflictException (409) without hiding unrelated database errors', async () => {
    const adminCtx = { userId: 'user_abc_admin', tenantId: 'tenant_abc', role: 'ADMIN' as const };
    const issueTokenFor = async (email: string) => {
      const beforeCount = mockResendAdapter.send.mock.calls.length;
      await usersService.createInvitation(adminCtx, { email, name: 'Race Invitee', role: 'AGENT' });
      return decodeURIComponent(
        mockResendAdapter.send.mock.calls[beforeCount][0].text.match(/#token=([^\s]+)/)![1],
      );
    };

    const tok1 = await issueTokenFor('race.p2002.email@abc.in');
    mockPrisma.user.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint failed on the fields: (`lower(btrim(email))`)'), {
        code: 'P2002',
        meta: { modelName: 'User', target: ['lower(btrim(email))'] },
      }),
    );
    await expect(
      authService.acceptInvitation({
        token: tok1,
        name: 'Race Invitee',
        password: 'ValidPassword@2026',
      }),
    ).rejects.toThrow(ConflictException);

    // Unrelated P2002 (e.g. id primary key), P2003, and generic DB errors are NOT masked as 409 Conflict
    const tok2 = await issueTokenFor('race.p2002.id@abc.in');
    mockPrisma.user.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint failed on id'), {
        code: 'P2002',
        meta: { target: ['id'] },
      }),
    );
    await expect(
      authService.acceptInvitation({
        token: tok2,
        name: 'Race Invitee',
        password: 'ValidPassword@2026',
      }),
    ).rejects.toThrow(/Unique constraint failed on id/);

    const tok3 = await issueTokenFor('race.p2003@abc.in');
    mockPrisma.user.create.mockRejectedValueOnce(
      Object.assign(new Error('Foreign key violation on TenantId'), { code: 'P2003' }),
    );
    await expect(
      authService.acceptInvitation({
        token: tok3,
        name: 'Race Invitee',
        password: 'ValidPassword@2026',
      }),
    ).rejects.toThrow(/Foreign key violation/);

    const tok4 = await issueTokenFor('race.conn@abc.in');
    mockPrisma.user.create.mockRejectedValueOnce(new Error('Database connection lost'));
    await expect(
      authService.acceptInvitation({
        token: tok4,
        name: 'Race Invitee',
        password: 'ValidPassword@2026',
      }),
    ).rejects.toThrow('Database connection lost');
  });

  it('6. delivers auth emails via real ResendEmailAdapter (mocked fetch) with EMAIL_DELIVERY_ENABLED=false and handles suppression/provider failures honestly', async () => {
    process.env.NODE_ENV = 'production';
    process.env.EMAIL_DELIVERY_ENABLED = 'false';

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 're_auth_live_1' }),
    });
    globalThis.fetch = fetchMock as any;

    const realAdapter = new ResendEmailAdapter();
    const realAuthEmail = new AuthEmailService(mockConfig, realAdapter);
    const realAuthService = new AuthService(mockPrisma, mockJwt, mockConfig, undefined, realAuthEmail);

    await realAuthService.register({
      companyName: 'RealAdapter Co',
      name: 'Founder',
      email: 'founder@realadapter.in',
      password: 'RealAdapter@2026',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sentPayload = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(sentPayload.text).toContain('https://app.mycashflo.com/verify-email#token=');

    // Unrelated outbound email remains blocked when EMAIL_DELIVERY_ENABLED=false
    const reminderAttempt = await realAdapter.send({
      to: 'customer@example.com',
      subject: 'Reminder',
      text: 'Pay invoice',
    });
    expect(reminderAttempt.status).toBe('FAILED');
    expect(reminderAttempt.isSimulated).toBe(true);

    // Suppression and provider error never falsely report sent=true
    envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'false';
    const suppressed = await realAuthEmail.sendVerificationEmail({
      to: 'a@b.com',
      companyName: 'Co',
      verificationToken: 'tok',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: 'abcd1234',
    });
    expect(suppressed.sent).toBe(false);
    expect(suppressed.simulated).toBe(true);

    envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'true';
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ message: 'Domain not verified' }),
    }) as any;
    const failed = await realAuthEmail.sendVerificationEmail({
      to: 'a@b.com',
      companyName: 'Co',
      verificationToken: 'tok',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: 'abcd1234',
    });
    expect(failed.sent).toBe(false);
    expect(failed.simulated).toBe(false);
    expect(failed.reason).toContain('Domain not verified');
  });

  describe('7. HTTP Validation, Role/TenantId Injection Defense & Rate Limiting', () => {
    let app: INestApplication;

    beforeEach(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [AuthController, UsersController],
        providers: [
          { provide: AuthService, useValue: authService },
          { provide: UsersService, useValue: usersService },
          { provide: APP_GUARD, useClass: RateLimitGuard },
        ],
      })
        .overrideGuard(JwtAuthGuard)
        .useValue({
          canActivate: (ctx: any) => {
            const req = ctx.switchToHttp().getRequest();
            req.user = { userId: 'user_abc_admin', tenantId: 'tenant_abc', role: 'ADMIN' };
            return true;
          },
        })
        .overrideGuard(RolesGuard)
        .useValue({
          canActivate: () => true,
        })
        .compile();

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
      if (app) await app.close();
    });

    it('rejects role and tenantId injection on /api/auth/register and /api/auth/accept-invitation and ADMIN role on /api/users/invitations', async () => {
      await request(app.getHttpServer())
        .post('/api/auth/register')
        .set('x-forwarded-for', '198.51.100.1')
        .send({
          companyName: 'Evil Corp',
          name: 'Evil',
          email: 'evil@corp.in',
          password: 'StrongPassword@2026',
          role: 'SUPER_ADMIN',
        })
        .expect(400);

      await request(app.getHttpServer())
        .post('/api/auth/register')
        .set('x-forwarded-for', '198.51.100.2')
        .send({
          companyName: 'Evil Corp',
          name: 'Evil',
          email: 'evil@corp.in',
          password: 'StrongPassword@2026',
          tenantId: 'tenant_abc',
        })
        .expect(400);

      await request(app.getHttpServer())
        .post('/api/auth/accept-invitation')
        .set('x-forwarded-for', '198.51.100.3')
        .send({
          token: 'some-token',
          name: 'Invite Hijack',
          password: 'StrongPassword@2026',
          role: 'ADMIN',
        })
        .expect(400);

      await request(app.getHttpServer())
        .post('/api/users/invitations')
        .set('x-forwarded-for', '198.51.100.4')
        .send({
          email: 'bad@corp.in',
          role: 'ADMIN',
        })
        .expect(400);
    });

    it('enforces rate limits on register (10/min) and resend-verification (10/min)', async () => {
      for (let i = 0; i < 10; i++) {
        await request(app.getHttpServer())
          .post('/api/auth/register')
          .set('x-forwarded-for', '198.51.100.10')
          .send({
            companyName: 'Rate Corp',
            name: 'Rate User',
            email: 'mustakmohammad396@gmail.com',
            password: 'StrongPassword@2026',
          })
          .expect(201);
      }
      await request(app.getHttpServer())
        .post('/api/auth/register')
        .set('x-forwarded-for', '198.51.100.10')
        .send({
          companyName: 'Rate Corp',
          name: 'Rate User',
          email: 'mustakmohammad396@gmail.com',
          password: 'StrongPassword@2026',
        })
        .expect(429);

      for (let i = 0; i < 10; i++) {
        await request(app.getHttpServer())
          .post('/api/auth/resend-verification')
          .set('x-forwarded-for', '198.51.100.11')
          .send({ email: 'unknown@corp.in' })
          .expect(200);
      }
      await request(app.getHttpServer())
        .post('/api/auth/resend-verification')
        .set('x-forwarded-for', '198.51.100.11')
        .send({ email: 'unknown@corp.in' })
        .expect(429);
    }, 15000);

    it('enforces real RolesGuard 403 Forbidden for non-ADMIN on /api/users/invitations HTTP routes', async () => {
      const guardedModule = await Test.createTestingModule({
        controllers: [UsersController],
        providers: [
          { provide: UsersService, useValue: usersService },
        ],
      })
        .overrideGuard(JwtAuthGuard)
        .useValue({
          canActivate: (ctx: any) => {
            const req = ctx.switchToHttp().getRequest();
            req.user = { userId: 'agent_1', tenantId: 'tenant_abc', role: 'AGENT' };
            return true;
          },
        })
        .compile();

      const guardedApp = guardedModule.createNestApplication();
      guardedApp.setGlobalPrefix('api');
      await guardedApp.init();

      await request(guardedApp.getHttpServer()).get('/api/users/invitations').expect(403);
      await request(guardedApp.getHttpServer())
        .post('/api/users/invitations')
        .send({ email: 'x@abc.in', role: 'AGENT' })
        .expect(403);
      await request(guardedApp.getHttpServer()).delete('/api/users/invitations/inv_1').expect(403);

      await guardedApp.close();
    });

    it('removes POST /api/users direct creation endpoint even for authenticated ADMINs', async () => {
      await request(app.getHttpServer())
        .post('/api/users')
        .send({
          email: 'bypass@abc.in',
          name: 'Bypass User',
          role: 'AGENT',
          password: 'StrongPassword@2026',
        })
        .expect(404);
    });

    it('enforces rate limits on verify-email (20/min) and accept-invitation (20/min)', async () => {
      for (let i = 0; i < 20; i++) {
        await request(app.getHttpServer())
          .post('/api/auth/verify-email')
          .set('x-forwarded-for', '198.51.100.12')
          .send({ token: 'invalid-token' })
          .expect(400);
      }
      await request(app.getHttpServer())
        .post('/api/auth/verify-email')
        .set('x-forwarded-for', '198.51.100.12')
        .send({ token: 'invalid-token' })
        .expect(429);

      for (let i = 0; i < 20; i++) {
        await request(app.getHttpServer())
          .post('/api/auth/accept-invitation')
          .set('x-forwarded-for', '198.51.100.13')
          .send({
            token: 'invalid-token',
            name: 'Valid Name',
            password: 'StrongPassword@2026',
          })
          .expect(400);
      }
      await request(app.getHttpServer())
        .post('/api/auth/accept-invitation')
        .set('x-forwarded-for', '198.51.100.13')
        .send({
          token: 'invalid-token',
          name: 'Valid Name',
          password: 'StrongPassword@2026',
        })
        .expect(429);
    }, 25000);

    it('rejects query-string ?/api/health rate-limit bypass on /api/auth/register and returns 409 on accept-invitation P2002 email collision over HTTP', async () => {
      for (let i = 0; i < 10; i++) {
        await request(app.getHttpServer())
          .post('/api/auth/register?/api/health')
          .send({
            companyName: 'Bypass Test Co',
            name: 'Tester',
            email: 'mustakmohammad396@gmail.com',
            password: 'StrongPassword@2026',
          })
          .expect(201);
      }
      await request(app.getHttpServer())
        .post('/api/auth/register?/api/health')
        .send({
          companyName: 'Bypass Test Co',
          name: 'Tester',
          email: 'mustakmohammad396@gmail.com',
          password: 'StrongPassword@2026',
        })
        .expect(429);

      const adminCtx = { userId: 'user_abc_admin', tenantId: 'tenant_abc', role: 'ADMIN' as const };
      const callIdx = mockResendAdapter.send.mock.calls.length;
      await usersService.createInvitation(adminCtx, {
        email: 'http.p2002@abc.in',
        name: 'HTTP Race',
        role: 'AGENT',
      });
      const httpTok = decodeURIComponent(
        mockResendAdapter.send.mock.calls[callIdx][0].text.match(/#token=([^\s]+)/)![1],
      );
      mockPrisma.user.create.mockRejectedValueOnce(
        Object.assign(new Error('Unique constraint failed on User_email_normalized_unique_idx'), {
          code: 'P2002',
          meta: { target: ['User_email_normalized_unique_idx'] },
        }),
      );
      await request(app.getHttpServer())
        .post('/api/auth/accept-invitation')
        .send({
          token: httpTok,
          name: 'HTTP Race',
          password: 'StrongPassword@2026',
        })
        .expect(409);
    }, 15000);
  });

  it('8. decouples AUTH_EMAIL_DELIVERY_ENABLED from PASSWORD_RESET_EMAIL_ENABLED and recovers pending accounts when re-enabled', async () => {
    const loggerWarnSpy = vi.spyOn(Logger.prototype, 'warn');

    // Signup disabled even while PASSWORD_RESET_EMAIL_ENABLED=true -> pending account created, zero verification email sent
    envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'false';
    envValues.PASSWORD_RESET_EMAIL_ENABLED = 'true';

    const regRes = await authService.register({
      companyName: 'Deferred Email Co',
      name: 'Deferred Owner',
      email: 'deferred@email.in',
      password: 'DeferredPass@2026',
    });
    expect(regRes.success).toBe(true);
    expect(mockResendAdapter.send).not.toHaveBeenCalled();
    expect(loggerWarnSpy).toHaveBeenCalled();

    const pendingUser = users.find((u) => u.email === 'deferred@email.in');
    expect(pendingUser).toBeDefined();
    expect(pendingUser.isActive).toBe(false);
    expect(pendingUser.emailVerifiedAt).toBeNull();
    await expect(
      authService.login({ email: 'deferred@email.in', password: 'DeferredPass@2026' }),
    ).rejects.toThrow('Email verification required before signing in');

    // Verification email provider failure during resend leaves account inactive
    verificationTokens.forEach((t) => {
      t.createdAt = new Date(Date.now() - 61_000);
    });
    envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'true';
    mockResendAdapter.send.mockResolvedValueOnce({
      messageId: 'msg_fail_verify_1',
      provider: 'RESEND',
      status: 'FAILED',
      outcomeClass: 'PROVIDER_REJECTED',
      isSimulated: false,
      error: 'Resend rejected sender',
    });

    await authService.resendVerification({ email: 'deferred@email.in' });
    expect(mockResendAdapter.send).toHaveBeenCalledTimes(1);
    expect(pendingUser.isActive).toBe(false);
    expect(pendingUser.emailVerifiedAt).toBeNull();

    // Resend once cooldown elapses with healthy delivery sends verification link and activates account when verified
    verificationTokens.forEach((t) => {
      t.createdAt = new Date(Date.now() - 61_000);
    });
    mockResendAdapter.send.mockResolvedValueOnce({
      messageId: 're_recover_ok_1',
      provider: 'RESEND',
      status: 'SENT',
      outcomeClass: 'SENT',
      isSimulated: false,
    });

    await authService.resendVerification({ email: 'deferred@email.in' });
    expect(mockResendAdapter.send).toHaveBeenCalledTimes(2);
    const recoveredToken = decodeURIComponent(
      mockResendAdapter.send.mock.calls[1][0].text.match(/#token=([^\s]+)/)![1],
    );
    await authService.verifyEmail({ token: recoveredToken });
    expect(pendingUser.isActive).toBe(true);
    expect(pendingUser.emailVerifiedAt).toBeInstanceOf(Date);
  });

  it('9. keeps newly registered account inactive on register() provider failure when AUTH_EMAIL_DELIVERY_ENABLED=true and recovers via resendVerification', async () => {
    const loggerWarnSpy = vi.spyOn(Logger.prototype, 'warn');
    const loggerErrSpy = vi.spyOn(Logger.prototype, 'error');
    envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'true';

    mockResendAdapter.send.mockResolvedValueOnce({
      messageId: 'msg_reg_fail_1',
      provider: 'RESEND',
      status: 'FAILED',
      outcomeClass: 'PROVIDER_REJECTED',
      isSimulated: false,
      error: 'Resend API rejected registration verification email',
    });

    const regRes = await authService.register({
      companyName: 'Reg Failure Co',
      name: 'Reg Failure Owner',
      email: 'reg.fail@co.in',
      password: 'RegFailurePass@2026',
    });
    expect(regRes).toEqual({
      success: true,
      message:
        'If your registration can be completed, a verification link has been sent to your work email address.',
    });
    expect(mockResendAdapter.send).toHaveBeenCalledTimes(1);
    expect(loggerErrSpy).toHaveBeenCalled();
    expect(loggerWarnSpy).toHaveBeenCalled();

    const failedUser = users.find((u) => u.email === 'reg.fail@co.in');
    expect(failedUser).toBeDefined();
    expect(failedUser.isActive).toBe(false);
    expect(failedUser.emailVerifiedAt).toBeNull();

    // Pending user recovers via resendVerification once cooldown elapses
    verificationTokens
      .filter((t) => t.userId === failedUser.id)
      .forEach((t) => {
        t.createdAt = new Date(Date.now() - 61_000);
      });
    mockResendAdapter.send.mockResolvedValueOnce({
      messageId: 're_reg_recover_ok_1',
      provider: 'RESEND',
      status: 'SENT',
      outcomeClass: 'SENT',
      isSimulated: false,
    });

    await authService.resendVerification({ email: 'reg.fail@co.in' });
    expect(mockResendAdapter.send).toHaveBeenCalledTimes(2);
    const verifyTok = decodeURIComponent(
      mockResendAdapter.send.mock.calls[1][0].text.match(/#token=([^\s]+)/)![1],
    );
    await authService.verifyEmail({ token: verifyTok });
    expect(failedUser.isActive).toBe(true);
    expect(failedUser.emailVerifiedAt).toBeInstanceOf(Date);
  });
});
