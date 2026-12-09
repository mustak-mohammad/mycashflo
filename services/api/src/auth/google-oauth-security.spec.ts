import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import * as crypto from 'crypto';
import { AuthService } from './auth.service.js';
import { JwtStrategy } from './jwt.strategy.js';
import { DocumentDeliveryService } from '../voice/document-delivery.service.js';
import { ResendEmailAdapter } from '../integrations/adapters/resend-email.adapter.js';
import { WhatsAppCloudAdapter } from '../integrations/adapters/whatsapp-cloud.adapter.js';
import { SmsGatewayAdapter } from '../integrations/adapters/sms-gateway.adapter.js';
import { validateEnvironment } from '../common/env.validation.js';

describe('Google OAuth & Auth Fallback Security Hardening', () => {
  let mockPrisma: any;
  let mockJwt: any;
  let envValues: Record<string, string | undefined>;
  let mockConfig: any;
  let users: any[];
  let tenants: any[];
  let storedTokens: any[];
  let originalNodeEnv: string | undefined;
  let originalAllowDevMock: string | undefined;
  let originalGoogleClientId: string | undefined;
  let originalJwtAccessSecret: string | undefined;
  let originalJwtSecret: string | undefined;
  let originalDocSecret: string | undefined;
  let originalFetch: typeof globalThis.fetch;

  const createService = () => new AuthService(mockPrisma, mockJwt, mockConfig);

  beforeEach(() => {
    originalNodeEnv = process.env.NODE_ENV;
    originalAllowDevMock = process.env.ALLOW_DEV_MOCK_AUTH;
    originalGoogleClientId = process.env.GOOGLE_CLIENT_ID;
    originalJwtAccessSecret = process.env.JWT_ACCESS_SECRET;
    originalJwtSecret = process.env.JWT_SECRET;
    originalDocSecret = process.env.DOCUMENT_DELIVERY_HMAC_SECRET;
    originalFetch = globalThis.fetch;

    delete process.env.ALLOW_DEV_MOCK_AUTH;
    delete process.env.GOOGLE_CLIENT_ID;

    tenants = [
      { id: 'tenant_001', name: 'Demo Corp', slug: 'democorp' },
    ];
    users = [
      {
        id: 'user_admin',
        email: 'admin@democorp.in',
        name: 'Priya Sharma',
        role: 'ADMIN',
        tenantId: 'tenant_001',
        isActive: true,
        tenant: tenants[0],
      },
      {
        id: 'user_superadmin',
        email: 'superadmin@mycashflo.internal',
        name: 'Platform Super Admin',
        role: 'SUPER_ADMIN',
        tenantId: 'tenant_platform',
        isActive: true,
        tenant: { id: 'tenant_platform', name: 'Platform', slug: 'platform' },
      },
    ];
    storedTokens = [];

    envValues = {
      NODE_ENV: 'development',
      JWT_ACCESS_SECRET: 'test_access_secret_key_min_16_chars',
      JWT_REFRESH_SECRET: 'test_refresh_secret_key_min_16_chars',
      GOOGLE_CLIENT_ID: 'real-client-id.apps.googleusercontent.com',
      ALLOW_DEV_MOCK_AUTH: undefined,
    };

    mockConfig = {
      get: vi.fn((key: string) => envValues[key]),
    };

    mockJwt = {
      sign: vi.fn((payload, options) => {
        const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
        const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
        const sig = crypto
          .createHmac('sha256', options.secret)
          .update(`${header}.${body}`)
          .digest('base64url');
        return `${header}.${body}.${sig}`;
      }),
      verify: vi.fn(),
    };

    mockPrisma = {
      user: {
        findFirst: vi.fn(async ({ where }) => {
          return (
            users.find(
              (u) =>
                u.email === where.email &&
                (where.isActive === undefined || u.isActive === where.isActive),
            ) || null
          );
        }),
        create: vi.fn(async ({ data }) => {
          const tenant = tenants.find((t) => t.id === data.tenantId);
          const created = {
            id: `user_${users.length + 1}`,
            isActive: true,
            ...data,
            tenant,
          };
          users.push(created);
          return created;
        }),
      },
      tenant: {
        create: vi.fn(async ({ data }) => {
          const created = { id: `tenant_${tenants.length + 1}`, ...data };
          tenants.push(created);
          return created;
        }),
      },
      refreshToken: {
        create: vi.fn(async ({ data }) => {
          storedTokens.push(data);
          return data;
        }),
      },
    };
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalAllowDevMock === undefined) delete process.env.ALLOW_DEV_MOCK_AUTH;
    else process.env.ALLOW_DEV_MOCK_AUTH = originalAllowDevMock;
    if (originalGoogleClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = originalGoogleClientId;
    if (originalJwtAccessSecret === undefined) delete process.env.JWT_ACCESS_SECRET;
    else process.env.JWT_ACCESS_SECRET = originalJwtAccessSecret;
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
    if (originalDocSecret === undefined) delete process.env.DOCUMENT_DELIVERY_HMAC_SECRET;
    else process.env.DOCUMENT_DELIVERY_HMAC_SECRET = originalDocSecret;

    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('Disabled Legacy Google OAuth Bypass Restrictions', () => {
    it('1. rejects legacy Google tokens in production without issuing JWTs or creating tenants', async () => {
      process.env.NODE_ENV = 'production';
      envValues.NODE_ENV = 'production';
      const service = createService();

      await expect(
        service.googleAuth({
          idToken: 'mock_google_token_123',
          email: 'admin@democorp.in',
        }),
      ).rejects.toThrow(UnauthorizedException);

      await expect(
        service.googleAuth({
          idToken: '  MOCK_google_token_456',
          email: 'admin@democorp.in',
        }),
      ).rejects.toThrow(UnauthorizedException);

      expect(mockJwt.sign).not.toHaveBeenCalled();
      expect(mockPrisma.tenant.create).not.toHaveBeenCalled();
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
      expect(storedTokens).toHaveLength(0);
    });

    it('2. blocks legacy Google auth even when ALLOW_DEV_MOCK_AUTH=true', async () => {
      process.env.NODE_ENV = 'production';
      process.env.ALLOW_DEV_MOCK_AUTH = 'true';
      envValues.NODE_ENV = 'production';
      envValues.ALLOW_DEV_MOCK_AUTH = 'true';

      const service = createService();

      await expect(
        service.googleAuth({
          idToken: 'mock_google_token_override_attempt',
          email: 'admin@democorp.in',
        }),
      ).rejects.toThrow(UnauthorizedException);

      expect(mockJwt.sign).not.toHaveBeenCalled();
      expect(storedTokens).toHaveLength(0);
    });

    it('3. rejects legacy Google mock tokens in non-production when disabled', async () => {
      process.env.NODE_ENV = 'development';
      envValues.NODE_ENV = 'development';
      envValues.ALLOW_DEV_MOCK_AUTH = undefined;

      const service = createService();

      await expect(
        service.googleAuth({
          idToken: 'mock_google_token_default_off',
          email: 'admin@democorp.in',
        }),
      ).rejects.toThrow(UnauthorizedException);

      expect(mockJwt.sign).not.toHaveBeenCalled();
    });

    it('4. blocks mock tokens even in local development and blocks SUPER_ADMIN impersonation', async () => {
      process.env.NODE_ENV = 'development';
      envValues.NODE_ENV = 'development';
      envValues.ALLOW_DEV_MOCK_AUTH = 'true';

      const service = createService();

      await expect(
        service.googleAuth({
          idToken: 'mock_google_token_dev',
          email: 'admin@democorp.in',
          name: 'Priya Sharma',
        }),
      ).rejects.toThrow(UnauthorizedException);

      await expect(
        service.googleAuth({
          idToken: 'mock_superadmin_attempt',
          email: 'superadmin@mycashflo.internal',
        }),
      ).rejects.toThrow(UnauthorizedException);

      expect(mockJwt.sign).not.toHaveBeenCalled();
      expect(storedTokens).toHaveLength(0);
    });
  });

  describe('Legacy Google OAuth Verification Endpoint Disabled', () => {
    it('5. rejects invalid Google ID tokens cleanly without network calls or token issuance', async () => {
      process.env.NODE_ENV = 'production';
      envValues.NODE_ENV = 'production';
      globalThis.fetch = vi.fn();

      const service = createService();
      await expect(
        service.googleAuth({ idToken: 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.invalid.sig' }),
      ).rejects.toThrow(UnauthorizedException);

      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(mockJwt.sign).not.toHaveBeenCalled();
    });

    it('6. rejects real Google ID token payloads without ever issuing tokens or auto-provisioning', async () => {
      process.env.NODE_ENV = 'production';
      envValues.NODE_ENV = 'production';
      const service = createService();

      await expect(
        service.googleAuth({ idToken: 'real.google.jwt.unverified' }),
      ).rejects.toThrow(UnauthorizedException);

      expect(mockJwt.sign).not.toHaveBeenCalled();
      expect(mockPrisma.tenant.create).not.toHaveBeenCalled();
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
    });

    it('7. refuses to auto-provision new tenants or sign in existing users via disabled /auth/google', async () => {
      process.env.NODE_ENV = 'production';
      envValues.NODE_ENV = 'production';
      const service = createService();

      await expect(
        service.googleAuth({ idToken: 'valid.google.id.token' }),
      ).rejects.toThrow(UnauthorizedException);

      await expect(
        service.googleAuth({ idToken: 'valid.google.id.token.new' }),
      ).rejects.toThrow(UnauthorizedException);

      expect(mockPrisma.tenant.create).not.toHaveBeenCalled();
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
      expect(mockJwt.sign).not.toHaveBeenCalled();
    });
  });

  describe('Other Authentication & Signature Fallbacks', () => {
    it('8. JwtStrategy refuses to initialize with fallback secret in production or non-test without JWT_ACCESS_SECRET', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.JWT_ACCESS_SECRET;
      const prodMissingConfig = {
        get: vi.fn((key: string) => (key === 'NODE_ENV' ? 'production' : undefined)),
      } as any;

      expect(() => new JwtStrategy(prodMissingConfig, mockPrisma)).toThrow(
        'JWT_ACCESS_SECRET is required and cannot use a fallback secret',
      );
    });

    it('9. DocumentDeliveryService refuses hardcoded fallback HMAC secret in production', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.DOCUMENT_DELIVERY_HMAC_SECRET;
      delete process.env.JWT_ACCESS_SECRET;
      delete process.env.JWT_SECRET;

      expect(
        () =>
          new DocumentDeliveryService(
            mockPrisma,
            {} as any,
            {} as any,
            {} as any,
          ),
      ).toThrow('DOCUMENT_DELIVERY_HMAC_SECRET or JWT_ACCESS_SECRET must be configured');
    });

    it('10. Notification/webhook adapters reject mock/sim signatures and demo secrets in production', () => {
      process.env.NODE_ENV = 'production';
      const resend = new ResendEmailAdapter();
      const whatsapp = new WhatsAppCloudAdapter();
      const sms = new SmsGatewayAdapter();

      expect(resend.verifyWebhookSignature({ type: 'email.delivered' }, 'mock_valid_signature')).toBe(false);
      expect(resend.verifyWebhookSignature({ type: 'email.delivered' }, 'sim_123')).toBe(false);

      expect(whatsapp.verifyWebhookSignature({ entry: [] }, 'mock_valid_signature')).toBe(false);
      expect(whatsapp.verifyWebhookSignature({ entry: [] }, 'sim_123')).toBe(false);
      expect(
        whatsapp.verifyWebhookChallenge('subscribe', 'mycashflo_whatsapp_verify_token', 'ch_1'),
      ).toBeNull();

      expect(sms.verifyWebhookSignature({ MessageStatus: 'delivered' }, 'mock_sms_valid_signature')).toBe(false);
      expect(sms.verifyWebhookSignature({ MessageStatus: 'delivered' }, 'sim_sms_123')).toBe(false);
    });

    it('11. validateEnvironment validates ALLOW_DEV_MOCK_AUTH boolean string format', () => {
      const base = {
        DATABASE_URL: 'postgresql://postgres:secret@localhost:5432/mycashflo',
        JWT_ACCESS_SECRET: '1234567890abcdef1234567890abcdef',
        JWT_REFRESH_SECRET: 'abcdef1234567890abcdef1234567890',
      };

      expect(() => validateEnvironment({ ...base, ALLOW_DEV_MOCK_AUTH: 'false' })).not.toThrow();
      expect(() => validateEnvironment({ ...base, ALLOW_DEV_MOCK_AUTH: 'true' })).not.toThrow();
      expect(() => validateEnvironment({ ...base, ALLOW_DEV_MOCK_AUTH: 'yes' })).toThrow(
        'ALLOW_DEV_MOCK_AUTH must be "true" or "false"',
      );
    });
  });
});

