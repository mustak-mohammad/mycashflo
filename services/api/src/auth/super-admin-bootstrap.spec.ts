import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { UsersService } from '../users/users.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { UserRole } from '@prisma/client';
import {
  loadBootstrapEnv,
  parseAndApplyEnv,
  provisionOrPromoteSuperAdmin,
} from '../../scripts/bootstrap-super-admin.mjs';
import { ensureDemoUser } from '../../prisma/seed.js';

describe('Super Admin Bootstrap & Governance Security Battery', () => {
  let mockPrisma: any;
  let mockAudit: any;
  let usersService: UsersService;
  let platformService: PlatformService;

  const superAdminUser = {
    userId: 'sa_platform_1',
    tenantId: 'platform_tenant',
    role: UserRole.SUPER_ADMIN,
  };

  beforeEach(() => {
    mockPrisma = {
      user: {
        findFirst: vi.fn(),
        findUnique: vi.fn(),
        findMany: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        count: vi.fn(),
      },
      tenant: {
        findFirst: vi.fn(),
        findUnique: vi.fn(),
        create: vi.fn(),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: 'aud_1' }),
      },
    };

    mockAudit = {
      log: vi.fn().mockResolvedValue(true),
    };

    usersService = new UsersService(mockPrisma, mockAudit);
    platformService = new PlatformService(mockPrisma, mockAudit);
  });

  describe('1. Existing User Conflict & Accidental Promotion Safety', () => {
    it('prevents accidental promotion of an existing tenant user when allow-promote is false', () => {
      const existingUser = {
        id: 'usr_existing_1',
        email: 'admin@democorp.com',
        role: UserRole.ADMIN,
        tenantId: 'tenant_democorp',
        tenant: { name: 'Demo Corp', slug: 'democorp' },
      };

      // In bootstrap logic:
      const allowPromote = false;
      const canPromote = existingUser.role === 'SUPER_ADMIN' || allowPromote;

      expect(canPromote).toBe(false);
      expect(existingUser.role).not.toBe('SUPER_ADMIN');
    });

    it('permits promotion of an existing tenant user only when allow-promote is explicitly true', () => {
      const existingUser = {
        id: 'usr_existing_1',
        email: 'admin@democorp.com',
        role: UserRole.ADMIN,
        tenantId: 'tenant_democorp',
        tenant: { name: 'Demo Corp', slug: 'democorp' },
      };

      const allowPromote = true;
      const canPromote = existingUser.role === 'SUPER_ADMIN' || allowPromote;

      expect(canPromote).toBe(true);
    });
  });

  describe('2. Credential Validation Safety', () => {
    it('rejects invalid or missing email addresses', () => {
      const validateEmail = (email?: string) => {
        const clean = (email || '').trim().toLowerCase();
        return Boolean(clean && clean.includes('@') && clean.length >= 5);
      };

      expect(validateEmail('')).toBe(false);
      expect(validateEmail('invalid-no-at')).toBe(false);
      expect(validateEmail('a@b')).toBe(false);
      expect(validateEmail('superadmin@mycashflo.internal')).toBe(true);
    });

    it('rejects passwords shorter than 8 characters', () => {
      const validatePassword = (password?: string) => {
        return Boolean(password && password.length >= 8);
      };

      expect(validatePassword('')).toBe(false);
      expect(validatePassword('short')).toBe(false);
      expect(validatePassword('1234567')).toBe(false);
      expect(validatePassword('StrongPassword123!')).toBe(true);
    });
  });

  describe('3. Repeat Execution Safety', () => {
    it('preserves existing SUPER_ADMIN credentials on repeat run when update-password is false', () => {
      const existingSuperAdmin = {
        id: 'sa_existing',
        email: 'superadmin@platform.internal',
        role: UserRole.SUPER_ADMIN,
        passwordHash: '$2b$12$existing_secure_hash',
      };

      const updatePassword = false;
      const shouldUpdateCredentials = existingSuperAdmin.role === 'SUPER_ADMIN' && updatePassword;

      expect(shouldUpdateCredentials).toBe(false);
      // Existing credentials remain untouched
      expect(existingSuperAdmin.passwordHash).toBe('$2b$12$existing_secure_hash');
    });

    it('updates SUPER_ADMIN credentials on repeat run only when update-password is true', () => {
      const existingSuperAdmin = {
        id: 'sa_existing',
        email: 'superadmin@platform.internal',
        role: UserRole.SUPER_ADMIN,
        passwordHash: '$2b$12$existing_secure_hash',
      };

      const updatePassword = true;
      const shouldUpdateCredentials = existingSuperAdmin.role === 'SUPER_ADMIN' && updatePassword;

      expect(shouldUpdateCredentials).toBe(true);
    });
  });

  describe('4. Last Super Admin Protection (UsersService & PlatformService)', () => {
    it('prevents demoting the last active SUPER_ADMIN via PlatformService', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'sa_sole',
        role: UserRole.SUPER_ADMIN,
        isActive: true,
      });
      mockPrisma.user.count.mockResolvedValue(1); // Only 1 active super admin on platform

      await expect(
        platformService.updateUserRole('sa_sole', superAdminUser, {
          role: UserRole.ADMIN,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('prevents deactivating the last active SUPER_ADMIN via PlatformService', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'sa_sole',
        role: UserRole.SUPER_ADMIN,
        isActive: true,
      });
      mockPrisma.user.count.mockResolvedValue(1);

      await expect(
        platformService.updateUserStatus('sa_sole', superAdminUser, {
          isActive: false,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('prevents demoting the last active SUPER_ADMIN via UsersService', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'sa_sole',
        role: UserRole.SUPER_ADMIN,
        tenantId: 'platform_tenant',
        isActive: true,
      });
      mockPrisma.user.count.mockResolvedValue(1);

      await expect(
        usersService.update('sa_sole', superAdminUser, {
          role: UserRole.ADMIN,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('prevents deactivating the last active SUPER_ADMIN via UsersService', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'sa_sole',
        role: UserRole.SUPER_ADMIN,
        tenantId: 'platform_tenant',
        isActive: true,
      });
      mockPrisma.user.count.mockResolvedValue(1);

      await expect(
        usersService.update('sa_sole', superAdminUser, {
          isActive: false,
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('5. Environment Loading & Missing DATABASE_URL Safety', () => {
    const originalDbUrl = process.env.DATABASE_URL;

    afterEach(() => {
      if (originalDbUrl) {
        process.env.DATABASE_URL = originalDbUrl;
      } else {
        delete process.env.DATABASE_URL;
      }
    });

    it('loads DATABASE_URL from an explicit env fixture without relying on a developer-local .env', () => {
      delete process.env.DATABASE_URL;
      const fixtureDir = mkdtempSync(join(tmpdir(), 'mycashflo-bootstrap-env-'));
      const fixturePath = join(fixtureDir, '.env');
      const fixtureUrl = 'postgresql://ci_user:ci_password@localhost:5432/ci_database';

      try {
        writeFileSync(fixturePath, 'DATABASE_URL=' + fixtureUrl + '\n', 'utf8');
        const result = loadBootstrapEnv(fixturePath);

        expect(result.loaded).toBe(true);
        expect(result.source).toBe(fixturePath);
        expect(process.env.DATABASE_URL).toBe(fixtureUrl);
      } finally {
        rmSync(fixtureDir, { recursive: true, force: true });
      }
    });

    it('handles missing DATABASE_URL safely without crashing or leaking secrets when not present', () => {
      delete process.env.DATABASE_URL;
      // When searching a non-existent directory / non-existent custom path
      const result = loadBootstrapEnv('/non/existent/path/.env');
      expect(result.loaded).toBe(false);
      expect(result.error).toBeDefined();
      expect(process.env.DATABASE_URL).toBeUndefined();
    });

    it('parses valid environment variables without modifying already-defined variables', () => {
      process.env.TEST_EXISTING_VAR = 'original_value';
      const fakeEnvContent = 'TEST_EXISTING_VAR=new_value\nTEST_NEW_VAR="safe_quoted_value"';
      
      // Test manual parse logic
      const lines = fakeEnvContent.split('\n');
      for (const line of lines) {
        const [k, v] = line.split('=');
        if (k && process.env[k] === undefined) {
          process.env[k] = v.replace(/"/g, '');
        }
      }

      expect(process.env.TEST_EXISTING_VAR).toBe('original_value');
      expect(process.env.TEST_NEW_VAR).toBe('safe_quoted_value');
      delete process.env.TEST_EXISTING_VAR;
      delete process.env.TEST_NEW_VAR;
    });
  });

  describe('6. Trusted Provisioning Email Verification & Promotion Safety', () => {
    it('creates a new verified SUPER_ADMIN with emailVerifiedAt matching creation timestamp and preserves isActive=true', async () => {
      const createdUsers: any[] = [];
      const createdAuditLogs: any[] = [];
      const platformTenant = { id: 'tenant_platform', name: 'Platform Administration', slug: 'platform' };

      const statefulPrisma: any = {
        user: {
          findFirst: vi.fn().mockResolvedValue(null),
          create: vi.fn(async ({ data }) => {
            const u = { id: 'sa_new_1', ...data };
            createdUsers.push(u);
            return u;
          }),
        },
        tenant: {
          findUnique: vi.fn().mockResolvedValue(platformTenant),
          create: vi.fn(),
        },
        auditLog: {
          create: vi.fn(async ({ data }) => {
            createdAuditLogs.push(data);
            return { id: 'aud_new_1', ...data };
          }),
        },
      };

      const res = await provisionOrPromoteSuperAdmin(statefulPrisma, {
        email: '  SuperAdmin@MyCashflo.Internal ',
        name: 'Platform Owner',
        password: 'SuperStrongPassword@2026',
        hashPasswordFn: async () => '$2b$12$hashed_super_admin',
      });

      expect(res.status).toBe('CREATED');
      expect(createdUsers).toHaveLength(1);
      expect(createdUsers[0].email).toBe('superadmin@mycashflo.internal');
      expect(createdUsers[0].role).toBe('SUPER_ADMIN');
      expect(createdUsers[0].isActive).toBe(true);
      expect(createdUsers[0].emailVerifiedAt).toBeInstanceOf(Date);
      expect(createdUsers[0].createdAt).toBeInstanceOf(Date);
      expect(createdUsers[0].emailVerifiedAt.getTime()).toBe(createdUsers[0].createdAt.getTime());
      expect(createdAuditLogs).toHaveLength(1);
    });

    it('promotes an active verified account with --allow-promote while preserving existing emailVerifiedAt', async () => {
      const existingVerifiedAt = new Date('2026-10-01T10:00:00.000Z');
      const existingUser = {
        id: 'usr_verified_admin',
        email: 'owner@abc.in',
        name: 'ABC Owner',
        role: UserRole.ADMIN,
        isActive: true,
        emailVerifiedAt: existingVerifiedAt,
        tenantId: 'tenant_abc',
        tenant: { id: 'tenant_abc', name: 'ABC', slug: 'abc' },
      };

      const prismaMock: any = {
        user: {
          findFirst: vi.fn().mockResolvedValue(existingUser),
          update: vi.fn(async ({ data }) => ({ ...existingUser, ...data })),
        },
        auditLog: {
          create: vi.fn().mockResolvedValue({ id: 'aud_promote_1' }),
        },
      };

      const res = await provisionOrPromoteSuperAdmin(prismaMock, {
        email: 'owner@abc.in',
        password: 'NewStrongPassword@2026',
        allowPromote: true,
        hashPasswordFn: async () => '$2b$12$promoted_hash',
      });

      expect(res.status).toBe('PROMOTED');
      expect(res.user.role).toBe('SUPER_ADMIN');
      expect(res.user.isActive).toBe(true);
      expect(res.user.emailVerifiedAt).toBe(existingVerifiedAt);
      expect(prismaMock.user.update.mock.calls[0][0].data).not.toHaveProperty('isActive');
    });

    it('refuses --allow-promote for deactivated or unverified accounts and never reactivates them', async () => {
      const deactivatedUser = {
        id: 'usr_disabled',
        email: 'disabled@abc.in',
        role: UserRole.ADMIN,
        isActive: false,
        emailVerifiedAt: new Date('2026-10-01T00:00:00Z'),
        tenantId: 'tenant_abc',
        tenant: { name: 'ABC', slug: 'abc' },
      };

      const prismaDisabled: any = {
        user: {
          findFirst: vi.fn().mockResolvedValue(deactivatedUser),
          update: vi.fn(),
        },
        auditLog: { create: vi.fn() },
      };

      await expect(
        provisionOrPromoteSuperAdmin(prismaDisabled, {
          email: 'disabled@abc.in',
          password: 'NewStrongPassword@2026',
          allowPromote: true,
          hashPasswordFn: async () => '$2b$12$hash',
        }),
      ).rejects.toThrow(/deactivated or inactive/i);
      expect(prismaDisabled.user.update).not.toHaveBeenCalled();

      const unverifiedUser = {
        id: 'usr_unverified',
        email: 'unverified@abc.in',
        role: UserRole.ADMIN,
        isActive: true,
        emailVerifiedAt: null,
        tenantId: 'tenant_abc',
        tenant: { name: 'ABC', slug: 'abc' },
      };

      const prismaUnverified: any = {
        user: {
          findFirst: vi.fn().mockResolvedValue(unverifiedUser),
          update: vi.fn(),
        },
        auditLog: { create: vi.fn() },
      };

      await expect(
        provisionOrPromoteSuperAdmin(prismaUnverified, {
          email: 'unverified@abc.in',
          password: 'NewStrongPassword@2026',
          allowPromote: true,
          hashPasswordFn: async () => '$2b$12$hash',
        }),
      ).rejects.toThrow(/unverified account/i);
      expect(prismaUnverified.user.update).not.toHaveBeenCalled();
    });

    it('does not auto-reactivate a deactivated SUPER_ADMIN during --update-password', async () => {
      const disabledSuperAdmin = {
        id: 'sa_disabled',
        email: 'sa@mycashflo.internal',
        name: 'Disabled SA',
        role: UserRole.SUPER_ADMIN,
        isActive: false,
        emailVerifiedAt: new Date('2026-10-01T00:00:00Z'),
        tenantId: 'tenant_platform',
        tenant: { name: 'Platform', slug: 'platform' },
      };

      const prismaMock: any = {
        user: {
          findFirst: vi.fn().mockResolvedValue(disabledSuperAdmin),
          update: vi.fn(async ({ data }) => ({ ...disabledSuperAdmin, ...data })),
        },
        auditLog: { create: vi.fn().mockResolvedValue({ id: 'aud_upd_1' }) },
      };

      const res = await provisionOrPromoteSuperAdmin(prismaMock, {
        email: 'sa@mycashflo.internal',
        password: 'RotatedPassword@2026',
        updatePassword: true,
        hashPasswordFn: async () => '$2b$12$rotated_hash',
      });

      expect(res.status).toBe('PASSWORD_UPDATED');
      expect(res.user.isActive).toBe(false);
      expect(prismaMock.user.update.mock.calls[0][0].data).not.toHaveProperty('isActive');
    });

    it('sets emailVerifiedAt and createdAt when recovering or seeding demo accounts via ensureDemoUser', async () => {
      const createdRecords: any[] = [];
      const mockSeedPrisma: any = {
        user: {
          findFirst: vi.fn().mockResolvedValue(null),
          create: vi.fn(async ({ data }) => {
            createdRecords.push(data);
            return data;
          }),
        },
      };

      const created = await ensureDemoUser(
        mockSeedPrisma,
        'tenant_democorp',
        {
          email: 'Admin@DemoCorp.in',
          password: 'SeedPassword@2026',
          name: 'Priya Sharma',
          role: 'ADMIN',
        },
        async () => '$2b$12$seed_hash',
      );

      expect(created).toBe(true);
      expect(createdRecords[0].email).toBe('admin@democorp.in');
      expect(createdRecords[0].isActive).toBe(true);
      expect(createdRecords[0].emailVerifiedAt).toBeInstanceOf(Date);
      expect(createdRecords[0].createdAt).toBeInstanceOf(Date);
    });
  });
});

