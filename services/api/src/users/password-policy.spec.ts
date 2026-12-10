import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UserRole } from '@prisma/client';
import { AcceptInvitationDto } from '../auth/dto/accept-invitation.dto.js';
import { UpdateUserDto } from './dto/update-user.dto.js';
import { ChangePasswordDto } from '../auth/dto/change-password.dto.js';
import { UsersService } from './users.service.js';

describe('Consistent Password Policy Enforcement (DTOs & UsersService)', () => {
  const weakCases = [
    { label: 'below minimum length (<8 chars)', value: 'Ab1!' },
    { label: '7 chars even with complexity', value: 'Abcd12!' },
    { label: 'missing uppercase letter', value: 'lowercase123!' },
    { label: 'missing lowercase letter', value: 'UPPERCASE123!' },
    { label: 'missing number and special symbol', value: 'OnlyLettersMixed' },
  ];

  const validPasswords = ['ValidPass123', 'ValidPass!@#', 'MyCashFlo@2026'];

  describe('DTO validation parity across AcceptInvitationDto, UpdateUserDto, and ChangePasswordDto', () => {
    it.each(weakCases)('rejects password $label across all 3 DTOs', async ({ value }) => {
      const inviteDto = plainToInstance(AcceptInvitationDto, {
        token: 'invite-token-value',
        name: 'New User',
        password: value,
      });
      const updateDto = plainToInstance(UpdateUserDto, {
        password: value,
      });
      const changeDto = plainToInstance(ChangePasswordDto, {
        currentPassword: 'CurrentPassword@123',
        newPassword: value,
      });

      const [inviteErrors, updateErrors, changeErrors] = await Promise.all([
        validate(inviteDto),
        validate(updateDto),
        validate(changeDto),
      ]);

      expect(inviteErrors.some((e) => e.property === 'password')).toBe(true);
      expect(updateErrors.some((e) => e.property === 'password')).toBe(true);
      expect(changeErrors.some((e) => e.property === 'newPassword')).toBe(true);
    });

    it.each(validPasswords)('accepts strong password "%s" across all 3 DTOs', async (valid) => {
      const inviteDto = plainToInstance(AcceptInvitationDto, {
        token: 'invite-token-value',
        name: 'New User',
        password: valid,
      });
      const updateDto = plainToInstance(UpdateUserDto, {
        password: valid,
      });
      const changeDto = plainToInstance(ChangePasswordDto, {
        currentPassword: 'CurrentPassword@123',
        newPassword: valid,
      });

      const [inviteErrors, updateErrors, changeErrors] = await Promise.all([
        validate(inviteDto),
        validate(updateDto),
        validate(changeDto),
      ]);

      expect(inviteErrors).toHaveLength(0);
      expect(updateErrors).toHaveLength(0);
      expect(changeErrors).toHaveLength(0);
    });

    it('allows UpdateUserDto updates when password is omitted', async () => {
      const updateDto = plainToInstance(UpdateUserDto, {
        name: 'Renamed User',
        isActive: false,
      });
      const errors = await validate(updateDto);
      expect(errors).toHaveLength(0);
    });
  });

  describe('UsersService defense-in-depth password validation', () => {
    let service: UsersService;
    let mockPrisma: any;
    let mockAuditLogs: any;
    const adminActor = { userId: 'admin-1', tenantId: 'tenant-1', role: UserRole.ADMIN };

    beforeEach(() => {
      mockPrisma = {
        user: {
          findFirst: vi.fn(),
          create: vi.fn(),
          update: vi.fn(),
          count: vi.fn().mockResolvedValue(2),
        },
        refreshToken: {
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
        $transaction: vi.fn(async (cb: (tx: any) => Promise<any>) => cb(mockPrisma)),
      };
      mockAuditLogs = { log: vi.fn().mockResolvedValue(undefined) };
      service = new UsersService(mockPrisma, mockAuditLogs);
    });

    it('UsersService.create direct-creation bypass is disabled with ForbiddenException', async () => {
      await expect(
        service.create(adminActor, {
          email: 'agent@company.in',
          name: 'Agent One',
          password: 'ValidPassword@2026',
          role: UserRole.AGENT,
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(mockPrisma.user.create).not.toHaveBeenCalled();
    });

    it.each(weakCases)(
      'UsersService.update rejects weak password ($label) before hashing or DB write',
      async ({ value }) => {
        mockPrisma.user.findFirst.mockResolvedValueOnce({
          id: 'target-1',
          tenantId: 'tenant-1',
          role: UserRole.AGENT,
          isActive: true,
        });

        await expect(
          service.update('target-1', adminActor, { password: value }),
        ).rejects.toThrow(BadRequestException);

        expect(mockPrisma.user.update).not.toHaveBeenCalled();
      },
    );

    it('UsersService.update hashes valid password and never exposes password in return value or audit logs', async () => {
      const plainSecret = 'StrongPass!99';
      mockPrisma.user.findFirst.mockResolvedValueOnce({
        id: 'target-1',
        tenantId: 'tenant-1',
        role: UserRole.AGENT,
        isActive: true,
      });
      mockPrisma.user.update.mockResolvedValueOnce({
        id: 'target-1',
        email: 'agent@company.in',
        name: 'Agent One',
        role: UserRole.AGENT,
        isActive: true,
        updatedAt: new Date(),
      });

      const result = await service.update('target-1', adminActor, {
        password: plainSecret,
      });

      expect(result).not.toHaveProperty('password');
      expect(result).not.toHaveProperty('passwordHash');
      const updateArgs = mockPrisma.user.update.mock.calls[0][0];
      expect(updateArgs.data.passwordHash).toMatch(/^\$2[aby]\$/);
      expect(updateArgs.data.passwordHash).not.toBe(plainSecret);

      const auditSerialized = JSON.stringify(mockAuditLogs.log.mock.calls[0][0]);
      expect(auditSerialized).not.toContain(plainSecret);
    });
  });
});

