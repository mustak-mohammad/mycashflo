import { BadRequestException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@prisma/client';
import * as crypto from 'crypto';
import * as bcrypt from 'bcrypt';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { AuthService } from '../auth/auth.service.js';
import { JwtStrategy } from '../auth/jwt.strategy.js';
import { UsersService } from './users.service.js';

interface UserRecord {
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

interface RefreshTokenRecord {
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

function createStatefulHarness() {
  const tenants = new Map<string, { id: string; isActive: boolean }>();
  const users = new Map<string, UserRecord>();
  const refreshTokens = new Map<string, RefreshTokenRecord>();

  const seedUser = (overrides: Partial<UserRecord> & { id: string; tenantId: string; email: string }): UserRecord => {
    if (!tenants.has(overrides.tenantId)) {
      tenants.set(overrides.tenantId, { id: overrides.tenantId, isActive: true });
    }
    const record: UserRecord = {
      name: 'User',
      passwordHash: bcrypt.hashSync('InitialPass!2026', 4),
      role: UserRole.AGENT,
      isActive: true,
      emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
      tokensValidAfter: null,
      updatedAt: new Date(),
      ...overrides,
    };
    users.set(record.id, record);
    return record;
  };

  const prisma: any = {
    tenant: {
      findUnique: vi.fn(async ({ where }: any) => {
        const t = tenants.get(where.id);
        return t ? { ...t } : null;
      }),
    },
    user: {
      findFirst: vi.fn(async ({ where }: any) => {
        for (const u of users.values()) {
          if (where.id && u.id !== where.id) continue;
          if (where.tenantId && u.tenantId !== where.tenantId) continue;
          if (where.isActive !== undefined && u.isActive !== where.isActive) continue;
          return { ...u };
        }
        return null;
      }),
      findMany: vi.fn(async ({ where }: any) => {
        const needle = where?.email?.equals?.toLowerCase?.();
        return Array.from(users.values())
          .filter((u) => (!needle || u.email.toLowerCase() === needle))
          .map((u) => ({ ...u, tenant: { id: u.tenantId, name: 'Test Co' }, emailVerificationTokens: [] }));
      }),
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.id) {
          const found = users.get(where.id);
          return found ? { ...found } : null;
        }
        if (where.email) {
          for (const u of users.values()) {
            if (u.email === where.email) return { ...u };
          }
        }
        return null;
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
        const next: UserRecord = {
          ...existing,
          ...data,
          updatedAt: new Date(),
        };
        users.set(where.id, next);
        if (!select) return { ...next };
        const picked: Record<string, any> = {};
        for (const key of Object.keys(select)) {
          if (select[key]) picked[key] = (next as any)[key];
        }
        return picked;
      }),
    },
    refreshToken: {
      create: vi.fn(async ({ data }: any) => {
        const rec: RefreshTokenRecord = {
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
        if (!rec) return null;
        return { ...rec };
      }),
      findMany: vi.fn(async ({ where }: any) => {
        return Array.from(refreshTokens.values())
          .filter((r) => (!where?.userId || r.userId === where.userId))
          .map((r) => ({ ...r }));
      }),
      update: vi.fn(async ({ where, data }: any) => {
        for (const [key, rec] of refreshTokens.entries()) {
          if (rec.id === where.id) {
            const updated = { ...rec, ...data };
            refreshTokens.set(key, updated);
            return { ...updated };
          }
        }
        throw new Error('RefreshToken not found');
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [key, rec] of refreshTokens.entries()) {
          if (where.userId && rec.userId !== where.userId) continue;
          if (where.token && rec.token !== where.token) continue;
          if (where.revoked !== undefined && rec.revoked !== where.revoked) continue;
          refreshTokens.set(key, { ...rec, ...data });
          count++;
        }
        return { count };
      }),
    },
    auditLog: {
      create: vi.fn(async () => undefined),
    },
    $transaction: vi.fn(async (fn: (tx: any) => Promise<any>) => fn(prisma)),
  };

  const config = new ConfigService({
    NODE_ENV: 'test',
    JWT_ACCESS_SECRET: 'test-access-secret-1234567890abcdef',
    JWT_REFRESH_SECRET: 'test-refresh-secret-1234567890abcdef',
    REFRESH_TOKEN_GRACE_MS: 30_000,
  });

  const jwtService = new JwtService({});
  const authService = new AuthService(prisma, jwtService, config);
  const jwtStrategy = new JwtStrategy(config, prisma);
  const auditLogs = { log: vi.fn().mockResolvedValue(undefined) } as any;
  const usersService = new UsersService(prisma, auditLogs, undefined, authService);

  return {
    tenants,
    users,
    refreshTokens,
    seedUser,
    prisma,
    config,
    jwtService,
    authService,
    jwtStrategy,
    auditLogs,
    usersService,
  };
}

