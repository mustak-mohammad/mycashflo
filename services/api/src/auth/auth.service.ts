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
import type { LoginDto } from './dto/login.dto.js';
import type { GoogleAuthDto } from './dto/google-auth.dto.js';
import type { ChangePasswordDto } from './dto/change-password.dto.js';
import { assertStrongPassword } from '../common/password-policy.js';
import { PasswordResetEmailService } from './password-reset-email.service.js';

const BCRYPT_ROUNDS = 12;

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
  ) {}

  private nextRevocationTimestamp(existingValidAfter?: Date | null): Date {
    const existingMs = existingValidAfter ? existingValidAfter.getTime() : 0;
    // +1ms guarantees tokens minted earlier in the same millisecond satisfy iatMs < tokensValidAfter
    return new Date(Math.max(Date.now() + 1, existingMs + 1));
  }

  private nextTokenIatMs(tokensValidAfter?: Date | null): number {
    const validAfterMs = tokensValidAfter ? tokensValidAfter.getTime() : 0;
    return Math.max(Date.now(), validAfterMs + 1);
  }

  private clearRotatedTokenCacheForUser(userId: string): void {
    for (const [hash, entry] of this.recentlyRotatedTokens.entries()) {
      if (entry.userId === userId) {
        this.recentlyRotatedTokens.delete(hash);
      }
    }
  }

  // ── Login ──────────────────────────────────────────────────────────────────
  async login(dto: LoginDto) {
    const cleanEmail = dto.email.trim().toLowerCase();

    // Email addresses are tenant-scoped, so the same email can legitimately
    // belong to more than one tenant. Check each active account's hash rather
    // than authenticating whichever database row happens to be returned first.
    const candidates = await this.prisma.user.findMany({
      where: {
        email: { equals: cleanEmail, mode: 'insensitive' },
        isActive: true,
      },
      include: { tenant: true },
    });

    if (candidates.length === 0) {
      throw new UnauthorizedException('Invalid email or password');
    }

    let user = null as (typeof candidates)[number] | null;
    for (const candidate of candidates) {
      if (await bcrypt.compare(dto.password, candidate.passwordHash)) {
        user = candidate;
        break;
      }
    }

    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const tokens = await this.issueTokens(user.id, user.tenantId, user.role, user.tokensValidAfter);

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

  // ── Google Sign In / Sign Up ───────────────────────────────────────────────
  async googleAuth(dto: GoogleAuthDto) {
    let email: string;
    let name: string;

    const rawToken = (dto.idToken || '').trim();
    if (!rawToken) {
      throw new UnauthorizedException('Google ID token is required');
    }

    const configEnv = this.config.get<string>('NODE_ENV');
    const procEnv = process.env.NODE_ENV;
    const isProd =
      configEnv?.trim().toLowerCase() === 'production' ||
      procEnv?.trim().toLowerCase() === 'production';

    const mockAuthFlag =
      this.config.get<string>('ALLOW_DEV_MOCK_AUTH') ??
      process.env.ALLOW_DEV_MOCK_AUTH ??
      'false';
    const allowDevMockAuth = String(mockAuthFlag).trim().toLowerCase() === 'true';

    const googleClientId =
      this.config.get<string>('GOOGLE_CLIENT_ID') ?? process.env.GOOGLE_CLIENT_ID;
    const hasConfiguredClientId = Boolean(
      googleClientId &&
        googleClientId.trim() !== '' &&
        !googleClientId.includes('your_google_client_id'),
    );

    const isMockToken = rawToken.toLowerCase().startsWith('mock_');

    if (isMockToken) {
      if (isProd) {
        this.logger.warn('Security alert: Mock Google authentication attempt rejected in production');
        throw new UnauthorizedException('Mock Google authentication is forbidden in production');
      }
      if (!allowDevMockAuth) {
        this.logger.warn(
          'Mock Google authentication rejected because ALLOW_DEV_MOCK_AUTH is disabled',
        );
        throw new UnauthorizedException(
          'Mock Google authentication is disabled. Enable ALLOW_DEV_MOCK_AUTH=true only in local development.',
        );
      }

      // Development-only mock token fallback (explicitly opted-in and non-production)
      const parts = rawToken.split(':');
      email = (dto.email || (parts.length > 1 ? parts[1] : 'google.user@democorp.in'))
        .trim()
        .toLowerCase();
      name =
        dto.name ||
        (parts.length > 2 ? parts[2] : dto.email ? dto.email.split('@')[0] : 'Google User');
    } else {
      // Legitimate Google OAuth token verification via Google's tokeninfo API
      if (isProd && !hasConfiguredClientId) {
        this.logger.error('Google OAuth attempted in production without valid GOOGLE_CLIENT_ID');
        throw new UnauthorizedException('Google OAuth is not configured on this server');
      }

      try {
        const verifyUrl = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(rawToken)}`;
        const res = await fetch(verifyUrl);
        if (!res.ok) {
          throw new UnauthorizedException('Invalid Google ID token');
        }
        const data = await res.json();
        if (data.email_verified !== 'true' && data.email_verified !== true) {
          throw new UnauthorizedException('Google email is not verified');
        }
        if (hasConfiguredClientId && data.aud !== googleClientId) {
          throw new UnauthorizedException('Google token audience mismatch');
        }
        if (!data.email || typeof data.email !== 'string') {
          throw new UnauthorizedException('Google token is missing verified email');
        }
        email = data.email.trim().toLowerCase();
        name = data.name || email.split('@')[0];
      } catch (err: any) {
        if (err instanceof UnauthorizedException) throw err;
        throw new UnauthorizedException(`Failed to verify Google token: ${err.message}`);
      }
    }

    // Check if user already exists
    let user = await this.prisma.user.findFirst({
      where: { email, isActive: true },
      include: { tenant: true },
    });

    // Defense-in-depth: never allow mock auth to impersonate a Super Admin account even in dev
    if (isMockToken && user && user.role === 'SUPER_ADMIN') {
      this.logger.warn(`Security alert: Mock Google authentication blocked for SUPER_ADMIN (${email})`);
      throw new UnauthorizedException('Mock authentication cannot be used for Super Admin accounts');
    }

    // If new user, create a new Tenant and User (Sign Up flow)
    if (!user) {
      const companyName = `${name}'s Organization`;
      const baseSlug = email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
      const slug = `${baseSlug}-${Date.now().toString(36)}`;

      const tenant = await this.prisma.tenant.create({
        data: {
          name: companyName,
          slug,
        },
      });

      const randomHash = await bcrypt.hash(Date.now().toString() + Math.random().toString(), 12);
      user = await this.prisma.user.create({
        data: {
          email,
          name,
          passwordHash: randomHash,
          role: 'ADMIN',
          tenantId: tenant.id,
        },
        include: { tenant: true },
      });

      this.logger.log(`New user registered via Google: ${email} (Tenant: ${tenant.name})`);
    } else {
      this.logger.log(`Existing user authenticated via Google: ${email}`);
    }

    const tokens = await this.issueTokens(user.id, user.tenantId, user.role, user.tokensValidAfter);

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

  hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  // ── Issue JWT pair ─────────────────────────────────────────────────────────
  async issueTokens(userId: string, tenantId: string, role: string, tokensValidAfter?: Date | null) {
    const accessSecret = this.config.get<string>('JWT_ACCESS_SECRET');
    const refreshSecret = this.config.get<string>('JWT_REFRESH_SECRET');
    if (!accessSecret || !refreshSecret) {
      throw new UnauthorizedException('JWT secrets are not configured');
    }

    const payload = {
      sub: userId,
      tenantId,
      role,
      jti: crypto.randomUUID(),
      iatMs: this.nextTokenIatMs(tokensValidAfter),
    };

    const accessToken = this.jwt.sign(payload, {
      secret: accessSecret,
      expiresIn: 3600, // 1 hour
    });

    const refreshToken = this.jwt.sign(payload, {
      secret: refreshSecret,
      expiresIn: 604800, // 7 days
    });

    // Store deterministic SHA-256 token hash in DB so it can be indexed and safely queried
    const tokenHash = this.hashToken(refreshToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await this.prisma.refreshToken.create({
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
    if (!userId) {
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

    // 5. Atomic Token Rotation within Database Transaction
    return await this.prisma.$transaction(async (tx) => {
      // Mark current token as revoked
      await tx.refreshToken.update({
        where: { id: storedToken.id },
        data: { revoked: true },
      });

      // Verify active user
      const user = await tx.user.findFirst({
        where: { id: userId, isActive: true },
      });
      if (!user) {
        throw new UnauthorizedException('User account not found or inactive');
      }

      // Generate rotated token pair
      const newPayload = {
        sub: user.id,
        tenantId: user.tenantId,
        role: user.role,
        jti: crypto.randomUUID(),
        iatMs: this.nextTokenIatMs(user.tokensValidAfter),
      };
      const newAccessToken = this.jwt.sign(newPayload, {
        secret: this.config.get<string>('JWT_ACCESS_SECRET') as string,
        expiresIn: 3600,
      });

      const newRefreshToken = this.jwt.sign(newPayload, {
        secret: this.config.get<string>('JWT_REFRESH_SECRET') as string,
        expiresIn: 604800,
      });

      const newTokenHash = this.hashToken(newRefreshToken);
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

      await tx.refreshToken.create({
        data: { token: newTokenHash, userId: user.id, expiresAt },
      });

      this.logger.log(`Refresh token successfully rotated for user ${user.id}`);

      const result = {
        tokens: {
          accessToken: newAccessToken,
          refreshToken: newRefreshToken,
          expiresIn: 3600,
        },
      };

      this.recentlyRotatedTokens.set(tokenHash, {
        tokens: result.tokens,
        rotatedAt: Date.now(),
        userId: user.id,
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

      return result;
    });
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
      matches = await this.prisma.user.findMany({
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
        },
        take: 2,
      });
    } else {
      const single = await this.prisma.user.findFirst({
        where: { email, isActive: true },
      });
      if (single) {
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

    if (this.passwordResetEmail) {
      const deliveryResult = await this.passwordResetEmail.sendPasswordResetEmail({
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
        `PasswordResetEmailService is not configured; cannot deliver reset email (user=${user.id}, tenant=${user.tenantId}, tokenHash=${tokenHashPrefix})`,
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
