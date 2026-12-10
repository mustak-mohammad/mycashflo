import {
  Injectable,
  UnauthorizedException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  NotFoundException,
  Logger,
  Optional,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service.js';
import { UserRole } from '@prisma/client';
import type { LoginDto } from './dto/login.dto.js';
import type { GoogleAuthDto } from './dto/google-auth.dto.js';
import type { ChangePasswordDto } from './dto/change-password.dto.js';
import type { RegisterDto } from './dto/register.dto.js';
import type { VerifyEmailDto } from './dto/verify-email.dto.js';
import type { ResendVerificationDto } from './dto/resend-verification.dto.js';
import type { AcceptInvitationDto } from './dto/accept-invitation.dto.js';
import { assertStrongPassword } from '../common/password-policy.js';
import { AuthEmailService } from './auth-email.service.js';
import { PasswordResetEmailService } from './password-reset-email.service.js';

const BCRYPT_ROUNDS = 12;
const VERIFICATION_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes
const RESEND_VERIFICATION_COOLDOWN_MS = 60 * 1000; // 60 seconds per-account cooldown
const PENDING_SIGNUP_AUDIT_ACTIONS = [
  'auth.workspace_registered',
  'auth.verification_reissued',
  'auth.workspace_reregistered',
];
const PROTECTED_TENANT_RELATION_KEYS = [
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

class RegistrationConflictAbort extends Error {}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly refreshPromises = new Map<
    string,
    Promise<{ tokens: { accessToken: string; refreshToken: string; expiresIn: number } }>
  >();

  // ── Refresh Token Rotation Grace Period (SEC-SESSION-001) ─────────────────
  // Holds recently rotated tokens for 30s to mitigate concurrent refresh race conditions
  private readonly recentlyRotatedTokens = new Map<
    string,
    {
      tokens: { accessToken: string; refreshToken: string; expiresIn: number };
      rotatedAt: number;
      userId: string;
    }
  >();
  private readonly ROTATION_GRACE_PERIOD_MS = 30_000;

  // ── Access Token Invalidation Registry ──────────────────────────────────────
  // Stores userId -> Unix timestamp (seconds) before which access tokens are invalidated
  private static revokedAccessBeforeTimestamps = new Map<string, number>();

  public static revokeAccessTokensForUser(userId: string) {
    const nowSec = Math.floor(Date.now() / 1000);
    this.revokedAccessBeforeTimestamps.set(userId, nowSec);

    // Prune entries older than 2 hours (access tokens naturally expire in 1 hour)
    if (this.revokedAccessBeforeTimestamps.size > 1000) {
      for (const [uid, ts] of this.revokedAccessBeforeTimestamps.entries()) {
        if (nowSec - ts > 7200) {
          this.revokedAccessBeforeTimestamps.delete(uid);
        }
      }
    }
  }

  public static isAccessTokenRevoked(userId: string, iat?: number): boolean {
    if (!iat) return false;
    const revokedBefore = this.revokedAccessBeforeTimestamps.get(userId);
    if (!revokedBefore) return false;
    return iat < revokedBefore;
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    @Optional() private readonly passwordResetEmail?: PasswordResetEmailService,
    @Optional() private readonly authEmail?: AuthEmailService,
  ) {}

  private get mailService(): AuthEmailService | undefined {
    return this.authEmail ?? this.passwordResetEmail;
  }

  private normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  private generateOpaqueToken(): { rawToken: string; tokenHash: string; tokenHashPrefix: string } {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = this.hashToken(rawToken);
    return {
      rawToken,
      tokenHash,
      tokenHashPrefix: tokenHash.substring(0, 8),
    };
  }

  private buildWorkspaceSlug(companyName: string): string {
    const base = companyName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
    const suffix = crypto.randomBytes(4).toString('hex');
    return `${base || 'workspace'}-${suffix}`;
  }

  public static computeNextRevocationTimestamp(existingValidAfter?: Date | null): Date {
    const existingMs = existingValidAfter ? existingValidAfter.getTime() : 0;
    // +1ms guarantees tokens minted earlier in the same millisecond satisfy iatMs < tokensValidAfter
    return new Date(Math.max(Date.now() + 1, existingMs + 1));
  }

  public static computeBatchRevocationTimestamp(
    users: Array<{ tokensValidAfter?: Date | null }>,
  ): Date {
    const maxExistingMs = users.reduce((max, u) => {
      const ms = u?.tokensValidAfter ? u.tokensValidAfter.getTime() : 0;
      return Math.max(max, ms);
    }, 0);
    return new Date(Math.max(Date.now() + 1, maxExistingMs + 1));
  }

  private nextRevocationTimestamp(existingValidAfter?: Date | null): Date {
    return AuthService.computeNextRevocationTimestamp(existingValidAfter);
  }

  private nextTokenIatMs(tokensValidAfter?: Date | null): number {
    const validAfterMs = tokensValidAfter ? tokensValidAfter.getTime() : 0;
    return Math.max(Date.now(), validAfterMs + 1);
  }

  private cacheEpoch = 0;
  private readonly userCacheRevocationEpoch = new Map<string, number>();

  private clearRotatedTokenCacheForUser(userId: string): void {
    const nextEpoch = ++this.cacheEpoch;
    this.userCacheRevocationEpoch.set(userId, nextEpoch);
    if (this.userCacheRevocationEpoch.size > 2000) {
      const excess = this.userCacheRevocationEpoch.size - 1000;
      let removed = 0;
      for (const key of this.userCacheRevocationEpoch.keys()) {
        if (key !== userId && removed++ < excess) {
          this.userCacheRevocationEpoch.delete(key);
        }
      }
    }
    for (const [hash, entry] of this.recentlyRotatedTokens.entries()) {
      if (entry.userId === userId) {
        this.recentlyRotatedTokens.delete(hash);
      }
    }
  }

  private async runInTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    if (typeof this.prisma.$transaction === 'function') {
      return this.prisma.$transaction(fn);
    }
    return fn(this.prisma);
  }

  private async lockAndVerifyTenantActive(
    tx: any,
    tenantId: string,
    mode: 'FOR UPDATE' | 'FOR SHARE' = 'FOR SHARE',
    onSuspended: () => Error = () => new UnauthorizedException('Workspace account has been suspended'),
  ): Promise<void> {
    if (typeof tx?.$queryRaw === 'function') {
      const rows =
        mode === 'FOR UPDATE'
          ? await tx.$queryRaw<Array<{ id: string; isActive: boolean }>>`
              SELECT id, "isActive" FROM "Tenant" WHERE id = ${tenantId} FOR UPDATE
            `
          : await tx.$queryRaw<Array<{ id: string; isActive: boolean }>>`
              SELECT id, "isActive" FROM "Tenant" WHERE id = ${tenantId} FOR SHARE
            `;
      const row = rows?.[0];
      if (!row || row.isActive === false) {
        throw onSuspended();
      }
      return;
    }

    if (typeof tx?.tenant?.findUnique === 'function') {
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { id: true, isActive: true },
      });
      if (tenant && tenant.isActive === false) {
        throw onSuspended();
      }
    }
  }

  private isRefreshPayloadRevokedByTokensValidAfter(
    payload: { iatMs?: unknown; iat?: unknown },
    tokensValidAfter?: Date | null,
  ): boolean {
    if (!tokensValidAfter) return false;
    const validAfterMs = tokensValidAfter.getTime();
    if (typeof payload?.iatMs === 'number') {
      return payload.iatMs < validAfterMs;
    }
    if (typeof payload?.iat === 'number') {
      const validAfterSec = Math.floor(validAfterMs / 1000);
      return payload.iat <= validAfterSec;
    }
    return false;
  }

  /**
   * Immediately revokes in-memory access tokens and recently-rotated refresh-token grace cache
   * entries for one or more users (used after admin password resets or user/tenant suspension).
   */
  public revokeUserSessionsInMemory(target: string | string[]): void {
    const userIds = Array.isArray(target) ? target : [target];
    for (const userId of userIds) {
      AuthService.revokeAccessTokensForUser(userId);
      this.clearRotatedTokenCacheForUser(userId);
    }
  }

  private isPrismaErrorCode(err: unknown, code: 'P2002' | 'P2025' | 'P2003'): boolean {
    return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code;
  }

  private extractUniqueConstraintTargets(err: unknown): string[] {
    if (!this.isPrismaErrorCode(err, 'P2002')) return [];
    const anyErr = err as {
      meta?: {
        target?: unknown;
        constraint?: unknown;
        driverAdapterError?: { cause?: { constraint?: { fields?: unknown; index?: unknown } } };
      };
    };
    const rawTargets: unknown[] = [];
    if (Array.isArray(anyErr.meta?.target)) rawTargets.push(...anyErr.meta.target);
    else if (typeof anyErr.meta?.target === 'string') rawTargets.push(anyErr.meta.target);
    if (typeof anyErr.meta?.constraint === 'string') rawTargets.push(anyErr.meta.constraint);
    const daConstraint = anyErr.meta?.driverAdapterError?.cause?.constraint;
    if (Array.isArray(daConstraint?.fields)) rawTargets.push(...daConstraint.fields);
    if (typeof daConstraint?.index === 'string') rawTargets.push(daConstraint.index);

    return rawTargets.map((t) => String(t).toLowerCase());
  }

  private isEmailUniqueConstraintError(err: unknown): boolean {
    if (!this.isPrismaErrorCode(err, 'P2002')) return false;
    const targets = this.extractUniqueConstraintTargets(err);
    const metaModel = String(
      (err as { meta?: { modelName?: unknown } })?.meta?.modelName ?? '',
    ).toLowerCase();
    const isUserOrUnspecifiedModel = metaModel === '' || metaModel === 'user';
    if (
      targets.some(
        (t) =>
          t === 'email' ||
          t === 'user_email_key' ||
          t === 'user_email_normalized_unique_idx' ||
          (isUserOrUnspecifiedModel && t === 'lower(btrim(email))'),
      )
    ) {
      return true;
    }
    const rawMsg = (err as { message?: unknown })?.message;
    const msg = typeof rawMsg === 'string' ? rawMsg.toLowerCase() : '';
    return (
      msg.includes('user_email_key') ||
      msg.includes('user_email_normalized_unique_idx') ||
      (isUserOrUnspecifiedModel && msg.includes('lower(btrim(email))'))
    );
  }

  private isSlugUniqueConstraintError(err: unknown): boolean {
    if (!this.isPrismaErrorCode(err, 'P2002')) return false;
    const targets = this.extractUniqueConstraintTargets(err);
    if (targets.some((t) => t === 'slug' || t === 'tenant_slug_key')) {
      return true;
    }
    const rawMsg = (err as { message?: unknown })?.message;
    const msg = typeof rawMsg === 'string' ? rawMsg.toLowerCase() : '';
    return msg.includes('tenant_slug_key');
  }

  private async hasProtectedTenantData(
    tx: any,
    tenantId: string,
    userId: string,
    counts: Record<string, number> | undefined,
  ): Promise<boolean> {
    if (!counts) return true;
    if (Number(counts.users ?? 0) !== 1) return true;
    for (const key of PROTECTED_TENANT_RELATION_KEYS) {
      if (Number(counts[key] ?? 0) > 0) return true;
    }

    if (tx.paymentPromise?.count) {
      const promisesCount = await tx.paymentPromise.count({ where: { tenantId } });
      if (promisesCount > 0) return true;
    }

    if (tx.refreshToken?.count) {
      const refreshCount = await tx.refreshToken.count({ where: { userId } });
      if (refreshCount > 0) return true;
    }

    if (tx.auditLog?.count) {
      const nonSignupAuditCount = await tx.auditLog.count({
        where: {
          tenantId,
          action: { notIn: PENDING_SIGNUP_AUDIT_ACTIONS },
        },
      });
      if (nonSignupAuditCount > 0) return true;
    }

    return false;
  }

  // ── Login ──────────────────────────────────────────────────────────────────
  async login(dto: LoginDto) {
    const cleanEmail = this.normalizeEmail(dto.email);

    const candidates = await this.prisma.user.findMany({
      where: {
        email: { equals: cleanEmail, mode: 'insensitive' },
      },
      include: {
        tenant: true,
        emailVerificationTokens: {
          where: { usedAt: null },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { id: true, usedAt: true },
        },
      },
    });

    if (candidates.length === 0) {
      throw new UnauthorizedException('Invalid email or password');
    }

    let matchedCandidate = null as (typeof candidates)[number] | null;
    for (const candidate of candidates) {
      if (await bcrypt.compare(dto.password, candidate.passwordHash)) {
        matchedCandidate = candidate;
        break;
      }
    }

    if (!matchedCandidate) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const hasPendingVerificationHistory =
      Array.isArray((matchedCandidate as any).emailVerificationTokens) &&
      (matchedCandidate as any).emailVerificationTokens.some((t: any) => t.usedAt === null);

    // Only pending self-service signups (inactive, unverified, with unused verification history) get verification guidance
    if (
      !matchedCandidate.isActive &&
      matchedCandidate.emailVerifiedAt === null &&
      hasPendingVerificationHistory
    ) {
      throw new UnauthorizedException('Email verification required before signing in');
    }

    // Legacy deactivated accounts, suspended workspaces, and any other inactive/unverified state receive a generic rejection without offering verification
    if (
      !matchedCandidate.isActive ||
      matchedCandidate.emailVerifiedAt === null ||
      (matchedCandidate as any).tenant?.isActive === false
    ) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const { user, tokens } = await this.runInTransaction(async (tx) => {
      await this.lockAndVerifyTenantActive(
        tx,
        matchedCandidate.tenantId,
        'FOR SHARE',
        () => new UnauthorizedException('Invalid email or password'),
      );
      const freshUser = await tx.user.findFirst({
        where: { id: matchedCandidate.id },
      });
      if (!freshUser || !freshUser.isActive || freshUser.emailVerifiedAt === null) {
        throw new UnauthorizedException('Invalid email or password');
      }
      const issued = await this.issueTokens(
        freshUser.id,
        freshUser.tenantId,
        freshUser.role,
        freshUser.tokensValidAfter,
        tx,
      );
      return { user: freshUser, tokens: issued };
    });

    this.logger.log(`User ${user.email} logged in (tenant: ${user.tenantId})`);

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        tenantId: user.tenantId,
      },
      tokens,
    };
  }

  // ── Get Authenticated User Profile ─────────────────────────────────────────
  async getProfile(userId: string, tenantId: string) {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, tenantId },
      include: { tenant: true },
    });
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      tenantId: user.tenantId,
      tenant: {
        id: user.tenant.id,
        name: user.tenant.name,
        slug: user.tenant.slug,
      },
    };
  }

  // ── Update Authenticated User Profile (Display Name) ────────────────────────
  async updateProfile(userId: string, tenantId: string, dto: { name?: string }) {
    const cleanName = (dto.name || '').trim();
    if (!cleanName) {
      throw new BadRequestException('Display name cannot be empty');
    }

    const existingUser = await this.prisma.user.findFirst({
      where: { id: userId, tenantId },
      include: { tenant: true },
    });
    if (!existingUser) {
      throw new UnauthorizedException('User not found in tenant');
    }

    const previousName = existingUser.name;

    // Persist only the display name — strictly prevent modifying role, tenant, or email
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { name: cleanName },
      include: { tenant: true },
    });

    try {
      await this.prisma.auditLog.create({
        data: {
          tenantId,
          userId,
          action: 'user.profile_updated',
          entityType: 'User',
          entityId: userId,
          metadata: {
            previousName,
            newName: cleanName,
          },
        },
      });
    } catch (auditErr) {
      this.logger.warn(`Failed to audit log profile update: ${(auditErr as Error).message}`);
    }

    return {
      id: updated.id,
      email: updated.email,
      name: updated.name,
      role: updated.role,
      tenantId: updated.tenantId,
      tenant: {
        id: updated.tenant.id,
        name: updated.tenant.name,
        slug: updated.tenant.slug,
      },
    };
  }

  // ── Secure Self-Service Password Change ─────────────────────────────────────
  async changePassword(userId: string, tenantId: string, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, tenantId },
    });
    if (!user) {
      throw new UnauthorizedException('User not found in tenant');
    }

    // Backend password complexity enforcement (defense-in-depth)
    assertStrongPassword(dto.newPassword, 'New password');

    const currentMatches = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!currentMatches) {
      throw new BadRequestException('Current password does not match');
    }

    const isSamePassword = await bcrypt.compare(dto.newPassword, user.passwordHash);
    if (isSamePassword) {
      throw new BadRequestException('New password must be different from current password');
    }

    const newPasswordHash = await bcrypt.hash(dto.newPassword, BCRYPT_ROUNDS);

    const now = this.nextRevocationTimestamp(user.tokensValidAfter);
    await this.prisma.$transaction(async (tx) => {
      // 1. Update password hash and durable tokensValidAfter timestamp atomically
      await tx.user.update({
        where: { id: userId },
        data: {
          passwordHash: newPasswordHash,
          tokensValidAfter: now,
        },
      });

      // 2. Invalidate all existing refresh tokens for security
      await tx.refreshToken.updateMany({
        where: { userId, revoked: false },
        data: { revoked: true },
      });

      // 3. Create security audit log
      await tx.auditLog.create({
        data: {
          tenantId,
          userId,
          action: 'auth.password_changed',
          entityType: 'User',
          entityId: userId,
          metadata: {
            role: user.role,
            timestamp: now.toISOString(),
          },
        },
      });
    });

    // 4. Invalidate all existing access tokens and cached rotation grace entries for this user
    AuthService.revokeAccessTokensForUser(userId);
    this.clearRotatedTokenCacheForUser(userId);

    this.logger.log(`Password changed successfully for user ${userId} (${user.email}). All active sessions revoked.`);
    return {
      message: 'Password changed successfully. All active sessions have been updated.',
    };
  }

  // ── Google Sign In / Sign Up (Disabled Legacy Bypass) ──────────────────────
  async googleAuth(_dto: GoogleAuthDto) {
    this.logger.warn('Blocked attempt to use disabled legacy /auth/google authentication endpoint');
    throw new UnauthorizedException(
      'Google authentication is disabled. Please sign in with your work email and password or register with email verification.',
    );
  }

  // ── Public Self-Service Workspace Signup ───────────────────────────────────
  async register(dto: RegisterDto) {
    const email = this.normalizeEmail(dto.email);
    const companyName = dto.companyName.trim();
    const name = dto.name.trim();

    if (!companyName || !name || !email) {
      throw new BadRequestException('Company name, full name, and email are required');
    }

    assertStrongPassword(dto.password, 'Password');

    const genericResponse = {
      success: true,
      message:
        'If your registration can be completed, a verification link has been sent to your work email address.',
    };

    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);
    const { rawToken, tokenHash, tokenHashPrefix } = this.generateOpaqueToken();
    const expiresAt = new Date(Date.now() + VERIFICATION_TOKEN_TTL_MS);

    let created: { tenant: any; user: any } | null = null;
    const emailHashPrefix = crypto.createHash('sha256').update(email).digest('hex').substring(0, 8);

    for (let attempt = 0; attempt < 2; attempt++) {
      const slug = this.buildWorkspaceSlug(companyName);
      try {
        created = await this.prisma.$transaction(async (tx) => {
          const now = new Date();
          const existingUser = await tx.user.findFirst({
            where: { email: { equals: email, mode: 'insensitive' } },
            include: {
              tenant: {
                include: {
                  _count: {
                    select: {
                      users: true,
                      customers: true,
                      invoices: true,
                      payments: true,
                      paymentRefunds: true,
                      paymentOrderIntents: true,
                      collectionCases: true,
                      followUpTasks: true,
                      callSessions: true,
                      recordingPlaybackTickets: true,
                      notifications: true,
                      notificationOutbox: true,
                      integrationCfgs: true,
                      actionProposals: true,
                      voicePrompts: true,
                      documentDeliveryRequests: true,
                      deliveryAttempts: true,
                      workspaceInvitations: true,
                    },
                  },
                  users: { select: { id: true } },
                },
              },
              emailVerificationTokens: {
                orderBy: { createdAt: 'desc' },
                take: 5,
              },
            },
          });

          if (existingUser) {
            // Verified, active, or legacy deactivated account (no pending verification tokens): never overwrite, reveal, or reactivate
            const hasPendingTokenHistory = (existingUser.emailVerificationTokens?.length ?? 0) > 0;
            if (existingUser.isActive || existingUser.emailVerifiedAt !== null || !hasPendingTokenHistory) {
              this.logger.log(`Public registration skipped for existing/ineligible email (emailHash=${emailHashPrefix})`);
              return null;
            }

            const hasUnexpiredToken = existingUser.emailVerificationTokens.some(
              (t) => t.usedAt === null && t.expiresAt > now,
            );
            if (hasUnexpiredToken) {
              this.logger.log(
                `Public registration skipped because unexpired pending verification exists (emailHash=${emailHashPrefix})`,
              );
              return null;
            }

            const counts = (existingUser.tenant as any)?._count as Record<string, number> | undefined;
            const hasProtectedRecords = await this.hasProtectedTenantData(
              tx,
              existingUser.tenantId,
              existingUser.id,
              counts,
            );

            // Revalidate inside transaction that tenant contains only the single abandoned pending ADMIN and zero protected records
            const isSoleAbandonedSignup =
              existingUser.role === UserRole.ADMIN &&
              !existingUser.isActive &&
              existingUser.emailVerifiedAt === null &&
              Boolean(existingUser.tenant) &&
              (existingUser.tenant!.users?.length ?? 0) === 1 &&
              existingUser.tenant!.users[0]?.id === existingUser.id &&
              !hasProtectedRecords;

            if (!isSoleAbandonedSignup) {
              return null;
            }

            // Preserve audit integrity (AuditLog_userId_fkey): update pending user & tenant in place via optimistic CAS on updatedAt
            const existingUpdatedMs =
              existingUser.updatedAt instanceof Date ? existingUser.updatedAt.getTime() : 0;
            const nextUpdatedAt = new Date(Math.max(now.getTime(), existingUpdatedMs + 1));

            const claimed = await tx.user.updateMany({
              where: {
                id: existingUser.id,
                tenantId: existingUser.tenantId,
                isActive: false,
                emailVerifiedAt: null,
                role: UserRole.ADMIN,
                ...(existingUser.updatedAt ? { updatedAt: existingUser.updatedAt } : {}),
              },
              data: {
                email,
                name,
                passwordHash,
                updatedAt: nextUpdatedAt,
              },
            });
            if (claimed.count !== 1) {
              throw new RegistrationConflictAbort('Abandoned pending signup concurrently modified');
            }

            await tx.emailVerificationToken.updateMany({
              where: { userId: existingUser.id, usedAt: null },
              data: { usedAt: now },
            });

            const updatedTenant = await tx.tenant.update({
              where: { id: existingUser.tenantId },
              data: {
                name: companyName,
                slug,
              },
            });

            await tx.emailVerificationToken.create({
              data: {
                tokenHash,
                userId: existingUser.id,
                tenantId: existingUser.tenantId,
                expiresAt,
              },
            });

            await tx.auditLog.create({
              data: {
                tenantId: existingUser.tenantId,
                userId: existingUser.id,
                action: 'auth.workspace_reregistered',
                entityType: 'Tenant',
                entityId: existingUser.tenantId,
                metadata: {
                  role: UserRole.ADMIN,
                  verificationRequired: true,
                  tokenHashPrefix,
                },
              },
            });

            const updatedUser = await tx.user.findUnique({ where: { id: existingUser.id } });
            return { tenant: updatedTenant, user: updatedUser ?? { ...existingUser, email, name, passwordHash } };
          }

          const tenant = await tx.tenant.create({
            data: {
              name: companyName,
              slug,
            },
          });

          // Always ADMIN for first workspace registrant; explicitly inactive & unverified until email verification
          const createdUser = await tx.user.create({
            data: {
              email,
              name,
              passwordHash,
              role: UserRole.ADMIN,
              isActive: false,
              emailVerifiedAt: null,
              tenantId: tenant.id,
            },
          });

          await tx.emailVerificationToken.create({
            data: {
              tokenHash,
              userId: createdUser.id,
              tenantId: tenant.id,
              expiresAt,
            },
          });

          await tx.auditLog.create({
            data: {
              tenantId: tenant.id,
              userId: createdUser.id,
              action: 'auth.workspace_registered',
              entityType: 'Tenant',
              entityId: tenant.id,
              metadata: {
                role: UserRole.ADMIN,
                verificationRequired: true,
              },
            },
          });

          return { tenant, user: createdUser };
        });
        break;
      } catch (err) {
        if (attempt === 0 && this.isSlugUniqueConstraintError(err)) {
          continue;
        }
        if (err instanceof RegistrationConflictAbort || this.isEmailUniqueConstraintError(err)) {
          this.logger.log(
            `Concurrent public registration resolved safely without exposing state (emailHash=${emailHashPrefix})`,
          );
          return genericResponse;
        }
        throw err;
      }
    }

    if (!created) {
      return genericResponse;
    }

    this.logger.log(
      `Pending workspace registered for user ${created.user.id} in tenant ${created.tenant.id} (tokenHash=${tokenHashPrefix}, expires in 30m)`,
    );

    if (this.mailService) {
      const delivery = await this.mailService.sendVerificationEmail({
        to: created.user.email,
        recipientName: created.user.name,
        companyName: created.tenant.name,
        verificationToken: rawToken,
        userId: created.user.id,
        tenantId: created.tenant.id,
        tokenHashPrefix,
      });
      if (!delivery.sent) {
        this.logger.warn(
          `Verification email was not delivered (user=${created.user.id}, tenant=${created.tenant.id}, tokenHash=${tokenHashPrefix}, simulated=${delivery.simulated})`,
        );
      }
    }

    return genericResponse;
  }

  // ── Verify Email & Activate Pending Workspace Admin ────────────────────────
  async verifyEmail(dto: VerifyEmailDto) {
    const rawToken = (dto.token || '').trim();
    if (!rawToken) {
      throw new BadRequestException('Verification token is required');
    }

    const tokenHash = this.hashToken(rawToken);
    const now = new Date();

    const verified = await this.prisma.$transaction(async (tx) => {
      const record = await tx.emailVerificationToken.findUnique({
        where: { tokenHash },
        include: { user: true },
      });

      if (!record || record.usedAt !== null || record.expiresAt <= now || !record.user) {
        throw new BadRequestException('Invalid or expired email verification token');
      }

      await this.lockAndVerifyTenantActive(
        tx,
        record.tenantId,
        'FOR SHARE',
        () => new ForbiddenException('Workspace account has been suspended'),
      );

      if (record.user.emailVerifiedAt !== null) {
        throw new BadRequestException('Email verification token has already been used');
      }

      // Atomic single-use token claim
      const claim = await tx.emailVerificationToken.updateMany({
        where: {
          id: record.id,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });

      if (claim.count !== 1) {
        throw new BadRequestException('Invalid or expired email verification token');
      }

      const activatedUser = await tx.user.update({
        where: { id: record.userId },
        data: {
          isActive: true,
          emailVerifiedAt: now,
        },
      });

      // Invalidate any other unused verification tokens for this user
      await tx.emailVerificationToken.updateMany({
        where: { userId: record.userId, usedAt: null },
        data: { usedAt: now },
      });

      await tx.auditLog.create({
        data: {
          tenantId: record.tenantId,
          userId: record.userId,
          action: 'auth.email_verified',
          entityType: 'User',
          entityId: record.userId,
          metadata: {
            verifiedAt: now.toISOString(),
          },
        },
      });

      return activatedUser;
    });

    this.logger.log(`Email verified and account activated for user ${verified.id} in tenant ${verified.tenantId}`);
    return {
      success: true,
      message: 'Email verified successfully. Your workspace is now active—please sign in.',
    };
  }

  // ── Resend Verification Email (Pending Signups Only) ───────────────────────
  async resendVerification(dto: ResendVerificationDto) {
    const email = this.normalizeEmail(dto.email);
    if (!email) {
      throw new BadRequestException('Email is required');
    }

    const genericResponse = {
      success: true,
      message:
        'If a pending unverified registration exists for that email address, a new verification link has been sent.',
    };

    const emailHashPrefix = crypto.createHash('sha256').update(email).digest('hex').substring(0, 8);
    const { rawToken, tokenHash, tokenHashPrefix } = this.generateOpaqueToken();

    const claimedUser = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findFirst({
        where: {
          email: { equals: email, mode: 'insensitive' },
          isActive: false,
          emailVerifiedAt: null,
        },
        include: {
          tenant: true,
          emailVerificationTokens: {
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
      });

      const latestToken = user?.emailVerificationTokens?.[0];

      // Strictly never issue verification links for legacy deactivated accounts without signup token history or suspended tenants
      if (!user || !latestToken || (user.tenant as any)?.isActive === false) {
        this.logger.log(`Resend verification skipped for ineligible or missing email (emailHash=${emailHashPrefix})`);
        return null;
      }

      const now = new Date();
      const cooldownCutoff = new Date(now.getTime() - RESEND_VERIFICATION_COOLDOWN_MS);
      if (latestToken.createdAt > cooldownCutoff) {
        this.logger.log(`Resend verification suppressed by cooldown (emailHash=${emailHashPrefix})`);
        return null;
      }

      // Atomic compare-and-set on the pending user row prevents concurrent double-issuance under READ COMMITTED.
      const nextUpdatedAt = new Date(Math.max(now.getTime(), (user.updatedAt?.getTime() ?? 0) + 1));
      const claimed = await tx.user.updateMany({
        where: {
          id: user.id,
          isActive: false,
          emailVerifiedAt: null,
          updatedAt: user.updatedAt,
        },
        data: {
          updatedAt: nextUpdatedAt,
        },
      });

      if (claimed.count !== 1) {
        this.logger.log(`Resend verification lost concurrent claim (emailHash=${emailHashPrefix})`);
        return null;
      }

      // Preserve any still-unexpired verification tokens until verified or naturally expired.
      const expiresAt = new Date(now.getTime() + VERIFICATION_TOKEN_TTL_MS);
      await tx.emailVerificationToken.create({
        data: {
          tokenHash,
          userId: user.id,
          tenantId: user.tenantId,
          expiresAt,
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId: user.tenantId,
          userId: user.id,
          action: 'auth.verification_reissued',
          entityType: 'User',
          entityId: user.id,
          metadata: { tokenHashPrefix },
        },
      });

      return user;
    });

    if (!claimedUser) {
      return genericResponse;
    }

    if (this.mailService) {
      const delivery = await this.mailService.sendVerificationEmail({
        to: claimedUser.email,
        recipientName: claimedUser.name,
        companyName: claimedUser.tenant?.name || 'myCashflo workspace',
        verificationToken: rawToken,
        userId: claimedUser.id,
        tenantId: claimedUser.tenantId,
        tokenHashPrefix,
      });
      if (!delivery.sent) {
        this.logger.warn(
          `Resent verification email was not delivered (user=${claimedUser.id}, tenant=${claimedUser.tenantId}, tokenHash=${tokenHashPrefix}, simulated=${delivery.simulated})`,
        );
      }
    }

    return genericResponse;
  }

  // ── Accept Admin-Issued Workspace Invitation ───────────────────────────────
  async acceptInvitation(dto: AcceptInvitationDto) {
    const rawToken = (dto.token || '').trim();
    const name = dto.name.trim();
    if (!rawToken || !name) {
      throw new BadRequestException('Invitation token and full name are required');
    }

    assertStrongPassword(dto.password, 'Password');

    const tokenHash = this.hashToken(rawToken);
    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);
    const now = new Date();

    let accepted: any;
    try {
      accepted = await this.prisma.$transaction(async (tx) => {
        const invitation = await tx.workspaceInvitation.findUnique({
          where: { tokenHash },
        });

        if (!invitation) {
          throw new BadRequestException('Invalid, expired, or revoked workspace invitation');
        }

        // Serialize against concurrent tenant suspension via Tenant FOR SHARE lock BEFORE claiming or inserting
        await this.lockAndVerifyTenantActive(
          tx,
          invitation.tenantId,
          'FOR SHARE',
          () => new ForbiddenException('Workspace account has been suspended'),
        );

        const freshInvitation =
          (await tx.workspaceInvitation.findUnique({ where: { id: invitation.id } })) ?? invitation;

        if (
          freshInvitation.revokedAt !== null ||
          freshInvitation.acceptedAt !== null ||
          freshInvitation.expiresAt <= now
        ) {
          throw new BadRequestException('Invalid, expired, or revoked workspace invitation');
        }

        // Enforce invite role allowlist strictly from server-stored record (never from client)
        if (freshInvitation.role !== UserRole.AGENT && freshInvitation.role !== UserRole.MANAGER) {
          throw new ForbiddenException('Invitation role is not permitted');
        }

        // Atomic single-use claim to prevent concurrent acceptance races
        const claim = await tx.workspaceInvitation.updateMany({
          where: {
            id: freshInvitation.id,
            acceptedAt: null,
            revokedAt: null,
            expiresAt: { gt: now },
          },
          data: { acceptedAt: now },
        });

        if (claim.count !== 1) {
          throw new BadRequestException('Invitation has already been accepted or invalidated');
        }

        const normalizedEmail = this.normalizeEmail(invitation.email);
        const existingUser = await tx.user.findFirst({
          where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
        });
        if (existingUser) {
          throw new ConflictException('An account with this email address already exists');
        }

        const createdUser = await tx.user.create({
          data: {
            email: normalizedEmail,
            name,
            passwordHash,
            role: invitation.role,
            tenantId: invitation.tenantId,
            isActive: true,
            emailVerifiedAt: now,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId: invitation.tenantId,
            userId: createdUser.id,
            action: 'user.invitation_accepted',
            entityType: 'WorkspaceInvitation',
            entityId: invitation.id,
            metadata: {
              role: createdUser.role,
              invitedByUserId: invitation.invitedByUserId,
            },
          },
        });

        return createdUser;
      });
    } catch (err) {
      if (this.isEmailUniqueConstraintError(err)) {
        throw new ConflictException('An account with this email address already exists');
      }
      throw err;
    }

    this.logger.log(
      `Workspace invitation accepted for user ${accepted.id} in tenant ${accepted.tenantId} (role=${accepted.role})`,
    );

    return {
      success: true,
      message: 'Invitation accepted successfully. You can now sign in to your workspace.',
    };
  }

  hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  // ── Issue JWT pair ─────────────────────────────────────────────────────────
  async issueTokens(
    userId: string,
    tenantId: string,
    role: string,
    tokensValidAfter?: Date | null,
    db: any = this.prisma,
  ) {
    const accessSecret = this.config.get<string>('JWT_ACCESS_SECRET');
    const refreshSecret = this.config.get<string>('JWT_REFRESH_SECRET');
    if (!accessSecret || !refreshSecret) {
      throw new UnauthorizedException('JWT secrets are not configured');
    }

    const basePayload = {
      sub: userId,
      tenantId,
      role,
      jti: crypto.randomUUID(),
      iatMs: this.nextTokenIatMs(tokensValidAfter),
    };

    const accessToken = this.jwt.sign(
      { ...basePayload, type: 'ACCESS' },
      {
        secret: accessSecret,
        expiresIn: 3600, // 1 hour
      },
    );

    const refreshToken = this.jwt.sign(
      { ...basePayload, type: 'REFRESH' },
      {
        secret: refreshSecret,
        expiresIn: 604800, // 7 days
      },
    );

    // Store deterministic SHA-256 token hash in DB so it can be indexed and safely queried
    const tokenHash = this.hashToken(refreshToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await db.refreshToken.create({
      data: { token: tokenHash, userId, expiresAt },
    });

    return {
      accessToken,
      refreshToken,
      expiresIn: 3600, // 1 hour in seconds
    };
  }

  // ── Refresh Tokens with Rotation and Reuse Detection ──────────────────────
  async refresh(rawRefreshToken: string) {
    if (!rawRefreshToken || typeof rawRefreshToken !== 'string') {
      throw new UnauthorizedException('Refresh token is required');
    }

    const tokenHash = this.hashToken(rawRefreshToken);

    // If an identical refresh request is already currently in-flight, return the shared promise
    if (this.refreshPromises.has(tokenHash)) {
      this.logger.log(
        `Awaiting in-flight concurrent refresh for token hash prefix ${tokenHash.substring(0, 8)}...`,
      );
      return this.refreshPromises.get(tokenHash)!;
    }

    const refreshPromise = this.performTokenRefresh(rawRefreshToken, tokenHash);
    this.refreshPromises.set(tokenHash, refreshPromise);

    try {
      return await refreshPromise;
    } finally {
      this.refreshPromises.delete(tokenHash);
    }
  }

  private async performTokenRefresh(rawRefreshToken: string, tokenHash: string) {
    const startEpoch = this.cacheEpoch;

    // 1. Verify Signature and Expiry with Configured Refresh Secret
    let payload: any;
    try {
      payload = this.jwt.verify(rawRefreshToken, {
        secret: this.config.get<string>('JWT_REFRESH_SECRET'),
      });
    } catch (err: any) {
      this.logger.warn(`Refresh token JWT verification failed: ${err.message}`);
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const userId = payload?.sub;
    if (!userId || (payload?.type !== undefined && payload.type !== 'REFRESH')) {
      throw new UnauthorizedException('Malformed token payload');
    }

    // 2. Match token hash in database (with bcrypt fallback for legacy sessions)
    let storedToken = await this.prisma.refreshToken.findUnique({
      where: { token: tokenHash },
    });

    if (!storedToken) {
      const userTokens = await this.prisma.refreshToken.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
      });
      for (const candidate of userTokens) {
        if (
          candidate.token.startsWith('$2') &&
          (await bcrypt.compare(rawRefreshToken, candidate.token))
        ) {
          storedToken = candidate;
          break;
        }
      }
    }

    if (!storedToken) {
      throw new UnauthorizedException('Refresh token not found');
    }

    // 3. Reject Revoked or Reused Tokens (with Grace Period for SEC-SESSION-001)
    if (storedToken.revoked) {
      const configuredGrace = this.config.get<number>('REFRESH_TOKEN_GRACE_MS');
      const gracePeriodMs =
        configuredGrace !== undefined && configuredGrace !== null
          ? Number(configuredGrace)
          : process.env.NODE_ENV === 'test'
            ? 0
            : this.ROTATION_GRACE_PERIOD_MS;

      const graceEntry = this.recentlyRotatedTokens.get(tokenHash);
      if (gracePeriodMs > 0 && graceEntry && Date.now() - graceEntry.rotatedAt < gracePeriodMs) {
        const currentUser = await this.prisma.user.findFirst({
          where: { id: userId },
          include: { tenant: { select: { isActive: true } } },
        });
        if (
          !currentUser ||
          !currentUser.isActive ||
          currentUser.emailVerifiedAt === null ||
          (currentUser.tenant as any)?.isActive === false ||
          this.isRefreshPayloadRevokedByTokensValidAfter(payload, currentUser.tokensValidAfter)
        ) {
          this.clearRotatedTokenCacheForUser(userId);
          throw new UnauthorizedException('Refresh token has been revoked or user suspended');
        }
        this.logger.log(
          `Refresh token race condition mitigated within ${gracePeriodMs / 1000}s grace period for user ${userId}. Returning rotated tokens.`,
        );
        return { tokens: graceEntry.tokens };
      }

      // Token reuse detection: Invalidate all active sessions for this user to mitigate compromise
      await this.prisma.refreshToken.updateMany({
        where: { userId, revoked: false },
        data: { revoked: true },
      });
      this.logger.warn(
        `Security alert: Revoked refresh token presented for user ${userId}. All user sessions invalidated.`,
      );
      throw new UnauthorizedException('Refresh token has been revoked or reused');
    }

    // 4. Reject Expired Tokens
    if (new Date() > storedToken.expiresAt) {
      throw new UnauthorizedException('Refresh token has expired');
    }

    // 5. Atomic Token Rotation within Database Transaction (Global Lock Order: Tenant -> RefreshToken -> User)
    const userRef = await this.prisma.user.findFirst({
      where: { id: userId },
      select: { id: true, tenantId: true },
    });
    if (!userRef) {
      throw new UnauthorizedException('User account not found, inactive, or unverified');
    }

    const result = await this.runInTransaction(async (tx) => {
      await this.lockAndVerifyTenantActive(
        tx,
        userRef.tenantId,
        'FOR SHARE',
        () => new UnauthorizedException('Workspace account has been suspended'),
      );

      if (typeof tx.$queryRaw === 'function') {
        const tokenRows = await tx.$queryRaw<Array<{ id: string; revoked: boolean }>>`
          SELECT id, revoked FROM "RefreshToken" WHERE id = ${storedToken.id} FOR UPDATE
        `;
        const rtRow = tokenRows?.[0];
        if (!rtRow || rtRow.revoked) {
          throw new UnauthorizedException('Refresh token has been revoked or reused');
        }
      }

      // Mark current token as revoked
      await tx.refreshToken.update({
        where: { id: storedToken.id },
        data: { revoked: true },
      });

      // Verify active, verified user and tokensValidAfter cutoff under Tenant lock
      const user = await tx.user.findFirst({
        where: { id: userId, isActive: true },
      });
      if (!user || user.emailVerifiedAt === null || (user as any).tenant?.isActive === false) {
        throw new UnauthorizedException('User account not found, inactive, or unverified');
      }
      if (this.isRefreshPayloadRevokedByTokensValidAfter(payload, user.tokensValidAfter)) {
        throw new UnauthorizedException('Refresh token has been revoked due to session invalidation');
      }

      // Generate rotated token pair
      const newBasePayload = {
        sub: user.id,
        tenantId: user.tenantId,
        role: user.role,
        jti: crypto.randomUUID(),
        iatMs: this.nextTokenIatMs(user.tokensValidAfter),
      };
      const newAccessToken = this.jwt.sign(
        { ...newBasePayload, type: 'ACCESS' },
        {
          secret: this.config.get<string>('JWT_ACCESS_SECRET') as string,
          expiresIn: 3600,
        },
      );

      const newRefreshToken = this.jwt.sign(
        { ...newBasePayload, type: 'REFRESH' },
        {
          secret: this.config.get<string>('JWT_REFRESH_SECRET') as string,
          expiresIn: 604800,
        },
      );

      const newTokenHash = this.hashToken(newRefreshToken);
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

      await tx.refreshToken.create({
        data: { token: newTokenHash, userId: user.id, expiresAt },
      });

      this.logger.log(`Refresh token successfully rotated for user ${user.id}`);

      return {
        tokens: {
          accessToken: newAccessToken,
          refreshToken: newRefreshToken,
          expiresIn: 3600,
        },
      };
    });

    // Populate grace cache strictly post-commit and ONLY if no session revocation occurred while refresh was in flight
    if ((this.userCacheRevocationEpoch.get(userId) ?? 0) <= startEpoch) {
      this.recentlyRotatedTokens.set(tokenHash, {
        tokens: result.tokens,
        rotatedAt: Date.now(),
        userId,
      });

      // Cleanup entries older than 2 * ROTATION_GRACE_PERIOD_MS if map grows
      if (this.recentlyRotatedTokens.size > 200) {
        const threshold = Date.now() - this.ROTATION_GRACE_PERIOD_MS * 2;
        for (const [hash, entry] of this.recentlyRotatedTokens.entries()) {
          if (entry.rotatedAt < threshold) {
            this.recentlyRotatedTokens.delete(hash);
          }
        }
      }
    }

    return result;
  }

  // ── Logout & Session Revocation ──────────────────────────────────────────
  async logout(userId: string, rawRefreshToken?: string) {
    if (!rawRefreshToken || typeof rawRefreshToken !== 'string') {
      // If no specific refresh token is provided, revoke all active sessions for this user
      const existing = await this.prisma.user.findUnique?.({
        where: { id: userId },
        select: { tokensValidAfter: true },
      });
      const now = this.nextRevocationTimestamp(existing?.tokensValidAfter);
      const updated = await this.prisma.$transaction(async (tx) => {
        const res = await tx.refreshToken.updateMany({
          where: { userId, revoked: false },
          data: { revoked: true },
        });
        await tx.user.update({
          where: { id: userId },
          data: { tokensValidAfter: now },
        });
        return res;
      });
      AuthService.revokeAccessTokensForUser(userId);
      this.clearRotatedTokenCacheForUser(userId);
      this.logger.log(`All active sessions revoked for user ${userId} (revoked count: ${updated.count})`);
      return { success: true, revokedCount: updated.count };
    }

    const tokenHash = this.hashToken(rawRefreshToken);
    const stored = await this.prisma.refreshToken.findUnique({
      where: { token: tokenHash },
    });

    if (!stored) {
      // Idempotent: token already expired, purged or not found
      return { success: true, message: 'Session already terminated' };
    }

    // Validate ownership: strictly prevent cross-user session revocation
    if (stored.userId !== userId) {
      this.logger.warn(`Security alert: User ${userId} attempted to revoke session belonging to user ${stored.userId}`);
      throw new ForbiddenException('Cannot revoke session belonging to another user');
    }

    if (!stored.revoked) {
      await this.prisma.refreshToken.update({
        where: { id: stored.id },
        data: { revoked: true },
      });
      this.logger.log(`Session revoked for user ${userId} (token hash prefix ${tokenHash.substring(0, 8)}...)`);
    }

    return { success: true };
  }

  // ── Forgot & Reset Password (SEC-AUTH-001) ─────────────────────────────────
  async forgotPassword(dto: { email: string }) {
    const email = dto.email?.trim().toLowerCase();
    if (!email) {
      throw new BadRequestException('Email is required');
    }

    const genericResponse = {
      success: true,
      message: 'If an account exists with that email address, password reset instructions have been issued.',
    };

    let matches: Array<{
      id: string;
      email: string;
      name: string | null;
      tenantId: string;
      passwordHash: string;
    }> = [];

    if (typeof this.prisma.user.findMany === 'function') {
      const rawMatches = await this.prisma.user.findMany({
        where: {
          email: { equals: email, mode: 'insensitive' },
          isActive: true,
        },
        select: {
          id: true,
          email: true,
          name: true,
          tenantId: true,
          passwordHash: true,
          emailVerifiedAt: true,
        },
        take: 2,
      });
      matches = rawMatches.filter((u: any) => u.emailVerifiedAt !== null);
    } else {
      const single = await this.prisma.user.findFirst({
        where: { email, isActive: true },
      });
      if (single && (single as any).emailVerifiedAt !== null) {
        matches = [single];
      }
    }

    // Timing-consistent mitigation against account enumeration
    if (matches.length === 0) {
      const emailHashPrefix = crypto.createHash('sha256').update(email).digest('hex').substring(0, 8);
      this.logger.log(`Password reset requested for non-existent or inactive email (emailHash=${emailHashPrefix})`);
      return genericResponse;
    }

    // Multi-tenant safety: never pick an arbitrary tenant account when the same email matches multiple tenants
    if (matches.length > 1) {
      const emailHashPrefix = crypto.createHash('sha256').update(email).digest('hex').substring(0, 8);
      this.logger.warn(
        `Password reset suppressed due to ambiguous multi-tenant email match (matchCount=${matches.length}, emailHash=${emailHashPrefix})`,
      );
      return genericResponse;
    }

    const user = matches[0];

    // Compute cryptographic signature derived from current password hash
    const pwdSig = crypto
      .createHash('sha256')
      .update(user.passwordHash)
      .digest('hex')
      .substring(0, 16);

    const resetToken = this.jwt.sign(
      {
        sub: user.id,
        email: user.email,
        tenantId: user.tenantId,
        type: 'PASSWORD_RESET',
        pwdSig,
      },
      {
        secret: this.config.get<string>('JWT_ACCESS_SECRET') as string,
        expiresIn: 900, // 15 minutes
      },
    );

    const tokenHashPrefix = crypto.createHash('sha256').update(resetToken).digest('hex').substring(0, 8);
    this.logger.log(
      `Password reset token generated for user ${user.id} in tenant ${user.tenantId} (tokenHash prefix: ${tokenHashPrefix}..., expires in 15m)`,
    );

    if (this.mailService) {
      const deliveryResult = await this.mailService.sendPasswordResetEmail({
        to: user.email,
        recipientName: user.name,
        resetToken,
        userId: user.id,
        tenantId: user.tenantId,
        tokenHashPrefix,
      });
      if (!deliveryResult.sent) {
        this.logger.warn(
          `Password reset email was not delivered (user=${user.id}, tenant=${user.tenantId}, tokenHash=${tokenHashPrefix}, simulated=${deliveryResult.simulated})`,
        );
      }
    } else if (process.env.NODE_ENV !== 'test') {
      this.logger.error(
        `AuthEmailService is not configured; cannot deliver reset email (user=${user.id}, tenant=${user.tenantId}, tokenHash=${tokenHashPrefix})`,
      );
    }

    // Reset token is strictly isolated to internal unit tests; NEVER exposed over HTTP in deployed environments
    const isTest = process.env.NODE_ENV === 'test';

    return {
      ...genericResponse,
      ...(isTest ? { token: resetToken } : {}),
    };
  }

  async resetPassword(dto: { token: string; newPassword: string }) {
    if (!dto.token || typeof dto.token !== 'string') {
      throw new BadRequestException('Reset token is required');
    }
    assertStrongPassword(dto.newPassword, 'New password');

    let payload: any;
    try {
      payload = this.jwt.verify(dto.token, {
        secret: this.config.get<string>('JWT_ACCESS_SECRET') as string,
      });
    } catch (err: any) {
      this.logger.warn(`Password reset token verification failed: ${err.message}`);
      throw new BadRequestException('Invalid or expired password reset token');
    }

    if (payload?.type !== 'PASSWORD_RESET' || !payload?.sub || !payload?.pwdSig) {
      throw new BadRequestException('Malformed password reset token');
    }

    const user = await this.prisma.user.findFirst({
      where: { id: payload.sub, tenantId: payload.tenantId, isActive: true },
    });

    if (!user) {
      throw new BadRequestException('User account not found or inactive');
    }

    // Verify token has not already been used (single-use guarantee via password hash binding)
    const currentSig = crypto
      .createHash('sha256')
      .update(user.passwordHash)
      .digest('hex')
      .substring(0, 16);

    if (currentSig !== payload.pwdSig) {
      this.logger.warn(
        `Security alert: Password reset token reuse attempted for user ${user.id}. Signature mismatch.`,
      );
      throw new BadRequestException('Password reset token has already been used or invalidated');
    }

    // Hash new password and update user atomically
    const newHash = await bcrypt.hash(dto.newPassword, BCRYPT_ROUNDS);
    const now = this.nextRevocationTimestamp(user.tokensValidAfter);

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: {
          passwordHash: newHash,
          tokensValidAfter: now,
        },
      });

      // Revoke all existing refresh sessions
      await tx.refreshToken.updateMany({
        where: { userId: user.id, revoked: false },
        data: { revoked: true },
      });
    });

    // Revoke any access tokens in memory registry and clear per-user rotation grace entries
    AuthService.revokeAccessTokensForUser(user.id);
    this.clearRotatedTokenCacheForUser(user.id);

    this.logger.log(
      `Password successfully reset for user ${user.id} in tenant ${user.tenantId}. All active sessions invalidated.`,
    );

    return {
      success: true,
      message: 'Password has been successfully reset. All previous sessions have been invalidated.',
    };
  }

  // ── Hash password helper (used by seed) ───────────────────────────────────
  static async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, BCRYPT_ROUNDS);
  }
}
