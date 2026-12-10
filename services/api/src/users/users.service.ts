import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditLogsService } from '../audit-logs/audit-logs.service.js';
import { AuthEmailService } from '../auth/auth-email.service.js';
import { AuthService } from '../auth/auth.service.js';
import type { AuthUser } from '../auth/current-user.decorator.js';
import { CreateUserDto } from './dto/create-user.dto.js';
import { UpdateUserDto } from './dto/update-user.dto.js';
import { CreateInvitationDto, ALLOWED_INVITATION_ROLES } from './dto/create-invitation.dto.js';
import { assertStrongPassword } from '../common/password-policy.js';
import { UserRole } from '@prisma/client';

const BCRYPT_ROUNDS = 12;
const INVITATION_TTL_MS = 72 * 60 * 60 * 1000; // 72 hours

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
    @Optional() private readonly authEmail?: AuthEmailService,
    @Optional() private readonly authService?: AuthService,
  ) {}

  async findAll(user: AuthUser) {
    return this.prisma.user.findMany({
      where: { tenantId: user.tenantId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(id: string, user: AuthUser) {
    const record = await this.prisma.user.findFirst({
      where: { id, tenantId: user.tenantId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!record) {
      throw new NotFoundException('User not found in current tenant');
    }
    return record;
  }

  async create(_user: AuthUser, _dto: CreateUserDto): Promise<never> {
    throw new ForbiddenException(
      'Direct user creation is disabled. Team members must be onboarded via workspace invitations.',
    );
  }

  async update(id: string, user: AuthUser, dto: UpdateUserDto) {
    const targetUser = await this.prisma.user.findFirst({
      where: { id, tenantId: user.tenantId },
    });
    if (!targetUser) {
      throw new NotFoundException('User not found in current tenant');
    }

    // Security guard: Tenant admins cannot modify a Super Admin user
    if (targetUser.role === UserRole.SUPER_ADMIN && user.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Tenant administrators cannot modify Super Admin accounts');
    }

    // Security guard: Only Super Admin can promote to Super Admin
    if (dto.role === UserRole.SUPER_ADMIN && user.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Only a Super Admin can assign the Super Admin role');
    }

    // Safety guard: Cannot demote or deactivate the last active ADMIN in the tenant
    if (
      (dto.role && dto.role !== UserRole.ADMIN && targetUser.role === UserRole.ADMIN) ||
      (dto.isActive === false && targetUser.role === UserRole.ADMIN)
    ) {
      const activeAdminCount = await this.prisma.user.count({
        where: { tenantId: user.tenantId, role: UserRole.ADMIN, isActive: true },
      });
      if (activeAdminCount <= 1) {
        throw new BadRequestException('Cannot demote or deactivate the only active Admin in the tenant');
      }
    }

    // Safety guard: Cannot demote or deactivate the last active SUPER_ADMIN on the platform
    if (
      (dto.role && dto.role !== UserRole.SUPER_ADMIN && targetUser.role === UserRole.SUPER_ADMIN) ||
      (dto.isActive === false && targetUser.role === UserRole.SUPER_ADMIN)
    ) {
      const activeSuperAdminCount = await this.prisma.user.count({
        where: { role: UserRole.SUPER_ADMIN, isActive: true },
      });
      if (activeSuperAdminCount <= 1) {
        throw new BadRequestException(
          'Cannot demote or deactivate the only active Super Admin on the platform',
        );
      }
    }

    const data: Record<string, any> = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.role !== undefined) data.role = dto.role;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.password !== undefined) {
      assertStrongPassword(dto.password);
      data.passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);
    }

    const revokesSessions = dto.password !== undefined || dto.isActive === false;
    const reactivatesUser = dto.isActive === true;
    const requiresTransaction = revokesSessions || reactivatesUser;

    if (revokesSessions) {
      data.tokensValidAfter = AuthService.computeNextRevocationTimestamp(
        targetUser.tokensValidAfter,
      );
    }

    const userSelect = {
      id: true,
      email: true,
      name: true,
      role: true,
      isActive: true,
      updatedAt: true,
    } as const;

    const updated = requiresTransaction
      ? await this.prisma.$transaction(async (tx) => {
          // Lock order matches updateTenantStatus: Tenant (FOR SHARE) -> User -> RefreshToken
          if (reactivatesUser) {
            if (typeof tx?.$queryRaw === 'function') {
              const rows = await tx.$queryRaw<Array<{ id: string; isActive: boolean }>>`
                SELECT id, "isActive" FROM "Tenant" WHERE id = ${targetUser.tenantId} FOR SHARE
              `;
              const row = rows?.[0];
              if (!row || row.isActive === false) {
                throw new BadRequestException(
                  'Cannot activate a user while their workspace is suspended',
                );
              }
            } else if (typeof tx?.tenant?.findUnique === 'function') {
              const userTenant = await tx.tenant.findUnique({
                where: { id: targetUser.tenantId },
                select: { isActive: true },
              });
              if (userTenant && userTenant.isActive === false) {
                throw new BadRequestException(
                  'Cannot activate a user while their workspace is suspended',
                );
              }
            }
          }

          const updatedUser = await tx.user.update({
            where: { id },
            data,
            select: userSelect,
          });
          if (revokesSessions) {
            await tx.refreshToken.updateMany({
              where: { userId: id, revoked: false },
              data: { revoked: true },
            });
          }
          return updatedUser;
        })
      : await this.prisma.user.update({
          where: { id },
          data,
          select: userSelect,
        });

    if (revokesSessions) {
      if (this.authService) {
        this.authService.revokeUserSessionsInMemory(id);
      } else {
        AuthService.revokeAccessTokensForUser(id);
      }
    }

    await this.auditLogs.log({
      tenantId: user.tenantId,
      userId: user.userId,
      action: 'user.updated',
      entityType: 'User',
      entityId: updated.id,
      metadata: {
        changes: Object.keys(data).filter((k) => k !== 'passwordHash' && k !== 'tokensValidAfter'),
        newRole: updated.role,
        isActive: updated.isActive,
        sessionRevoked: revokesSessions,
      },
    });

    return updated;
  }

  async createInvitation(adminUser: AuthUser, dto: CreateInvitationDto) {
    if (adminUser.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Only Tenant Administrators (ADMIN) can send invitations');
    }

    const cleanEmail = dto.email.trim().toLowerCase();
    const cleanName = dto.name?.trim() || null;

    if (!ALLOWED_INVITATION_ROLES.includes(dto.role as (typeof ALLOWED_INVITATION_ROLES)[number])) {
      throw new BadRequestException('Invitations may only grant AGENT or MANAGER roles');
    }

    // Prevent cross-tenant or duplicate email collisions
    const existingUser = await this.prisma.user.findFirst({
      where: { email: { equals: cleanEmail, mode: 'insensitive' } },
    });
    if (existingUser) {
      throw new ConflictException(`An account with email '${cleanEmail}' already exists`);
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const tokenHashPrefix = tokenHash.substring(0, 8);
    const now = new Date();
    const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);

    const created = await this.prisma.$transaction(async (tx) => {
      if (typeof tx?.$queryRaw === 'function') {
        const tenantRows = await tx.$queryRaw<Array<{ id: string; isActive: boolean }>>`
          SELECT id, "isActive" FROM "Tenant" WHERE id = ${adminUser.tenantId} FOR SHARE
        `;
        const tenantRow = tenantRows?.[0];
        if (!tenantRow || tenantRow.isActive === false) {
          throw new ForbiddenException('Workspace account has been suspended');
        }
      } else if (typeof tx?.tenant?.findUnique === 'function') {
        const t = await tx.tenant.findUnique({
          where: { id: adminUser.tenantId },
          select: { isActive: true },
        });
        if (t && t.isActive === false) {
          throw new ForbiddenException('Workspace account has been suspended');
        }
      }

      // Supersede any existing pending invitation for the same email in this tenant
      await tx.workspaceInvitation.updateMany({
        where: {
          tenantId: adminUser.tenantId,
          email: { equals: cleanEmail, mode: 'insensitive' },
          acceptedAt: null,
          revokedAt: null,
        },
        data: { revokedAt: now },
      });

      const invitation = await tx.workspaceInvitation.create({
        data: {
          tokenHash,
          tenantId: adminUser.tenantId,
          invitedByUserId: adminUser.userId,
          email: cleanEmail,
          name: cleanName,
          role: dto.role,
          expiresAt,
        },
      });

      const [tenant, inviter] = await Promise.all([
        tx.tenant.findUnique({ where: { id: adminUser.tenantId }, select: { name: true } }),
        tx.user.findUnique({ where: { id: adminUser.userId }, select: { name: true } }),
      ]);

      return { invitation, tenantName: tenant?.name || 'myCashflo', inviterName: inviter?.name || null };
    });

    await this.auditLogs.log({
      tenantId: adminUser.tenantId,
      userId: adminUser.userId,
      action: 'user.invitation_created',
      entityType: 'WorkspaceInvitation',
      entityId: created.invitation.id,
      metadata: {
        role: created.invitation.role,
        expiresAt: created.invitation.expiresAt.toISOString(),
        tokenHashPrefix,
      },
    });

    let emailDeliverySent = false;
    let emailDeliverySimulated = true;
    if (this.authEmail) {
      const delivery = await this.authEmail.sendInvitationEmail({
        to: cleanEmail,
        recipientName: cleanName,
        companyName: created.tenantName,
        inviterName: created.inviterName,
        role: dto.role,
        invitationToken: rawToken,
        invitationId: created.invitation.id,
        tenantId: adminUser.tenantId,
        tokenHashPrefix,
      });
      emailDeliverySent = delivery.sent;
      emailDeliverySimulated = delivery.simulated;
    }

    return {
      id: created.invitation.id,
      email: created.invitation.email,
      name: created.invitation.name,
      role: created.invitation.role,
      expiresAt: created.invitation.expiresAt,
      createdAt: created.invitation.createdAt,
      status: 'PENDING' as const,
      emailDeliverySent,
      emailDeliverySimulated,
    };
  }

  async listInvitations(adminUser: AuthUser) {
    if (adminUser.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Only Tenant Administrators (ADMIN) can view invitations');
    }

    const rows = await this.prisma.workspaceInvitation.findMany({
      where: { tenantId: adminUser.tenantId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        expiresAt: true,
        acceptedAt: true,
        revokedAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    const now = Date.now();
    return rows.map((inv) => {
      let status: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED' = 'PENDING';
      if (inv.acceptedAt) status = 'ACCEPTED';
      else if (inv.revokedAt) status = 'REVOKED';
      else if (inv.expiresAt.getTime() <= now) status = 'EXPIRED';

      return { ...inv, status };
    });
  }

  async revokeInvitation(id: string, adminUser: AuthUser) {
    if (adminUser.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Only Tenant Administrators (ADMIN) can revoke invitations');
    }

    const now = new Date();
    const revoked = await this.prisma.$transaction(async (tx) => {
      // Atomic conditional CAS: only pending, unaccepted, unrevoked, unexpired invitations in the caller's tenant
      const claim = await tx.workspaceInvitation.updateMany({
        where: {
          id,
          tenantId: adminUser.tenantId,
          acceptedAt: null,
          revokedAt: null,
          expiresAt: { gt: now },
        },
        data: { revokedAt: now },
      });

      if (claim.count !== 1) {
        const existing = await tx.workspaceInvitation.findFirst({
          where: { id, tenantId: adminUser.tenantId },
        });
        if (!existing) {
          throw new NotFoundException('Invitation not found in current tenant');
        }
        if (existing.acceptedAt !== null) {
          throw new ConflictException(
            'Invitation has already been accepted and cannot be revoked',
          );
        }
        if (existing.revokedAt !== null) {
          throw new ConflictException('Invitation has already been revoked');
        }
        throw new BadRequestException('Cannot revoke an expired invitation');
      }

      const updated = await tx.workspaceInvitation.findFirst({
        where: { id, tenantId: adminUser.tenantId },
      });
      if (!updated) {
        throw new NotFoundException('Invitation not found in current tenant');
      }

      await tx.auditLog.create({
        data: {
          tenantId: adminUser.tenantId,
          userId: adminUser.userId,
          action: 'user.invitation_revoked',
          entityType: 'WorkspaceInvitation',
          entityId: updated.id,
          metadata: { role: updated.role },
        },
      });

      return updated;
    });

    return {
      id: revoked.id,
      status: 'REVOKED' as const,
      revokedAt: revoked.revokedAt,
    };
  }
}
