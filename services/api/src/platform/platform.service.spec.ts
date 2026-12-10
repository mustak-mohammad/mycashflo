import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../auth/auth.service.js';
import { JwtStrategy } from '../auth/jwt.strategy.js';
import { PlatformService } from './platform.service.js';

interface UserRow {
  id: string;
  tenantId: string;
  email: string;
  name: string;
  passwordHash: string;
  role: UserRole;
  isActive: boolean;
  emailVerifiedAt: Date | null;
  tokensValidAfter: Date | null;
  updatedAt: Date;
}

interface RefreshTokenRow {
  id: string;
  userId: string;
  token: string;
  revoked: boolean;
  expiresAt: Date;
  createdAt: Date;
}

function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function createPlatformHarness() {
  const tenants = new Map<string, { id: string; name: string; slug: string; isActive: boolean }>();
  const users = new Map<string, UserRow>();
  const refreshTokens = new Map<string, RefreshTokenRow>();

  const seedTenant = (id: string, name: string, slug: string) => {
    tenants.set(id, { id, name, slug, isActive: true });
  };

  const seedUser = (overrides: Partial<UserRow> & { id: string; tenantId: string; email: string }): UserRow => {
    const rec: UserRow = {
      name: 'Platform User',
      passwordHash: bcrypt.hashSync('StrongPass!2026', 4),
      role: UserRole.ADMIN,
      isActive: true,
      emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
      tokensValidAfter: null,
      updatedAt: new Date(),
      ...overrides,
    };
    users.set(rec.id, rec);
    return rec;
  };

  const prisma: any = {
    tenant: {
      findUnique: vi.fn(async ({ where, include }: any) => {
        const t = tenants.get(where.id);
        if (!t) return null;
        if (!include?.users) return { ...t };
        return {
          ...t,
          users: Array.from(users.values())
            .filter((u) => u.tenantId === t.id)
            .map((u) => ({ ...u })),
        };
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const t = tenants.get(where.id);
        if (!t) throw new Error('Tenant not found');
        const next = { ...t, ...data };
        tenants.set(where.id, next);
        return { ...next };
      }),
    },
    user: {
      findUnique: vi.fn(async ({ where, select }: any) => {
        const u = where.id ? users.get(where.id) : undefined;
        if (!u) return null;
        if (select?.tenant) {
          return { ...u, tenant: tenants.get(u.tenantId) };
        }
        return { ...u };
      }),
      findFirst: vi.fn(async ({ where, include }: any) => {
        for (const u of users.values()) {
          if (where.id && u.id !== where.id) continue;
          if (where.tenantId && u.tenantId !== where.tenantId) continue;
          if (where.isActive !== undefined && u.isActive !== where.isActive) continue;
          return {
            ...u,
            ...(include?.tenant ? { tenant: tenants.get(u.tenantId) } : {}),
          };
        }
        return null;
      }),
      findMany: vi.fn(async ({ where }: any) => {
        const needle = where?.email?.equals?.toLowerCase?.();
        return Array.from(users.values())
          .filter((u) => {
            if (where?.tenantId && u.tenantId !== where.tenantId) return false;
            if (needle && u.email.toLowerCase() !== needle) return false;
            return true;
          })
          .map((u) => ({ ...u, tenant: tenants.get(u.tenantId), emailVerificationTokens: [] }));
      }),
      count: vi.fn(async ({ where }: any) => {
        let count = 0;
        for (const u of users.values()) {
          if (where.tenantId && u.tenantId !== where.tenantId) continue;
          if (where.role && u.role !== where.role) continue;
          if (where.isActive !== undefined && u.isActive !== where.isActive) continue;
          count++;
        }
        return count;
      }),
      update: vi.fn(async ({ where, data, select }: any) => {
        const existing = users.get(where.id);
        if (!existing) throw new Error('User not found');
        const next: UserRow = { ...existing, ...data, updatedAt: new Date() };
        users.set(where.id, next);
        if (!select) return { ...next };
        const picked: Record<string, any> = {};
        for (const k of Object.keys(select)) {
          if (select[k]) picked[k] = (next as any)[k];
        }
        return picked;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [uid, u] of users.entries()) {
          if (where.tenantId && u.tenantId !== where.tenantId) continue;
          users.set(uid, { ...u, ...data, updatedAt: new Date() });
          count++;
        }
        return { count };
      }),
    },
    refreshToken: {
      create: vi.fn(async ({ data }: any) => {
        const rec: RefreshTokenRow = {
          id: `rt_${refreshTokens.size + 1}`,
          userId: data.userId,
          token: data.token,
          revoked: Boolean(data.revoked ?? false),
          expiresAt: data.expiresAt,
          createdAt: new Date(),
        };
        refreshTokens.set(rec.token, rec);
        return { ...rec };
      }),
      findUnique: vi.fn(async ({ where }: any) => {
        const rec = refreshTokens.get(where.token);
        return rec ? { ...rec } : null;
      }),
      findMany: vi.fn(async ({ where }: any) => {
        return Array.from(refreshTokens.values())
          .filter((r) => !where?.userId || r.userId === where.userId)
          .map((r) => ({ ...r }));
      }),
      update: vi.fn(async ({ where, data }: any) => {
        for (const [k, rec] of refreshTokens.entries()) {
          if (rec.id === where.id) {
            const next = { ...rec, ...data };
            refreshTokens.set(k, next);
            return { ...next };
          }
        }
        throw new Error('RefreshToken not found');
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [k, rec] of refreshTokens.entries()) {
          if (where.userId && typeof where.userId === 'string' && rec.userId !== where.userId) continue;
          if (where.userId?.in && !where.userId.in.includes(rec.userId)) continue;
          if (where.revoked !== undefined && rec.revoked !== where.revoked) continue;
          refreshTokens.set(k, { ...rec, ...data });
          count++;
        }
        return { count };
      }),
    },
    $transaction: vi.fn(async (fn: (tx: any) => Promise<any>) => fn(prisma)),
  };

  const config = new ConfigService({
    NODE_ENV: 'test',
    JWT_ACCESS_SECRET: 'platform-test-access-secret-123456',
    JWT_REFRESH_SECRET: 'platform-test-refresh-secret-123456',
    REFRESH_TOKEN_GRACE_MS: 30_000,
  });

  const jwtService = new JwtService({});
  const authService = new AuthService(prisma, jwtService, config);
  const jwtStrategy = new JwtStrategy(config, prisma);
  const auditLogs = { log: vi.fn().mockResolvedValue(undefined) } as any;
  const platformService = new PlatformService(prisma, auditLogs, authService);

  return {
    tenants,
    users,
    refreshTokens,
    seedTenant,
    seedUser,
    prisma,
    config,
    jwtService,
    authService,
    jwtStrategy,
    auditLogs,
    platformService,
  };
}