describe('UsersService Admin Password & Account-Status Session Revocation', () => {
  let harness: ReturnType<typeof createStatefulHarness>;

  beforeEach(() => {
    harness = createStatefulHarness();
  });

  async function issueSessionForUser(user: UserRecord) {
    const iatMs = Date.now();
    const accessToken = harness.jwtService.sign(
      {
        sub: user.id,
        tenantId: user.tenantId,
        role: user.role,
        type: 'ACCESS',
        iatMs,
      },
      {
        secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
        expiresIn: '1h',
      },
    );
    const refreshRaw = `raw-rt-${user.id}-${crypto.randomUUID()}`;
    const refreshJwt = harness.jwtService.sign(
      {
        sub: user.id,
        type: 'REFRESH',
        jti: refreshRaw,
      },
      {
        secret: harness.config.get<string>('JWT_REFRESH_SECRET'),
        expiresIn: '7d',
      },
    );
    await harness.prisma.refreshToken.create({
      data: {
        userId: user.id,
        token: hashToken(refreshJwt),
        revoked: false,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });
    return { accessToken, refreshJwt };
  }

  it('revokes access tokens, refresh tokens, and grace cache when an admin changes a user password', async () => {
    const admin = harness.seedUser({
      id: 'admin-1',
      tenantId: 'tenant-1',
      email: 'admin@acme.test',
      role: UserRole.ADMIN,
    });
    const target = harness.seedUser({
      id: 'agent-1',
      tenantId: 'tenant-1',
      email: 'agent@acme.test',
      role: UserRole.AGENT,
    });
    const otherUser = harness.seedUser({
      id: 'agent-2',
      tenantId: 'tenant-1',
      email: 'other@acme.test',
      role: UserRole.AGENT,
    });

    const targetSession = await issueSessionForUser(target);
    const otherSession = await issueSessionForUser(otherUser);

    // Populate recentlyRotatedTokens grace cache for both target and otherUser
    const rotatedTarget = await harness.authService.refresh(targetSession.refreshJwt);
    await harness.authService.refresh(otherSession.refreshJwt);

    const beforePayload = harness.jwtService.verify(rotatedTarget.tokens.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });
    await expect(harness.jwtStrategy.validate(beforePayload)).resolves.toMatchObject({
      userId: 'agent-1',
    });

    const newPassword = 'NewAdminReset!2026';
    await harness.usersService.update(
      'agent-1',
      { userId: admin.id, tenantId: admin.tenantId, role: admin.role },
      { password: newPassword },
    );

    // 1. tokensValidAfter bumped and all target refresh tokens revoked atomically
    const updatedTarget = harness.users.get('agent-1')!;
    expect(updatedTarget.tokensValidAfter).toBeInstanceOf(Date);
    const targetDbTokens = Array.from(harness.refreshTokens.values()).filter(
      (t) => t.userId === 'agent-1',
    );
    expect(targetDbTokens.length).toBeGreaterThanOrEqual(2);
    expect(targetDbTokens.every((t) => t.revoked)).toBe(true);

    // 2. Prior access token (even one issued inside the same ms window) is rejected
    const initialAccessPayload = harness.jwtService.verify(targetSession.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });
    await expect(harness.jwtStrategy.validate(initialAccessPayload)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(harness.jwtStrategy.validate(beforePayload)).rejects.toThrow(
      UnauthorizedException,
    );

    // 3. Previously active rotated refresh token and grace-period replayed refresh token are rejected
    await expect(
      harness.authService.refresh(rotatedTarget.tokens.refreshToken),
    ).rejects.toThrow(UnauthorizedException);
    await expect(
      harness.authService.refresh(targetSession.refreshJwt),
    ).rejects.toThrow(UnauthorizedException);

    // 4. Other user's grace-cache entry and active refresh token remain intact
    await expect(
      harness.authService.refresh(otherSession.refreshJwt),
    ).resolves.toHaveProperty('tokens.accessToken');

    // 5. Target user can log in with the new password and receive valid tokens
    const loginResult = await harness.authService.login({
      email: target.email,
      password: newPassword,
    });
    const freshPayload = harness.jwtService.verify(loginResult.tokens.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });
    await expect(harness.jwtStrategy.validate(freshPayload)).resolves.toMatchObject({
      userId: 'agent-1',
    });
  });

  it('revokes access tokens, refresh tokens, and grace cache when an admin deactivates a user', async () => {
    const admin = harness.seedUser({
      id: 'admin-1',
      tenantId: 'tenant-1',
      email: 'admin@acme.test',
      role: UserRole.ADMIN,
    });
    const target = harness.seedUser({
      id: 'agent-1',
      tenantId: 'tenant-1',
      email: 'agent@acme.test',
      role: UserRole.AGENT,
    });

    const targetSession = await issueSessionForUser(target);
    const rotatedTarget = await harness.authService.refresh(targetSession.refreshJwt);
    const payload = harness.jwtService.verify(rotatedTarget.tokens.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });

    await harness.usersService.update(
      'agent-1',
      { userId: admin.id, tenantId: admin.tenantId, role: admin.role },
      { isActive: false },
    );

    expect(harness.users.get('agent-1')!.isActive).toBe(false);
    expect(harness.users.get('agent-1')!.tokensValidAfter).toBeInstanceOf(Date);
    expect(
      Array.from(harness.refreshTokens.values())
        .filter((t) => t.userId === 'agent-1')
        .every((t) => t.revoked),
    ).toBe(true);

    await expect(harness.jwtStrategy.validate(payload)).rejects.toThrow(UnauthorizedException);
    await expect(
      harness.authService.refresh(rotatedTarget.tokens.refreshToken),
    ).rejects.toThrow(UnauthorizedException);
    await expect(
      harness.authService.refresh(targetSession.refreshJwt),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('preserves active sessions when updating unrelated profile fields or keeping an active user enabled', async () => {
    const admin = harness.seedUser({
      id: 'admin-1',
      tenantId: 'tenant-1',
      email: 'admin@acme.test',
      role: UserRole.ADMIN,
    });
    const target = harness.seedUser({
      id: 'agent-1',
      tenantId: 'tenant-1',
      email: 'agent@acme.test',
      role: UserRole.AGENT,
    });

    const session = await issueSessionForUser(target);
    const payload = harness.jwtService.verify(session.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });

    await harness.usersService.update(
      'agent-1',
      { userId: admin.id, tenantId: admin.tenantId, role: admin.role },
      { name: 'Updated Name', role: UserRole.MANAGER },
    );

    expect(harness.users.get('agent-1')!.tokensValidAfter).toBeNull();
    expect(harness.prisma.$transaction).not.toHaveBeenCalled();

    await harness.usersService.update(
      'agent-1',
      { userId: admin.id, tenantId: admin.tenantId, role: admin.role },
      { isActive: true },
    );
    expect(harness.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(harness.users.get('agent-1')!.tokensValidAfter).toBeNull();
    await expect(harness.jwtStrategy.validate(payload)).resolves.toMatchObject({
      userId: 'agent-1',
      role: UserRole.MANAGER,
    });
    await expect(harness.authService.refresh(session.refreshJwt)).resolves.toHaveProperty(
      'tokens.accessToken',
    );
  });

  it('rejects reactivating an individual user via UsersService.update when workspace Tenant.isActive is false', async () => {
    const admin = harness.seedUser({
      id: 'admin-1',
      tenantId: 'tenant-1',
      email: 'admin@acme.test',
      role: UserRole.ADMIN,
    });
    harness.seedUser({
      id: 'agent-1',
      tenantId: 'tenant-1',
      email: 'agent@acme.test',
      role: UserRole.AGENT,
      isActive: false,
    });
    harness.tenants.get('tenant-1')!.isActive = false;

    await expect(
      harness.usersService.update(
        'agent-1',
        { userId: admin.id, tenantId: admin.tenantId, role: admin.role },
        { isActive: true },
      ),
    ).rejects.toThrow('Cannot activate a user while their workspace is suspended');
    expect(harness.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(harness.users.get('agent-1')!.isActive).toBe(false);
  });

  it('preserves tenant isolation and last-admin protection without revoking sessions on failure', async () => {
    const admin = harness.seedUser({
      id: 'admin-1',
      tenantId: 'tenant-1',
      email: 'admin@acme.test',
      role: UserRole.ADMIN,
    });
    const otherTenantUser = harness.seedUser({
      id: 'foreign-1',
      tenantId: 'tenant-2',
      email: 'foreign@other.test',
      role: UserRole.AGENT,
    });

    const adminSession = await issueSessionForUser(admin);
    const foreignSession = await issueSessionForUser(otherTenantUser);

    await expect(
      harness.usersService.update(
        'foreign-1',
        { userId: admin.id, tenantId: admin.tenantId, role: admin.role },
        { password: 'CrossTenantPass!99' },
      ),
    ).rejects.toThrow(NotFoundException);

    await expect(
      harness.usersService.update(
        'admin-1',
        { userId: admin.id, tenantId: admin.tenantId, role: admin.role },
        { isActive: false },
      ),
    ).rejects.toThrow(BadRequestException);

    expect(harness.refreshTokens.get(hashToken(adminSession.refreshJwt))!.revoked).toBe(false);
    expect(harness.refreshTokens.get(hashToken(foreignSession.refreshJwt))!.revoked).toBe(false);
  });

  it('does not revoke in-memory session caches if the database transaction fails', async () => {
    const admin = harness.seedUser({
      id: 'admin-1',
      tenantId: 'tenant-1',
      email: 'admin@acme.test',
      role: UserRole.ADMIN,
    });
    const target = harness.seedUser({
      id: 'agent-1',
      tenantId: 'tenant-1',
      email: 'agent@acme.test',
      role: UserRole.AGENT,
    });

    const session = await issueSessionForUser(target);
    const payload = harness.jwtService.verify(session.accessToken, {
      secret: harness.config.get<string>('JWT_ACCESS_SECRET'),
    });

    const revokeSpy = vi.spyOn(harness.authService, 'revokeUserSessionsInMemory');
    harness.prisma.$transaction.mockRejectedValueOnce(new Error('DB write failed'));

    await expect(
      harness.usersService.update(
        'agent-1',
        { userId: admin.id, tenantId: admin.tenantId, role: admin.role },
        { password: 'ValidNewPassword!2026' },
      ),
    ).rejects.toThrow('DB write failed');

    expect(revokeSpy).not.toHaveBeenCalled();
    await expect(harness.jwtStrategy.validate(payload)).resolves.toMatchObject({
      userId: 'agent-1',
    });
  });
});
