import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient, UserRole } from '@prisma/client';
import { ConflictException } from '@nestjs/common';
import { AuthService } from './auth.service.js';
import { UsersService } from '../users/users.service.js';
import { AuditLogsService } from '../audit-logs/audit-logs.service.js';

const testDbUrl = process.env.TEST_DATABASE_URL || '';

function assertSafeTestDatabaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const dbName = parsed.pathname.replace(/^\//, '').split('/')[0];
  if (!dbName || dbName === 'mycashflo' || dbName === 'postgres' || !dbName.toLowerCase().includes('test')) {
    throw new Error(
      `SAFETY ABORT: Refusing to run PostgreSQL signup/invitation tests on "${dbName}". Requires dedicated *_test database.`,
    );
  }
  return dbName;
}

describe.runIf(Boolean(testDbUrl))(
  'Public Signup & Invitations - Real PostgreSQL Concurrency & Constraint Suite',
  () => {
    let prisma: PrismaClient;
    let authService: AuthService;
    let usersService: UsersService;
    const createdTenantIds: string[] = [];

    beforeAll(async () => {
      assertSafeTestDatabaseUrl(testDbUrl);
      prisma = new PrismaClient({ datasources: { db: { url: testDbUrl } } });
      await prisma.$connect();

      const mockJwt = { sign: () => 'pg_jwt', verify: () => ({}) } as any;
      const mockConfig = {
        get: (k: string) =>
          k === 'JWT_ACCESS_SECRET'
            ? 'pg_test_access_secret_at_least_16_chars'
            : k === 'JWT_REFRESH_SECRET'
              ? 'pg_test_refresh_secret_at_least_16_chars'
              : undefined,
      } as any;
      const auditLogs = new AuditLogsService(prisma as any);
      authService = new AuthService(prisma as any, mockJwt, mockConfig);
      usersService = new UsersService(prisma as any, auditLogs);
    });

    afterAll(async () => {
      try {
        for (const tid of new Set(createdTenantIds)) {
          await prisma.auditLog.deleteMany({ where: { tenantId: tid } }).catch(() => {});
          await prisma.customer.deleteMany({ where: { tenantId: tid } }).catch(() => {});
          await prisma.workspaceInvitation.deleteMany({ where: { tenantId: tid } }).catch(() => {});
          await prisma.emailVerificationToken.deleteMany({ where: { tenantId: tid } }).catch(() => {});
          await prisma.refreshToken
            .deleteMany({ where: { user: { tenantId: tid } } })
            .catch(() => {});
          await prisma.user.deleteMany({ where: { tenantId: tid } }).catch(() => {});
          await prisma.tenant.deleteMany({ where: { id: tid } }).catch(() => {});
        }
      } finally {
        await prisma?.$disconnect();
      }
    });

    it('1. enforces User_email_normalized_unique_idx and replaces expired pending signup preserving AuditLog under Postgres FKs', async () => {
      const email = `pg.signup.${Date.now()}@test.local`;
      await authService.register({
        companyName: 'PG Initial Co',
        name: 'PG Founder',
        email,
        password: 'PgPassword@2026',
      });

      const firstUser = await prisma.user.findFirst({ where: { email } });
      expect(firstUser).not.toBeNull();
      createdTenantIds.push(firstUser!.tenantId);

      // Direct normalized duplicate violates DB expression index even with uppercase/spaces
      await expect(
        prisma.user.create({
          data: {
            email: `  ${email.toUpperCase()}  `,
            name: 'Dup',
            passwordHash: 'hash',
            role: UserRole.ADMIN,
            tenantId: firstUser!.tenantId,
          },
        }),
      ).rejects.toThrow();

      // Expire verification token and re-register -> updates in place without AuditLog P2003
      await prisma.emailVerificationToken.updateMany({
        where: { userId: firstUser!.id },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });

      const rereg = await authService.register({
        companyName: 'PG Replaced Co',
        name: 'PG Founder 2',
        email,
        password: 'PgPassword2@2026',
      });
      expect(rereg.success).toBe(true);

      const audits = await prisma.auditLog.findMany({
        where: { userId: firstUser!.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(audits.map((a) => a.action)).toEqual([
        'auth.workspace_registered',
        'auth.workspace_reregistered',
      ]);
    });

    it('2. prevents deleting or replacing pending tenant when protected Customer record exists', async () => {
      const email = `pg.protected.${Date.now()}@test.local`;
      await authService.register({
        companyName: 'PG Protected Co',
        name: 'Owner',
        email,
        password: 'PgProtected@2026',
      });
      const pendingUser = await prisma.user.findFirst({ where: { email } });
      createdTenantIds.push(pendingUser!.tenantId);

      await prisma.emailVerificationToken.updateMany({
        where: { userId: pendingUser!.id },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });

      await prisma.customer.create({
        data: {
          tenantId: pendingUser!.tenantId,
          name: 'Protected Customer',
          email: 'cust@test.local',
          phone: '+919876543210',
        },
      });

      await authService.register({
        companyName: 'PG Should Not Overwrite',
        name: 'Attacker',
        email,
        password: 'PgAttacker@2026',
      });

      const unchanged = await prisma.user.findUnique({ where: { id: pendingUser!.id } });
      expect(unchanged!.passwordHash).toBe(pendingUser!.passwordHash);
    });

    it('3. enforces concurrent acceptInvitation vs revokeInvitation CAS under Postgres READ COMMITTED', async () => {
      const email = `pg.admin.${Date.now()}@test.local`;
      const tenant = await prisma.tenant.create({
        data: { name: 'PG Invite Tenant', slug: `pg-inv-${Date.now()}` },
      });
      createdTenantIds.push(tenant.id);

      const admin = await prisma.user.create({
        data: {
          email,
          name: 'Admin',
          passwordHash: 'hash',
          role: UserRole.ADMIN,
          isActive: true,
          emailVerifiedAt: new Date(),
          tenantId: tenant.id,
        },
      });

      const crypto = await import('crypto');
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

      const invite = await prisma.workspaceInvitation.create({
        data: {
          tokenHash,
          tenantId: tenant.id,
          invitedByUserId: admin.id,
          email: `pg.invitee.${Date.now()}@test.local`,
          role: UserRole.AGENT,
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      });

      const adminCtx = { userId: admin.id, tenantId: tenant.id, role: 'ADMIN' as const };
      const [acc, rev] = await Promise.allSettled([
        authService.acceptInvitation({
          token: rawToken,
          name: 'Concurrent Invitee',
          password: 'PgInvitee@2026',
        }),
        usersService.revokeInvitation(invite.id, adminCtx),
      ]);

      expect([acc.status, rev.status].sort()).toEqual(['fulfilled', 'rejected']);
      const row = await prisma.workspaceInvitation.findUnique({ where: { id: invite.id } });
      expect(Boolean(row?.acceptedAt) && Boolean(row?.revokedAt)).toBe(false);
      if (acc.status === 'fulfilled') {
        expect((rev as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);
      }
    });

    it('4. enforces DB-backed 60s resend cooldown, atomic concurrent CAS, and preserves unexpired verification tokens', async () => {
      const email = `pg.resend.${Date.now()}@test.local`;
      await authService.register({
        companyName: 'PG Resend Co',
        name: 'PG Resend Founder',
        email,
        password: 'PgResendPass@2026',
      });

      const pendingUser = await prisma.user.findFirst({ where: { email } });
      expect(pendingUser).not.toBeNull();
      createdTenantIds.push(pendingUser!.tenantId);

      // Immediate resend within 60s cooldown must be suppressed (still 1 token total)
      const suppressedRes = await authService.resendVerification({ email });
      expect(suppressedRes.success).toBe(true);
      const afterSuppressed = await prisma.emailVerificationToken.findMany({
        where: { userId: pendingUser!.id },
      });
      expect(afterSuppressed).toHaveLength(1);

      // Expire the 60s cooldown on the first token (while keeping expiresAt valid!)
      await prisma.emailVerificationToken.update({
        where: { id: afterSuppressed[0].id },
        data: { createdAt: new Date(Date.now() - 61_000) },
      });

      // Concurrent resend requests under Postgres READ COMMITTED -> at most one new token issued
      const [r1, r2] = await Promise.allSettled([
        authService.resendVerification({ email }),
        authService.resendVerification({ email }),
      ]);
      expect(r1.status).toBe('fulfilled');
      expect(r2.status).toBe('fulfilled');
      expect((r1 as PromiseFulfilledResult<any>).value).toEqual(
        (r2 as PromiseFulfilledResult<any>).value,
      );

      const tokensAfterConcurrent = await prisma.emailVerificationToken.findMany({
        where: { userId: pendingUser!.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(tokensAfterConcurrent).toHaveLength(2);
      // Original unexpired token must remain unused so delayed emails are not invalidated
      expect(tokensAfterConcurrent.every((t) => t.usedAt === null)).toBe(true);
    });
  },
);
