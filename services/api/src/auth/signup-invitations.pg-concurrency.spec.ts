import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient, UserRole } from '@prisma/client';
import { ConflictException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { UsersService } from '../users/users.service.js';
import { AuditLogsService } from '../audit-logs/audit-logs.service.js';

const testDbUrl = process.env.TEST_DATABASE_URL || '';

function assertSafeTestDatabaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const dbName = parsed.pathname.replace(/^\//, '').split('/')[0];
  if (
    (host !== 'localhost' && host !== '127.0.0.1') ||
    dbName !== 'mycashflo_test'
  ) {
    throw new Error(
      `SAFETY ABORT: Refusing to run PostgreSQL signup/invitation tests on host="${host}" db="${dbName}". Requires local mycashflo_test database only.`,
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

    it('5. translates genuine concurrent register vs acceptInvitation PostgreSQL email P2002 collision to HTTP 409 Conflict and rolls back acceptedAt', async () => {
      const crypto = await import('crypto');
      const uniqueSuffix = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const localTenantsToClean: string[] = [];

      try {
        // Part A: Genuine concurrent Promise.allSettled race between register() and acceptInvitation() for the same normalized email
        const raceEmail = `Pg.Race.${uniqueSuffix}@test.local`;
        const normalizedRaceEmail = raceEmail.trim().toLowerCase();

        const inviteTenantA = await prisma.tenant.create({
          data: { name: 'PG Race Invite Tenant A', slug: `pg-race-a-${uniqueSuffix}` },
        });
        localTenantsToClean.push(inviteTenantA.id);
        createdTenantIds.push(inviteTenantA.id);

        const adminA = await prisma.user.create({
          data: {
            email: `pg.race.admin.a.${uniqueSuffix}@test.local`,
            name: 'Admin A',
            passwordHash: 'hash',
            role: UserRole.ADMIN,
            isActive: true,
            emailVerifiedAt: new Date(),
            tenantId: inviteTenantA.id,
          },
        });

        const rawRaceTokenA = crypto.randomBytes(32).toString('hex');
        const raceInviteA = await prisma.workspaceInvitation.create({
          data: {
            tokenHash: crypto.createHash('sha256').update(rawRaceTokenA).digest('hex'),
            tenantId: inviteTenantA.id,
            invitedByUserId: adminA.id,
            email: normalizedRaceEmail,
            role: UserRole.AGENT,
            expiresAt: new Date(Date.now() + 3_600_000),
          },
        });

        const [raceRegResult, raceAcceptResult] = await Promise.allSettled([
          authService.register({
            companyName: 'PG Concurrent Signup Co',
            name: 'Signup Founder',
            email: `  ${raceEmail}  `,
            password: 'PgRacePass@2026',
          }),
          authService.acceptInvitation({
            token: rawRaceTokenA,
            name: 'Invited Agent',
            password: 'PgRacePass@2026',
          }),
        ]);

        const raceUsers = await prisma.user.findMany({
          where: { email: { equals: normalizedRaceEmail, mode: 'insensitive' } },
        });
        expect(raceUsers).toHaveLength(1);
        for (const u of raceUsers) {
          localTenantsToClean.push(u.tenantId);
          createdTenantIds.push(u.tenantId);
        }

        const raceInviteRow = await prisma.workspaceInvitation.findUnique({
          where: { id: raceInviteA.id },
        });
        if (raceUsers[0].tenantId !== inviteTenantA.id) {
          // register() committed first -> acceptInvitation() MUST fail with ConflictException (never HTTP 500) and roll back acceptedAt
          expect(raceRegResult.status).toBe('fulfilled');
          expect(raceAcceptResult.status).toBe('rejected');
          expect((raceAcceptResult as PromiseRejectedResult).reason).toBeInstanceOf(
            ConflictException,
          );
          expect(raceInviteRow?.acceptedAt).toBeNull();
        } else {
          expect(raceAcceptResult.status).toBe('fulfilled');
          expect(raceInviteRow?.acceptedAt).toBeInstanceOf(Date);
        }

        // Part B: Deterministic PostgreSQL P2002 collision between tx.user.findFirst and tx.user.create over HTTP POST /api/auth/accept-invitation
        const httpEmail = `pg.http.collision.${uniqueSuffix}@test.local`;
        const inviteTenantB = await prisma.tenant.create({
          data: { name: 'PG Race Invite Tenant B', slug: `pg-race-b-${uniqueSuffix}` },
        });
        localTenantsToClean.push(inviteTenantB.id);
        createdTenantIds.push(inviteTenantB.id);

        const adminB = await prisma.user.create({
          data: {
            email: `pg.race.admin.b.${uniqueSuffix}@test.local`,
            name: 'Admin B',
            passwordHash: 'hash',
            role: UserRole.ADMIN,
            isActive: true,
            emailVerifiedAt: new Date(),
            tenantId: inviteTenantB.id,
          },
        });

        const rawRaceTokenB = crypto.randomBytes(32).toString('hex');
        const raceInviteB = await prisma.workspaceInvitation.create({
          data: {
            tokenHash: crypto.createHash('sha256').update(rawRaceTokenB).digest('hex'),
            tenantId: inviteTenantB.id,
            invitedByUserId: adminB.id,
            email: httpEmail,
            role: UserRole.MANAGER,
            expiresAt: new Date(Date.now() + 3_600_000),
          },
        });

        // Wrap real Prisma $transaction so immediately after tx.user.findFirst returns null,
        // another real PostgreSQL transaction commits the conflicting normalized email row (casing/spacing variant).
        const racingPrisma = new Proxy(prisma, {
          get(target, prop, receiver) {
            if (prop === '$transaction') {
              return (cb: (tx: any) => Promise<any>) =>
                target.$transaction(async (realTx) => {
                  let injectedConflict = false;
                  const proxiedTx = new Proxy(realTx, {
                    get(txTarget, txProp, txReceiver) {
                      if (txProp === 'user') {
                        return new Proxy(txTarget.user, {
                          get(userTarget, userProp, userReceiver) {
                            if (userProp === 'findFirst') {
                              return async (args: any) => {
                                const res = await userTarget.findFirst(args);
                                if (!injectedConflict) {
                                  injectedConflict = true;
                                  const winner = await target.tenant.create({
                                    data: {
                                      name: 'PG Winner Co',
                                      slug: `pg-winner-${uniqueSuffix}`,
                                    },
                                  });
                                  localTenantsToClean.push(winner.id);
                                  createdTenantIds.push(winner.id);
                                  await target.user.create({
                                    data: {
                                      email: `  ${httpEmail.toUpperCase()}  `,
                                      name: 'Concurrent Winner',
                                      passwordHash: 'hash',
                                      role: UserRole.ADMIN,
                                      isActive: false,
                                      emailVerifiedAt: null,
                                      tenantId: winner.id,
                                    },
                                  });
                                }
                                return res;
                              };
                            }
                            return Reflect.get(userTarget, userProp, userReceiver);
                          },
                        });
                      }
                      return Reflect.get(txTarget, txProp, txReceiver);
                    },
                  });
                  return cb(proxiedTx);
                });
            }
            return Reflect.get(target, prop, receiver);
          },
        });

        const racingAuthService = new AuthService(
          racingPrisma as any,
          { sign: () => 'pg_jwt', verify: () => ({}) } as any,
          {
            get: (k: string) =>
              k === 'JWT_ACCESS_SECRET'
                ? 'pg_test_access_secret_at_least_16_chars'
                : k === 'JWT_REFRESH_SECRET'
                  ? 'pg_test_refresh_secret_at_least_16_chars'
                  : undefined,
          } as any,
        );

        const httpModule = await Test.createTestingModule({
          controllers: [AuthController],
          providers: [{ provide: AuthService, useValue: racingAuthService }],
        }).compile();

        const httpApp = httpModule.createNestApplication();
        httpApp.setGlobalPrefix('api');
        httpApp.useGlobalPipes(
          new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
        );
        await httpApp.init();

        try {
          const res = await request(httpApp.getHttpServer())
            .post('/api/auth/accept-invitation')
            .send({
              token: rawRaceTokenB,
              name: 'Losing Invitee',
              password: 'PgRacePass@2026',
            })
            .expect(409);

          expect(res.body.message).toContain('already exists');

          // Confirm PostgreSQL rolled back the invitation transaction cleanly (acceptedAt stays null)
          const rolledBackInvite = await prisma.workspaceInvitation.findUnique({
            where: { id: raceInviteB.id },
          });
          expect(rolledBackInvite?.acceptedAt).toBeNull();
          expect(
            await prisma.user.count({ where: { tenantId: inviteTenantB.id } }),
          ).toBe(1); // Only adminB remains
        } finally {
          await httpApp.close();
        }
      } finally {
        for (const tid of new Set(localTenantsToClean)) {
          await prisma.auditLog.deleteMany({ where: { tenantId: tid } }).catch(() => {});
          await prisma.workspaceInvitation.deleteMany({ where: { tenantId: tid } }).catch(() => {});
          await prisma.emailVerificationToken.deleteMany({ where: { tenantId: tid } }).catch(() => {});
          await prisma.user.deleteMany({ where: { tenantId: tid } }).catch(() => {});
          await prisma.tenant.deleteMany({ where: { id: tid } }).catch(() => {});
        }
      }
    }, 20000);
  },
);
