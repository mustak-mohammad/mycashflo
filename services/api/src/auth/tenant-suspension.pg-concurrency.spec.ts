import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
} from 'vitest';
import { ForbiddenException, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { AuditLogsService } from '../audit-logs/audit-logs.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { UsersService } from '../users/users.service.js';
import { AuthService } from './auth.service.js';
import { JwtStrategy } from './jwt.strategy.js';

const testDbUrl = process.env.TEST_DATABASE_URL || '';

function assertSafeTestDatabaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const dbName = parsed.pathname.replace(/^\//, '').split('/')[0];
  if ((host !== 'localhost' && host !== '127.0.0.1') || dbName !== 'mycashflo_test') {
    throw new Error(
      `SAFETY ABORT: Refusing to execute PostgreSQL concurrency tests on host="${host}" db="${dbName}". Requires local mycashflo_test database only.`,
    );
  }
  return dbName;
}

function createDeferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForPostgresLockWaiter(
  prisma: PrismaClient,
  dbName: string,
  appOrQueryHint: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const waiters = await prisma.$queryRaw<Array<{ pid: number; wait_event_type: string | null; query: string }>>`
      SELECT pid, wait_event_type, query
      FROM pg_stat_activity
      WHERE datname = ${dbName}
        AND pid <> pg_backend_pid()
        AND state = 'active'
        AND wait_event_type = 'Lock'
        AND query ILIKE ${`%${appOrQueryHint}%`}
    `;
    if (waiters.length > 0) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(
    `Timed out waiting for PostgreSQL lock waiter matching "${appOrQueryHint}" in pg_stat_activity`,
  );
}

describe.runIf(Boolean(testDbUrl))(
  'Tenant Suspension & Auth Locking - Real PostgreSQL Concurrency Suite',
  () => {
    let dbName: string;
    let prisma: PrismaClient;
    let config: ConfigService;
    let jwtService: JwtService;
    let authService: AuthService;
    let platformService: PlatformService;
    let usersService: UsersService;
    let jwtStrategy: JwtStrategy;
    let auditLogs: AuditLogsService;
    const createdTenantIds: string[] = [];
    const superAdminActor = {
      userId: 'pg_super_admin',
      tenantId: 'pg_platform_tenant',
      role: UserRole.SUPER_ADMIN,
    };

    beforeAll(async () => {
      dbName = assertSafeTestDatabaseUrl(testDbUrl);
      prisma = new PrismaClient({ datasources: { db: { url: testDbUrl } } });
      await prisma.$connect();

      config = new ConfigService({
        NODE_ENV: 'test',
        JWT_ACCESS_SECRET: 'pg_tenant_suspension_access_secret_2026',
        JWT_REFRESH_SECRET: 'pg_tenant_suspension_refresh_secret_2026',
        REFRESH_TOKEN_GRACE_MS: 30_000,
      });
      jwtService = new JwtService({});
      auditLogs = new AuditLogsService(prisma as any);
      authService = new AuthService(prisma as any, jwtService, config);
      platformService = new PlatformService(prisma as any, auditLogs, authService);
      usersService = new UsersService(prisma as any, auditLogs, undefined, authService);
      jwtStrategy = new JwtStrategy(config, prisma as any);

      // Seed an isolated super-admin tenant/user for foreign-key AuditLog integrity during PlatformService tests
      await prisma.tenant.upsert({
        where: { id: superAdminActor.tenantId },
        update: { isActive: true },
        create: {
          id: superAdminActor.tenantId,
          name: 'PG Platform Tenant',
          slug: 'pg-platform-tenant',
          isActive: true,
        },
      });
      await prisma.user.upsert({
        where: { id: superAdminActor.userId },
        update: { isActive: true },
        create: {
          id: superAdminActor.userId,
          email: 'pg.superadmin@platform.test',
          name: 'PG Super Admin',
          passwordHash: await bcrypt.hash('SuperAdminPass!2026', 4),
          role: UserRole.SUPER_ADMIN,
          tenantId: superAdminActor.tenantId,
          isActive: true,
          emailVerifiedAt: new Date(),
        },
      });
      createdTenantIds.push(superAdminActor.tenantId);
    });

    afterAll(async () => {
      try {
        for (const tid of new Set(createdTenantIds)) {
          await prisma.auditLog.deleteMany({ where: { tenantId: tid } }).catch(() => {});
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

    async function seedWorkspace(tag: string) {
      const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${tag}`;
      const tenant = await prisma.tenant.create({
        data: {
          name: `PG Co ${suffix}`,
          slug: `pg-co-${suffix}`.toLowerCase(),
          isActive: true,
        },
      });
      createdTenantIds.push(tenant.id);

      const passwordHash = await bcrypt.hash('StrongPass!2026', 4);
      const admin = await prisma.user.create({
        data: {
          email: `admin.${suffix}@pg.test`.toLowerCase(),
          name: 'PG Tenant Admin',
          passwordHash,
          role: UserRole.ADMIN,
          tenantId: tenant.id,
          isActive: true,
          emailVerifiedAt: new Date(),
        },
      });

      return { tenant, admin, suffix };
    }

    async function createDirectInvitation(tenantId: string, invitedByUserId: string, email: string) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const invitation = await prisma.workspaceInvitation.create({
        data: {
          tokenHash,
          tenantId,
          invitedByUserId,
          email: email.toLowerCase(),
          name: 'PG Invited Agent',
          role: UserRole.AGENT,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      return { rawToken, invitation };
    }

    function createBarrierPlatformService(onAfterLock: (tx: any) => Promise<void>) {
      const proxiedPrisma = new Proxy(prisma, {
        get(target, prop, receiver) {
          if (prop === '$transaction') {
            return (cb: (tx: any) => Promise<any>) =>
              target.$transaction(async (realTx) => {
                let hookFired = false;
                const proxiedTx = new Proxy(realTx, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === 'tenant') {
                      return new Proxy(txTarget.tenant, {
                        get(tTarget, tProp, tReceiver) {
                          if (tProp === 'update') {
                            return async (args: any) => {
                              if (!hookFired) {
                                hookFired = true;
                                await onAfterLock(realTx);
                              }
                              return tTarget.update(args);
                            };
                          }
                          return Reflect.get(tTarget, tProp, tReceiver);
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
      return new PlatformService(proxiedPrisma as any, auditLogs, authService);
    }

    it('1. serializes concurrent invitation acceptance against tenant suspension via FOR UPDATE / FOR SHARE locks in both orders', async () => {
      // Order A: Suspension holds Tenant FOR UPDATE; concurrent acceptInvitation blocks in PG and rejects
      const { tenant: tA, admin: adminA, suffix: sufA } = await seedWorkspace('inv_a');
      const inviteeEmailA = `invitee.a.${sufA}@pg.test`;
      const { rawToken: rawA, invitation: invA } = await createDirectInvitation(
        tA.id,
        adminA.id,
        inviteeEmailA,
      );

      const lockAcquired = createDeferred();
      const releaseSuspension = createDeferred();
      const barrierPlatform = createBarrierPlatformService(async () => {
        lockAcquired.resolve();
        await releaseSuspension.promise;
      });

      const suspendPromise = barrierPlatform.updateTenantStatus(tA.id, superAdminActor, {
        isActive: false,
      });
      await lockAcquired.promise;

      const acceptOutcome = authService
        .acceptInvitation({
          token: rawA,
          name: 'Invitee Blocked',
          password: 'PgStrongPassword@2026',
        })
        .then(
          (val) => ({ ok: true as const, val }),
          (err) => ({ ok: false as const, err }),
        );

      // Assert acceptInvitation is genuinely blocked on Tenant FOR SHARE lock inside PostgreSQL
      await waitForPostgresLockWaiter(prisma, dbName, 'FOR SHARE');
      releaseSuspension.resolve();

      await expect(suspendPromise).resolves.toMatchObject({ success: true, isActive: false });
      const resA = await acceptOutcome;
      expect(resA.ok).toBe(false);
      if (!resA.ok) {
        expect(resA.err).toBeInstanceOf(ForbiddenException);
      }

      expect(await prisma.user.findFirst({ where: { email: inviteeEmailA } })).toBeNull();
      const updatedInvA = await prisma.workspaceInvitation.findUnique({ where: { id: invA.id } });
      expect(updatedInvA?.acceptedAt).toBeNull();
      expect(updatedInvA?.revokedAt).toBeInstanceOf(Date);

      // Order B: acceptInvitation acquires Tenant FOR SHARE first; suspension waits on FOR UPDATE and suspends the new user
      const { tenant: tB, admin: adminB, suffix: sufB } = await seedWorkspace('inv_b');
      const inviteeEmailB = `invitee.b.${sufB}@pg.test`;
      const { rawToken: rawB } = await createDirectInvitation(tB.id, adminB.id, inviteeEmailB);

      const invHoldingShare = createDeferred();
      const releaseInv = createDeferred();
      const proxiedInvitePrisma = new Proxy(prisma, {
        get(target, prop, receiver) {
          if (prop === '$transaction') {
            return (cb: (tx: any) => Promise<any>) =>
              target.$transaction(async (realTx) => {
                let held = false;
                const proxiedTx = new Proxy(realTx, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === 'auditLog') {
                      return new Proxy(txTarget.auditLog, {
                        get(aTarget, aProp, aReceiver) {
                          if (aProp === 'create') {
                            return async (args: any) => {
                              const res = await aTarget.create(args);
                              if (!held) {
                                held = true;
                                invHoldingShare.resolve();
                                await releaseInv.promise;
                              }
                              return res;
                            };
                          }
                          return Reflect.get(aTarget, aProp, aReceiver);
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
      const racingAuth = new AuthService(proxiedInvitePrisma as any, jwtService, config);

      const acceptB = racingAuth.acceptInvitation({
        token: rawB,
        name: 'Invitee First',
        password: 'PgStrongPassword@2026',
      });
      await invHoldingShare.promise;

      const suspendB = platformService.updateTenantStatus(tB.id, superAdminActor, {
        isActive: false,
      });
      await waitForPostgresLockWaiter(prisma, dbName, 'FOR UPDATE');
      releaseInv.resolve();

      await expect(acceptB).resolves.toMatchObject({ success: true });
      await expect(suspendB).resolves.toMatchObject({ success: true, isActive: false, affectedUsers: 2 });

      const activeUsersLeft = await prisma.user.count({ where: { tenantId: tB.id, isActive: true } });
      expect(activeUsersLeft).toBe(0);
      const suspendedNewUser = await prisma.user.findFirst({ where: { email: inviteeEmailB } });
      expect(suspendedNewUser?.isActive).toBe(false);
      expect(suspendedNewUser?.tokensValidAfter).toBeInstanceOf(Date);
    }, 20000);

    it('2. prevents login session issuance during suspension and revokes concurrent login tokens committed just prior', async () => {
      // Order A: Suspension holds Tenant FOR UPDATE; concurrent login blocks and rejects without inserting RefreshToken
      const { tenant: tA, admin: adminA } = await seedWorkspace('login_a');
      const lockAcquired = createDeferred();
      const releaseSuspension = createDeferred();
      const barrierPlatform = createBarrierPlatformService(async () => {
        lockAcquired.resolve();
        await releaseSuspension.promise;
      });

      const suspendPromise = barrierPlatform.updateTenantStatus(tA.id, superAdminActor, {
        isActive: false,
      });
      await lockAcquired.promise;

      const loginOutcome = authService
        .login({
          email: adminA.email,
          password: 'StrongPass!2026',
        })
        .then(
          (val) => ({ ok: true as const, val }),
          (err) => ({ ok: false as const, err }),
        );

      await waitForPostgresLockWaiter(prisma, dbName, 'FOR SHARE');
      releaseSuspension.resolve();

      await expect(suspendPromise).resolves.toMatchObject({ success: true, isActive: false });
      const loginRes = await loginOutcome;
      expect(loginRes.ok).toBe(false);
      if (!loginRes.ok) {
        expect(loginRes.err).toBeInstanceOf(UnauthorizedException);
      }
      expect(await prisma.refreshToken.count({ where: { userId: adminA.id } })).toBe(0);

      // Order B: login acquires FOR SHARE and creates RefreshToken before suspension gets FOR UPDATE
      const { tenant: tB, admin: adminB } = await seedWorkspace('login_b');
      const loginCreatedToken = createDeferred();
      const releaseLogin = createDeferred();
      const proxiedLoginPrisma = new Proxy(prisma, {
        get(target, prop, receiver) {
          if (prop === '$transaction') {
            return (cb: (tx: any) => Promise<any>) =>
              target.$transaction(async (realTx) => {
                let created = false;
                const proxiedTx = new Proxy(realTx, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === 'refreshToken') {
                      return new Proxy(txTarget.refreshToken, {
                        get(rTarget, rProp, rReceiver) {
                          if (rProp === 'create') {
                            return async (args: any) => {
                              const res = await rTarget.create(args);
                              if (!created) {
                                created = true;
                                loginCreatedToken.resolve();
                                await releaseLogin.promise;
                              }
                              return res;
                            };
                          }
                          return Reflect.get(rTarget, rProp, rReceiver);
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
      const racingLoginAuth = new AuthService(proxiedLoginPrisma as any, jwtService, config);

      const loginBPromise = racingLoginAuth.login({
        email: adminB.email,
        password: 'StrongPass!2026',
      });
      await loginCreatedToken.promise;

      const suspendBPromise = platformService.updateTenantStatus(tB.id, superAdminActor, {
        isActive: false,
      });
      await waitForPostgresLockWaiter(prisma, dbName, 'FOR UPDATE');
      releaseLogin.resolve();

      const loginBRes = await loginBPromise;
      await expect(suspendBPromise).resolves.toMatchObject({ success: true, isActive: false });

      const dbTokens = await prisma.refreshToken.findMany({ where: { userId: adminB.id } });
      expect(dbTokens.length).toBe(1);
      expect(dbTokens[0].revoked).toBe(true);

      const accessPayload = jwtService.verify(loginBRes.tokens.accessToken, {
        secret: config.get<string>('JWT_ACCESS_SECRET'),
      });
      await expect(jwtStrategy.validate(accessPayload)).rejects.toThrow(UnauthorizedException);
      await expect(authService.refresh(loginBRes.tokens.refreshToken)).rejects.toThrow(
        UnauthorizedException,
      );
    }, 20000);

    it('3. serializes concurrent refresh against suspension, prevents stale recentlyRotatedTokens population, and enforces tokensValidAfter cutoff', async () => {
      const { tenant, admin } = await seedWorkspace('refresh_race');
      const initialLogin = await authService.login({
        email: admin.email,
        password: 'StrongPass!2026',
      });

      // Order A: Refresh holds Tenant FOR SHARE until commit; suspension waits on FOR UPDATE and completes
      // right as refresh resumes post-commit, testing epoch guard against recentlyRotatedTokens repopulation
      const refreshHoldingShare = createDeferred();
      const releaseRefreshCommit = createDeferred();
      let suspendDuringRefresh!: Promise<any>;

      const proxiedRefreshPrisma = new Proxy(prisma, {
        get(target, prop, receiver) {
          if (prop === '$transaction') {
            return (cb: (tx: any) => Promise<any>) =>
              target.$transaction(async (realTx) => {
                let created = false;
                const proxiedTx = new Proxy(realTx, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === 'refreshToken') {
                      return new Proxy(txTarget.refreshToken, {
                        get(rTarget, rProp, rReceiver) {
                          if (rProp === 'create') {
                            return async (args: any) => {
                              const res = await rTarget.create(args);
                              if (!created) {
                                created = true;
                                refreshHoldingShare.resolve();
                                await releaseRefreshCommit.promise;
                              }
                              return res;
                            };
                          }
                          return Reflect.get(rTarget, rProp, rReceiver);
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
      const racingRefreshAuth = new AuthService(proxiedRefreshPrisma as any, jwtService, config);
      const localPlatform = new PlatformService(prisma as any, auditLogs, racingRefreshAuth);

      const refreshPromise = racingRefreshAuth.refresh(initialLogin.tokens.refreshToken);
      await refreshHoldingShare.promise;

      suspendDuringRefresh = localPlatform.updateTenantStatus(tenant.id, superAdminActor, {
        isActive: false,
      });
      await waitForPostgresLockWaiter(prisma, dbName, 'FOR UPDATE');
      releaseRefreshCommit.resolve();

      const rotatedResult = await refreshPromise;
      await expect(suspendDuringRefresh).resolves.toMatchObject({ success: true, isActive: false });

      // All RefreshToken rows (both initial and rotated) are revoked and grace cache must not grant tokens
      const allTokens = await prisma.refreshToken.findMany({ where: { userId: admin.id } });
      expect(allTokens).toHaveLength(2);
      expect(allTokens.every((r) => r.revoked)).toBe(true);

      await expect(
        racingRefreshAuth.refresh(initialLogin.tokens.refreshToken),
      ).rejects.toThrow(UnauthorizedException);
      await expect(
        racingRefreshAuth.refresh(rotatedResult.tokens.refreshToken),
      ).rejects.toThrow(UnauthorizedException);

      // Verify tokensValidAfter cutoff in performTokenRefresh directly (even if an old row were unrevoked after reactivation)
      await localPlatform.updateTenantStatus(tenant.id, superAdminActor, { isActive: true });
      await prisma.refreshToken.updateMany({
        where: { userId: admin.id },
        data: { revoked: false },
      });
      await expect(
        racingRefreshAuth.refresh(rotatedResult.tokens.refreshToken),
      ).rejects.toThrow('Refresh token has been revoked due to session invalidation');

      // Also verify suspension holding FOR UPDATE blocks a concurrent fresh refresh
      const freshLogin = await racingRefreshAuth.login({
        email: admin.email,
        password: 'StrongPass!2026',
      });
      const suspendLock = createDeferred();
      const releaseSuspend2 = createDeferred();
      const barrierPlat2 = createBarrierPlatformService(async () => {
        suspendLock.resolve();
        await releaseSuspend2.promise;
      });
      const pSuspend2 = barrierPlat2.updateTenantStatus(tenant.id, superAdminActor, {
        isActive: false,
      });
      await suspendLock.promise;

      const refresh2Outcome = racingRefreshAuth.refresh(freshLogin.tokens.refreshToken).then(
        (val) => ({ ok: true as const, val }),
        (err) => ({ ok: false as const, err }),
      );
      await waitForPostgresLockWaiter(prisma, dbName, 'FOR SHARE');
      releaseSuspend2.resolve();

      await expect(pSuspend2).resolves.toMatchObject({ success: true, isActive: false });
      const res2 = await refresh2Outcome;
      expect(res2.ok).toBe(false);
      if (!res2.ok) {
        expect(res2.err).toBeInstanceOf(UnauthorizedException);
      }
    }, 20000);

    it('4. enforces Tenant.isActive across login, email verification, invitations, JWT, and keeps pre-suspension tokens/invites blocked after reactivation', async () => {
      const { tenant, admin, suffix } = await seedWorkspace('lifecycle');
      const loginBefore = await authService.login({
        email: admin.email,
        password: 'StrongPass!2026',
      });
      const payloadBefore = jwtService.verify(loginBefore.tokens.accessToken, {
        secret: config.get<string>('JWT_ACCESS_SECRET'),
      });

      // Create an invitation and a separate pending unverified user inside this tenant
      const invRes = await usersService.createInvitation(
        { userId: admin.id, tenantId: tenant.id, role: UserRole.ADMIN },
        { email: `invite.lifecycle.${suffix}@pg.test`, name: 'Invited', role: UserRole.AGENT },
      );
      expect(invRes.status).toBe('PENDING');

      const pendingRawInvite = await createDirectInvitation(
        tenant.id,
        admin.id,
        `direct.invite.${suffix}@pg.test`,
      );
      const pendingVerifyRaw = crypto.randomBytes(32).toString('hex');
      const pendingVerifyHash = authService.hashToken(pendingVerifyRaw);
      const pendingUser = await prisma.user.create({
        data: {
          email: `pending.admin.${suffix}@pg.test`,
          name: 'Pending User',
          passwordHash: await bcrypt.hash('PendingPass!2026', 4),
          role: UserRole.ADMIN,
          tenantId: tenant.id,
          isActive: false,
          emailVerifiedAt: null,
        },
      });
      await prisma.emailVerificationToken.create({
        data: {
          tokenHash: pendingVerifyHash,
          userId: pendingUser.id,
          tenantId: tenant.id,
          expiresAt: new Date(Date.now() + 1_800_000),
        },
      });

      // Suspend tenant
      await platformService.updateTenantStatus(tenant.id, superAdminActor, { isActive: false });

      const suspendedTenant = await prisma.tenant.findUnique({ where: { id: tenant.id } });
      expect(suspendedTenant?.isActive).toBe(false);

      // Existing invitation revoked & rejected
      const dbInvite = await prisma.workspaceInvitation.findUnique({
        where: { id: pendingRawInvite.invitation.id },
      });
      expect(dbInvite?.revokedAt).toBeInstanceOf(Date);
      await expect(
        authService.acceptInvitation({
          token: pendingRawInvite.rawToken,
          name: 'Should Fail',
          password: 'PgStrongPassword@2026',
        }),
      ).rejects.toThrow(ForbiddenException);

      // New invitations, login, verifyEmail, and JWTs all blocked while suspended
      await expect(
        usersService.createInvitation(
          { userId: admin.id, tenantId: tenant.id, role: UserRole.ADMIN },
          { email: `new.invite.${suffix}@pg.test`, name: 'Blocked', role: UserRole.AGENT },
        ),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        authService.login({ email: admin.email, password: 'StrongPass!2026' }),
      ).rejects.toThrow(UnauthorizedException);
      await expect(authService.verifyEmail({ token: pendingVerifyRaw })).rejects.toThrow(
        ForbiddenException,
      );
      await expect(jwtStrategy.validate(payloadBefore)).rejects.toThrow(UnauthorizedException);
      await expect(authService.refresh(loginBefore.tokens.refreshToken)).rejects.toThrow(
        UnauthorizedException,
      );
      // Individual user reactivation blocked while workspace is suspended
      await expect(
        platformService.updateUserStatus(admin.id, superAdminActor, { isActive: true }),
      ).rejects.toThrow(BadRequestException);

      // Reactivate tenant
      await platformService.updateTenantStatus(tenant.id, superAdminActor, { isActive: true });
      const reactivatedTenant = await prisma.tenant.findUnique({ where: { id: tenant.id } });
      expect(reactivatedTenant?.isActive).toBe(true);

      // Pre-suspension access token, refresh token, and revoked invitation stay rejected after reactivation
      await expect(jwtStrategy.validate(payloadBefore)).rejects.toThrow(UnauthorizedException);
      await expect(authService.refresh(loginBefore.tokens.refreshToken)).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(
        authService.acceptInvitation({
          token: pendingRawInvite.rawToken,
          name: 'Still Revoked',
          password: 'PgStrongPassword@2026',
        }),
      ).rejects.toThrow();

      // Fresh login after reactivation works cleanly
      const freshLogin = await authService.login({
        email: admin.email,
        password: 'StrongPass!2026',
      });
      const freshPayload = jwtService.verify(freshLogin.tokens.accessToken, {
        secret: config.get<string>('JWT_ACCESS_SECRET'),
      });
      await expect(jwtStrategy.validate(freshPayload)).resolves.toMatchObject({ userId: admin.id });
    }, 20000);

    it('5. rolls back Tenant.isActive, User.isActive, tokensValidAfter, invitations, refresh tokens, and preserves in-memory grace cache when suspension fails mid-transaction', async () => {
      const { tenant, admin, suffix } = await seedWorkspace('rollback');
      const s1 = await authService.login({
        email: admin.email,
        password: 'StrongPass!2026',
      });
      const rotated = await authService.refresh(s1.tokens.refreshToken);
      const { rawToken, invitation } = await createDirectInvitation(
        tenant.id,
        admin.id,
        `rollback.invite.${suffix}@pg.test`,
      );

      // Wrap prisma.$transaction so updateTenantStatus succeeds through all DB writes then throws before COMMIT
      const failingPrisma = new Proxy(prisma, {
        get(target, prop, receiver) {
          if (prop === '$transaction') {
            return (cb: (tx: any) => Promise<any>) =>
              target.$transaction(async (realTx) => {
                await cb(realTx);
                throw new Error('SIMULATED_SUSPENSION_ABORT_BEFORE_COMMIT');
              });
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const failingPlatform = new PlatformService(failingPrisma as any, auditLogs, authService);

      await expect(
        failingPlatform.updateTenantStatus(tenant.id, superAdminActor, { isActive: false }),
      ).rejects.toThrow('SIMULATED_SUSPENSION_ABORT_BEFORE_COMMIT');

      const dbTenant = await prisma.tenant.findUnique({ where: { id: tenant.id } });
      const dbUser = await prisma.user.findUnique({ where: { id: admin.id } });
      const dbInvite = await prisma.workspaceInvitation.findUnique({ where: { id: invitation.id } });
      const dbRotatedToken = await prisma.refreshToken.findFirst({
        where: { userId: admin.id, revoked: false },
      });

      expect(dbTenant?.isActive).toBe(true);
      expect(dbUser?.isActive).toBe(true);
      expect(dbUser?.tokensValidAfter).toBeNull();
      expect(dbInvite?.revokedAt).toBeNull();
      expect(dbRotatedToken).not.toBeNull();

      // In-memory grace cache was NOT cleared and tokens/invitations remain functional
      await expect(authService.refresh(s1.tokens.refreshToken)).resolves.toHaveProperty(
        'tokens.accessToken',
      );
      const payload = jwtService.verify(rotated.tokens.accessToken, {
        secret: config.get<string>('JWT_ACCESS_SECRET'),
      });
      await expect(jwtStrategy.validate(payload)).resolves.toMatchObject({ userId: admin.id });
      await expect(
        authService.acceptInvitation({
          token: rawToken,
          name: 'Accepted After Rollback',
          password: 'PgStrongPassword@2026',
        }),
      ).resolves.toMatchObject({ success: true });
    }, 20000);

    it('6. serializes individual user reactivation (PlatformService.updateUserStatus & UsersService.update) against tenant suspension in both orders via FOR SHARE / FOR UPDATE', async () => {
      // Order A: Suspension holds Tenant FOR UPDATE; concurrent PlatformService.updateUserStatus(true)
      // and UsersService.update(true) block in Postgres on FOR SHARE and reject cleanly after commit.
      const { tenant: tA, admin: adminA, suffix: sufA } = await seedWorkspace('reactivate_a');
      const agentA = await prisma.user.create({
        data: {
          email: `agent.a.${sufA}@pg.test`,
          name: 'Dormant Agent A',
          passwordHash: await bcrypt.hash('StrongPass!2026', 4),
          role: UserRole.AGENT,
          tenantId: tA.id,
          isActive: false,
          emailVerifiedAt: new Date(),
        },
      });
      const agentA2 = await prisma.user.create({
        data: {
          email: `agent.a2.${sufA}@pg.test`,
          name: 'Dormant Agent A2',
          passwordHash: await bcrypt.hash('StrongPass!2026', 4),
          role: UserRole.AGENT,
          tenantId: tA.id,
          isActive: false,
          emailVerifiedAt: new Date(),
        },
      });

      const lockAcquired = createDeferred();
      const releaseSuspension = createDeferred();
      const barrierPlatform = createBarrierPlatformService(async () => {
        lockAcquired.resolve();
        await releaseSuspension.promise;
      });

      const suspendPromise = barrierPlatform.updateTenantStatus(tA.id, superAdminActor, {
        isActive: false,
      });
      await lockAcquired.promise;

      const platReactivateOutcome = platformService
        .updateUserStatus(agentA.id, superAdminActor, { isActive: true })
        .then(
          (val) => ({ ok: true as const, val }),
          (err) => ({ ok: false as const, err }),
        );
      const usersReactivateOutcome = usersService
        .update(
          agentA2.id,
          { userId: adminA.id, tenantId: tA.id, role: UserRole.ADMIN },
          { isActive: true },
        )
        .then(
          (val) => ({ ok: true as const, val }),
          (err) => ({ ok: false as const, err }),
        );

      await waitForPostgresLockWaiter(prisma, dbName, 'FOR SHARE');
      releaseSuspension.resolve();

      await expect(suspendPromise).resolves.toMatchObject({ success: true, isActive: false });
      const resPlat = await platReactivateOutcome;
      const resUsers = await usersReactivateOutcome;
      expect(resPlat.ok).toBe(false);
      expect(resUsers.ok).toBe(false);
      if (!resPlat.ok) expect(resPlat.err).toBeInstanceOf(BadRequestException);
      if (!resUsers.ok) expect(resUsers.err).toBeInstanceOf(BadRequestException);

      expect((await prisma.user.findUnique({ where: { id: agentA.id } }))?.isActive).toBe(false);
      expect((await prisma.user.findUnique({ where: { id: agentA2.id } }))?.isActive).toBe(false);
      expect((await prisma.tenant.findUnique({ where: { id: tA.id } }))?.isActive).toBe(false);

      // Order B: UsersService.update(true) & PlatformService.updateUserStatus(true) acquire Tenant FOR SHARE first;
      // concurrent suspension blocks in PostgreSQL waiting for FOR UPDATE and then overrides all tenant users to isActive = false.
      const { tenant: tB, admin: adminB, suffix: sufB } = await seedWorkspace('reactivate_b');
      const agentB = await prisma.user.create({
        data: {
          email: `agent.b.${sufB}@pg.test`,
          name: 'Dormant Agent B',
          passwordHash: await bcrypt.hash('StrongPass!2026', 4),
          role: UserRole.AGENT,
          tenantId: tB.id,
          isActive: false,
          emailVerifiedAt: new Date(),
        },
      });

      const shareHeld = createDeferred();
      const releaseShare = createDeferred();
      const proxiedReactivatePrisma = new Proxy(prisma, {
        get(target, prop, receiver) {
          if (prop === '$transaction') {
            return (cb: (tx: any) => Promise<any>) =>
              target.$transaction(async (realTx) => {
                let paused = false;
                const proxiedTx = new Proxy(realTx, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === 'user') {
                      return new Proxy(txTarget.user, {
                        get(uTarget, uProp, uReceiver) {
                          if (uProp === 'update') {
                            return async (args: any) => {
                              if (!paused) {
                                paused = true;
                                shareHeld.resolve();
                                await releaseShare.promise;
                              }
                              return uTarget.update(args);
                            };
                          }
                          return Reflect.get(uTarget, uProp, uReceiver);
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

      const racingUsersSvc = new UsersService(proxiedReactivatePrisma as any, auditLogs, undefined, authService);
      const reactivateBPromise = racingUsersSvc.update(
        agentB.id,
        { userId: adminB.id, tenantId: tB.id, role: UserRole.ADMIN },
        { isActive: true },
      );
      await shareHeld.promise;

      const suspendBPromise = platformService.updateTenantStatus(tB.id, superAdminActor, {
        isActive: false,
      });
      await waitForPostgresLockWaiter(prisma, dbName, 'FOR UPDATE');
      releaseShare.resolve();

      await expect(reactivateBPromise).resolves.toMatchObject({ id: agentB.id, isActive: true });
      await expect(suspendBPromise).resolves.toMatchObject({ success: true, isActive: false });

      // Authoritative committed DB state leaves BOTH tenant and user suspended
      expect((await prisma.tenant.findUnique({ where: { id: tB.id } }))?.isActive).toBe(false);
      expect((await prisma.user.findUnique({ where: { id: agentB.id } }))?.isActive).toBe(false);
      expect(await prisma.user.count({ where: { tenantId: tB.id, isActive: true } })).toBe(0);
    }, 20000);
  },
);