describe('PlatformService User & Tenant Suspension Session Revocation (M-1)', () => {
  let harness: ReturnType<typeof createPlatformHarness>;
  const superAdminActor = { userId: 'sa_1', tenantId: 'platform_t', role: UserRole.SUPER_ADMIN };

  beforeEach(() => {
    harness = createPlatformHarness();
    harness.seedTenant('platform_t', 'Platform', 'platform');
    harness.seedTenant('tenant_a', 'Acme Corp', 'acme');
    harness.seedTenant('tenant_b', 'Beta Corp', 'beta');
    harness.seedUser({
      id: 'sa_1',
      tenantId: 'platform_t',
      email: 'sa@platform.test',
      role: UserRole.SUPER_ADMIN,
    });
  });

  async function issueSession(user: UserRow) {
    const iatMs = Date.now();
    const accessToken = harness.jwtService.sign(
      { sub: user.id, tenantId: user.tenantId, role: user.role, type: 'ACCESS', iatMs },
      { secret: harness.config.get<string>('JWT_ACCESS_SECRET'), expiresIn: '1h' },
    );
    const refreshToken = harness.jwtService.sign(
      { sub: user.id, type: 'REFRESH', jti: crypto.randomUUID() },
      { secret: harness.config.get<string>('JWT_REFRESH_SECRET'), expiresIn: '7d' },
    );
    await harness.prisma.refreshToken.create({
      data: {
        userId: user.id,
        token: hashToken(refreshToken),
        revoked: false,
        expiresAt: new Date(Date.now() + 7 * 86_400_000),
      },
    });
    return { accessToken, refreshToken };
  }

  it('suspending a single user atomically revokes refresh tokens, advances tokensValidAfter, clears cache, and blocks replay even after reactivation', async () => {
    const target = harness.seedUser({ id: 'u_a1', tenantId: 'tenant_a', email: 'u1@acme.test' });
    const other = harness.seedUser({ id: 'u_b1', tenantId: 'tenant_b', email: 'u1@beta.test' });

    const s1 = await issueSession(target);
    const sOther = await issueSession(other);

    // Populate recentlyRotatedTokens grace cache for both users
    const rotated = await harness.authService.refresh(s1.refreshToken);
    await harness.authService.refresh(sOther.refreshToken);

    const oldAccessPayload = harness.jwtService.verify(rotated.tokens.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });

    await harness.platformService.updateUserStatus('u_a1', superAdminActor, { isActive: false });

    const updatedUser = harness.users.get('u_a1')!;
    expect(updatedUser.isActive).toBe(false);
    expect(updatedUser.tokensValidAfter).toBeInstanceOf(Date);

    // All DB refresh tokens for u_a1 revoked; u_b1 untouched
    const targetTokens = Array.from(harness.refreshTokens.values()).filter((r) => r.userId === 'u_a1');
    expect(targetTokens.length).toBeGreaterThanOrEqual(2);
    expect(targetTokens.every((r) => r.revoked)).toBe(true);
    expect(
      Array.from(harness.refreshTokens.values()).some((r) => r.userId === 'u_b1' && r.revoked),
    ).toBe(true); // original rotated row revoked, new rotated row still active below

    // Old access, current refresh, and grace-cached refresh fail
    await expect(harness.jwtStrategy.validate(oldAccessPayload)).rejects.toThrow(UnauthorizedException);
    await expect(harness.authService.refresh(rotated.tokens.refreshToken)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(harness.authService.refresh(s1.refreshToken)).rejects.toThrow(UnauthorizedException);

    // Unrelated tenant user's grace-cached token still resolves cleanly
    await expect(harness.authService.refresh(sOther.refreshToken)).resolves.toHaveProperty(
      'tokens.accessToken',
    );

    // Reactivating the user MUST NOT re-enable old access or previously revoked refresh tokens
    await harness.platformService.updateUserStatus('u_a1', superAdminActor, { isActive: true });
    expect(harness.users.get('u_a1')!.isActive).toBe(true);
    expect(
      Array.from(harness.refreshTokens.values())
        .filter((r) => r.userId === 'u_a1')
        .every((r) => r.revoked),
    ).toBe(true);
    await expect(harness.jwtStrategy.validate(oldAccessPayload)).rejects.toThrow(UnauthorizedException);
    await expect(harness.authService.refresh(rotated.tokens.refreshToken)).rejects.toThrow(
      UnauthorizedException,
    );

    // Fresh login after reactivation issues working tokens
    const login = await harness.authService.login({ email: target.email, password: 'StrongPass!2026' });
    const freshPayload = harness.jwtService.verify(login.tokens.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });
    await expect(harness.jwtStrategy.validate(freshPayload)).resolves.toMatchObject({ userId: 'u_a1' });
  });

  it('suspending a tenant atomically invalidates all tenant user sessions, preserves unrelated tenants, and keeps old tokens revoked on reactivation', async () => {
    const a1 = harness.seedUser({ id: 'a1', tenantId: 'tenant_a', email: 'a1@acme.test', role: UserRole.ADMIN });
    const a2 = harness.seedUser({ id: 'a2', tenantId: 'tenant_a', email: 'a2@acme.test', role: UserRole.AGENT });
    const b1 = harness.seedUser({ id: 'b1', tenantId: 'tenant_b', email: 'b1@beta.test', role: UserRole.ADMIN });

    const sa1 = await issueSession(a1);
    const sa2 = await issueSession(a2);
    const sb1 = await issueSession(b1);

    const rotA1 = await harness.authService.refresh(sa1.refreshToken);
    await harness.authService.refresh(sb1.refreshToken);

    const payloadA1 = harness.jwtService.verify(rotA1.tokens.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });
    const payloadA2 = harness.jwtService.verify(sa2.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });
    const payloadB1 = harness.jwtService.verify(sb1.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });

    const suspendRes = await harness.platformService.updateTenantStatus('tenant_a', superAdminActor, {
      isActive: false,
    });
    expect(suspendRes.affectedUsers).toBe(2);

    expect(harness.users.get('a1')!.isActive).toBe(false);
    expect(harness.users.get('a2')!.isActive).toBe(false);
    expect(harness.users.get('a1')!.tokensValidAfter).toBeInstanceOf(Date);
    expect(harness.users.get('a2')!.tokensValidAfter).toBeInstanceOf(Date);
    expect(harness.users.get('b1')!.isActive).toBe(true);

    await expect(harness.jwtStrategy.validate(payloadA1)).rejects.toThrow(UnauthorizedException);
    await expect(harness.jwtStrategy.validate(payloadA2)).rejects.toThrow(UnauthorizedException);
    await expect(harness.authService.refresh(rotA1.tokens.refreshToken)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(harness.authService.refresh(sa1.refreshToken)).rejects.toThrow(UnauthorizedException);
    await expect(harness.authService.refresh(sa2.refreshToken)).rejects.toThrow(UnauthorizedException);

    // Tenant B remains unaffected
    await expect(harness.jwtStrategy.validate(payloadB1)).resolves.toMatchObject({ userId: 'b1' });
    await expect(harness.authService.refresh(sb1.refreshToken)).resolves.toHaveProperty(
      'tokens.accessToken',
    );

    // Reactivate tenant A: old pre-suspension access & refresh tokens remain invalid
    await harness.platformService.updateTenantStatus('tenant_a', superAdminActor, { isActive: true });
    expect(harness.users.get('a1')!.isActive).toBe(true);
    await expect(harness.jwtStrategy.validate(payloadA1)).rejects.toThrow(UnauthorizedException);
    await expect(harness.jwtStrategy.validate(payloadA2)).rejects.toThrow(UnauthorizedException);
    await expect(harness.authService.refresh(rotA1.tokens.refreshToken)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(harness.authService.refresh(sa2.refreshToken)).rejects.toThrow(UnauthorizedException);
  });

  it('does not invalidate in-memory caches if user or tenant suspension transaction rolls back, and keeps last SUPER_ADMIN guard', async () => {
    const a1 = harness.seedUser({ id: 'a1', tenantId: 'tenant_a', email: 'a1@acme.test', role: UserRole.ADMIN });
    const session = await issueSession(a1);
    const payload = harness.jwtService.verify(session.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });

    const memSpy = vi.spyOn(harness.authService, 'revokeUserSessionsInMemory');

    harness.prisma.$transaction.mockRejectedValueOnce(new Error('Tx rollback user'));
    await expect(
      harness.platformService.updateUserStatus('a1', superAdminActor, { isActive: false }),
    ).rejects.toThrow('Tx rollback user');
    expect(memSpy).not.toHaveBeenCalled();

    harness.prisma.$transaction.mockRejectedValueOnce(new Error('Tx rollback tenant'));
    await expect(
      harness.platformService.updateTenantStatus('tenant_a', superAdminActor, { isActive: false }),
    ).rejects.toThrow('Tx rollback tenant');
    expect(memSpy).not.toHaveBeenCalled();

    await expect(harness.jwtStrategy.validate(payload)).resolves.toMatchObject({ userId: 'a1' });

    // Last active SUPER_ADMIN cannot be suspended
    await expect(
      harness.platformService.updateUserStatus('sa_1', superAdminActor, { isActive: false }),
    ).rejects.toThrow(BadRequestException);
  });

  it('suspends a tenant with zero users cleanly without errors or spurious revocations', async () => {
    harness.seedTenant('tenant_empty', 'Empty Corp', 'empty');
    const memSpy = vi.spyOn(harness.authService, 'revokeUserSessionsInMemory');

    const res = await harness.platformService.updateTenantStatus('tenant_empty', superAdminActor, {
      isActive: false,
    });

    expect(res.success).toBe(true);
    expect(res.isActive).toBe(false);
    expect(res.affectedUsers).toBe(0);
    expect(memSpy).not.toHaveBeenCalled();
    expect(harness.prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('captures a user joining between initial tenant read and transaction commit, revoking their DB tokens and in-memory grace cache', async () => {
    const a1 = harness.seedUser({ id: 'a1', tenantId: 'tenant_a', email: 'a1@acme.test', role: UserRole.ADMIN });
    const b1 = harness.seedUser({ id: 'b1', tenantId: 'tenant_b', email: 'b1@beta.test', role: UserRole.ADMIN });
    await issueSession(a1);
    const sb1 = await issueSession(b1);
    await harness.authService.refresh(sb1.refreshToken);

    let lateUserSession!: { accessToken: string; refreshToken: string };
    let lateUserRotated!: { tokens: { accessToken: string; refreshToken: string } };
    let lateUserPayload: any;
    let simulatedRace = false;

    const origTenantUpdate = harness.prisma.tenant.update;
    harness.prisma.tenant.update.mockImplementationOnce(async (args: any) => {
      if (!simulatedRace) {
        simulatedRace = true;
        // Simulate a user completing signup/joining inside tenant_a after initial tenant.findUnique snapshot
        const lateUser = harness.seedUser({
          id: 'a_late',
          tenantId: 'tenant_a',
          email: 'late@acme.test',
          role: UserRole.AGENT,
        });
        lateUserSession = await issueSession(lateUser);
        lateUserRotated = await harness.authService.refresh(lateUserSession.refreshToken);
        lateUserPayload = harness.jwtService.verify(lateUserRotated.tokens.accessToken, {
          secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
        });
      }
      return origTenantUpdate(args);
    });

    const suspendRes = await harness.platformService.updateTenantStatus('tenant_a', superAdminActor, {
      isActive: false,
    });

    expect(suspendRes.affectedUsers).toBe(2);
    expect(harness.users.get('a_late')!.isActive).toBe(false);
    expect(harness.users.get('a_late')!.tokensValidAfter).toBeInstanceOf(Date);
    expect(
      Array.from(harness.refreshTokens.values())
        .filter((r) => r.userId === 'a_late')
        .every((r) => r.revoked),
    ).toBe(true);

    // Newly joined user's access token, current refresh token, and rotated grace token are all rejected
    await expect(harness.jwtStrategy.validate(lateUserPayload)).rejects.toThrow(UnauthorizedException);
    await expect(harness.authService.refresh(lateUserRotated.tokens.refreshToken)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(harness.authService.refresh(lateUserSession.refreshToken)).rejects.toThrow(
      UnauthorizedException,
    );

    // Even after reactivation, pre-suspension tokens for a_late remain blocked; tenant B remains unaffected
    await harness.platformService.updateTenantStatus('tenant_a', superAdminActor, { isActive: true });
    expect(harness.tenants.get('tenant_a')!.isActive).toBe(true);
    await expect(harness.jwtStrategy.validate(lateUserPayload)).rejects.toThrow(UnauthorizedException);
    await expect(harness.authService.refresh(lateUserSession.refreshToken)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(harness.authService.refresh(sb1.refreshToken)).resolves.toHaveProperty(
      'tokens.accessToken',
    );
  });

  it('rejects JwtStrategy.validate when Tenant.isActive is false even if User.isActive is true', async () => {
    const a1 = harness.seedUser({ id: 'a1', tenantId: 'tenant_a', email: 'a1@acme.test', role: UserRole.ADMIN });
    const session = await issueSession(a1);
    const payload = harness.jwtService.verify(session.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });

    harness.tenants.get('tenant_a')!.isActive = false;
    await expect(harness.jwtStrategy.validate(payload)).rejects.toThrow(
      'Workspace account has been suspended',
    );
  });

  it('rejects PlatformService.updateUserStatus(isActive: true) when workspace Tenant.isActive is false inside transaction', async () => {
    const a1 = harness.seedUser({
      id: 'a1',
      tenantId: 'tenant_a',
      email: 'a1@acme.test',
      role: UserRole.AGENT,
      isActive: false,
    });
    harness.tenants.get('tenant_a')!.isActive = false;

    const txSpy = vi.spyOn(harness.prisma, '$transaction');
    await expect(
      harness.platformService.updateUserStatus(a1.id, superAdminActor, { isActive: true }),
    ).rejects.toThrow('Cannot activate a user while their workspace is suspended');
    expect(txSpy).toHaveBeenCalled();
    expect(harness.users.get('a1')!.isActive).toBe(false);
  });
});
