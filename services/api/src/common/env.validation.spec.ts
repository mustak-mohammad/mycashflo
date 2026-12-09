import { describe, it, expect } from 'vitest';
import { validateEnvironment } from './env.validation.js';

describe('validateEnvironment - Startup Environment Validation', () => {
  const validConfig = {
    DATABASE_URL: 'postgresql://postgres:secretpassword@localhost:5432/mycashflo?schema=public',
    JWT_ACCESS_SECRET: 'super_secret_access_token_key_123456',
    JWT_REFRESH_SECRET: 'super_secret_refresh_token_key_123456',
    PORT: '3000',
    WEB_ORIGIN: 'http://localhost:5173',
  };

  it('should pass with fully valid environment configuration', () => {
    const validated = validateEnvironment(validConfig);
    expect(validated.DATABASE_URL).toBe(validConfig.DATABASE_URL);
    expect(validated.JWT_ACCESS_SECRET).toBe(validConfig.JWT_ACCESS_SECRET);
    expect(validated.JWT_REFRESH_SECRET).toBe(validConfig.JWT_REFRESH_SECRET);
  });

  it('should fail when DATABASE_URL is missing', () => {
    const invalidConfig = { ...validConfig, DATABASE_URL: '' };
    expect(() => validateEnvironment(invalidConfig)).toThrow(
      'DATABASE_URL is required (must be a valid PostgreSQL connection string)',
    );
  });

  it('should fail when DATABASE_URL has invalid protocol', () => {
    const invalidConfig = { ...validConfig, DATABASE_URL: 'mysql://root:pwd@localhost/db' };
    expect(() => validateEnvironment(invalidConfig)).toThrow(
      'DATABASE_URL must be a valid PostgreSQL connection URI',
    );
  });

  it('should allow DIRECT_DATABASE_URL to be omitted at runtime', () => {
    const validated = validateEnvironment(validConfig);
    expect(validated.DIRECT_DATABASE_URL).toBeUndefined();
  });

  it('should accept valid DIRECT_DATABASE_URL when supplied', () => {
    const directUrl = 'postgres://user:pass@ep-direct.aws.neon.tech/mycashflo?sslmode=require';
    const validated = validateEnvironment({ ...validConfig, DIRECT_DATABASE_URL: directUrl });
    expect(validated.DIRECT_DATABASE_URL).toBe(directUrl);
  });

  it('should fail when DIRECT_DATABASE_URL has invalid protocol without leaking secret', () => {
    const badDirect = 'mysql://root:DIRECT_SECRET_PW@localhost/db';
    try {
      validateEnvironment({ ...validConfig, DIRECT_DATABASE_URL: badDirect });
      expect.fail('Should have thrown EnvironmentValidationError');
    } catch (err: any) {
      expect(err.message).toContain(
        'DIRECT_DATABASE_URL must be a valid PostgreSQL connection URI starting with postgresql:// or postgres://',
      );
      expect(err.message).not.toContain('DIRECT_SECRET_PW');
    }
  });

  it('should fail when JWT_ACCESS_SECRET is missing or too short', () => {
    const invalidConfig = { ...validConfig, JWT_ACCESS_SECRET: 'short' };
    expect(() => validateEnvironment(invalidConfig)).toThrow(
      'JWT_ACCESS_SECRET must be at least 16 characters for cryptographic safety',
    );
  });

  it('should fail when JWT_REFRESH_SECRET is missing', () => {
    const invalidConfig = { ...validConfig, JWT_REFRESH_SECRET: undefined };
    expect(() => validateEnvironment(invalidConfig)).toThrow(
      'JWT_REFRESH_SECRET is required',
    );
  });

  it('should fail when PORT is not a valid number', () => {
    const invalidConfig = { ...validConfig, PORT: 'abc' };
    expect(() => validateEnvironment(invalidConfig)).toThrow(
      'PORT must be a valid integer between 1 and 65535',
    );
  });

  it('should validate valid email configuration', () => {
    const configWithEmail = {
      ...validConfig,
      RESEND_API_KEY: 're_1234567890abcdef',
      EMAIL_FROM: 'myCashflo <billing@mycashflo.in>',
      EMAIL_TEST_RECIPIENT: 'test@mycashflo.internal',
      EMAIL_DELIVERY_ENABLED: 'true',
    };
    const validated = validateEnvironment(configWithEmail);
    expect(validated.RESEND_API_KEY).toBe('re_1234567890abcdef');
    expect(validated.EMAIL_FROM).toBe('myCashflo <billing@mycashflo.in>');
  });

  it('should fail when RESEND_API_KEY format is invalid', () => {
    const invalidConfig = { ...validConfig, RESEND_API_KEY: 'invalid_key_format' };
    expect(() => validateEnvironment(invalidConfig)).toThrow(
      'RESEND_API_KEY must be a valid Resend API key starting with re_',
    );
  });

  it('should fail when EMAIL_FROM does not contain @', () => {
    const invalidConfig = { ...validConfig, EMAIL_FROM: 'Invalid From Address' };
    expect(() => validateEnvironment(invalidConfig)).toThrow(
      'EMAIL_FROM must be a valid email address',
    );
  });

  it('should fail when EMAIL_TEST_RECIPIENT does not contain @', () => {
    const invalidConfig = { ...validConfig, EMAIL_TEST_RECIPIENT: 'invalid_test_recipient' };
    expect(() => validateEnvironment(invalidConfig)).toThrow(
      'EMAIL_TEST_RECIPIENT must be a valid email address',
    );
  });

  it('should NEVER leak secret values in the error message', () => {
    const configWithSecrets = {
      DATABASE_URL: 'mysql://root:SUPER_SECRET_DB_PASSWORD@localhost/db',
      JWT_ACCESS_SECRET: 'short_secret',
      JWT_REFRESH_SECRET: '',
      RESEND_API_KEY: 'not_a_valid_prefix_SUPER_SECRET_RESEND_KEY',
    };
    try {
      validateEnvironment(configWithSecrets);
      expect.fail('Should have thrown EnvironmentValidationError');
    } catch (err: any) {
      expect(err.message).not.toContain('SUPER_SECRET_DB_PASSWORD');
      expect(err.message).not.toContain('short_secret');
      expect(err.message).not.toContain('SUPER_SECRET_RESEND_KEY');
      expect(err.message).toContain('DATABASE_URL');
      expect(err.message).toContain('JWT_ACCESS_SECRET');
      expect(err.message).toContain('JWT_REFRESH_SECRET');
      expect(err.message).toContain('RESEND_API_KEY');
    }
  });

  it('should accept valid AUTOMATED_REMINDERS_ENABLED flag', () => {
    const configTrue = { ...validConfig, AUTOMATED_REMINDERS_ENABLED: 'true' };
    const configFalse = { ...validConfig, AUTOMATED_REMINDERS_ENABLED: 'false' };
    expect(validateEnvironment(configTrue).AUTOMATED_REMINDERS_ENABLED).toBe('true');
    expect(validateEnvironment(configFalse).AUTOMATED_REMINDERS_ENABLED).toBe('false');
  });

  it('should fail when AUTOMATED_REMINDERS_ENABLED is not boolean string', () => {
    const invalidConfig = { ...validConfig, AUTOMATED_REMINDERS_ENABLED: 'yes' };
    expect(() => validateEnvironment(invalidConfig)).toThrow(
      'AUTOMATED_REMINDERS_ENABLED must be "true" or "false"',
    );
  });

  it('should accept valid REMINDERS_TEST_MODE flag', () => {
    const configTrue = { ...validConfig, REMINDERS_TEST_MODE: 'true' };
    const configFalse = { ...validConfig, REMINDERS_TEST_MODE: 'false' };
    expect(validateEnvironment(configTrue).REMINDERS_TEST_MODE).toBe('true');
    expect(validateEnvironment(configFalse).REMINDERS_TEST_MODE).toBe('false');
  });

  it('should fail when REMINDERS_TEST_MODE is not boolean string', () => {
    const invalidConfig = { ...validConfig, REMINDERS_TEST_MODE: 'invalid' };
    expect(() => validateEnvironment(invalidConfig)).toThrow(
      'REMINDERS_TEST_MODE must be "true" or "false"',
    );
  });

  it('should validate WHATSAPP_TEST_RECIPIENT format', () => {
    const configValid = { ...validConfig, WHATSAPP_TEST_RECIPIENT: '919618954429' };
    expect(validateEnvironment(configValid).WHATSAPP_TEST_RECIPIENT).toBe('919618954429');

    const configInvalid = { ...validConfig, WHATSAPP_TEST_RECIPIENT: '123' };
    expect(() => validateEnvironment(configInvalid)).toThrow(
      'WHATSAPP_TEST_RECIPIENT must be a valid phone number (at least 8 digits)',
    );
  });

  it('should validate LIVEKIT_URL scheme', () => {
    const configValid = { ...validConfig, LIVEKIT_URL: 'wss://my-project.livekit.cloud' };
    expect(validateEnvironment(configValid).LIVEKIT_URL).toBe('wss://my-project.livekit.cloud');

    const configInvalid = { ...validConfig, LIVEKIT_URL: 'ftp://my-project.livekit.cloud' };
    expect(() => validateEnvironment(configInvalid)).toThrow(
      'LIVEKIT_URL must start with wss://, ws://, https://, or http://',
    );
  });

  it('should validate SIP_OUTBOUND_CALLER_ID format', () => {
    const configValid = { ...validConfig, SIP_OUTBOUND_CALLER_ID: '+919876543210' };
    expect(validateEnvironment(configValid).SIP_OUTBOUND_CALLER_ID).toBe('+919876543210');

    const configInvalid = { ...validConfig, SIP_OUTBOUND_CALLER_ID: '9876543210' };
    expect(() => validateEnvironment(configInvalid)).toThrow(
      'SIP_OUTBOUND_CALLER_ID must be a valid E.164 phone number starting with +',
    );
  });

  it('should validate optional TRUST_RAILWAY_X_REAL_IP flag', () => {
    expect(validateEnvironment({ ...validConfig, TRUST_RAILWAY_X_REAL_IP: 'true' }).TRUST_RAILWAY_X_REAL_IP).toBe('true');
    expect(validateEnvironment({ ...validConfig, TRUST_RAILWAY_X_REAL_IP: 'false' }).TRUST_RAILWAY_X_REAL_IP).toBe('false');
    expect(() =>
      validateEnvironment({ ...validConfig, TRUST_RAILWAY_X_REAL_IP: '1' }),
    ).toThrow('TRUST_RAILWAY_X_REAL_IP must be "true" or "false"');
  });

  describe('Production Auth Email Configuration Validation', () => {
    const prodBase = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pass@host/db?sslmode=require',
      JWT_ACCESS_SECRET: 'prod_access_secret_at_least_16_chars',
      JWT_REFRESH_SECRET: 'prod_refresh_secret_at_least_16_chars',
      INTEGRATION_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      WEB_ORIGIN: 'https://app.mycashflo.com',
    };

    it('defaults both auth flags to disabled and does not require Resend when both are disabled', () => {
      expect(() => validateEnvironment({ ...prodBase })).not.toThrow();
      expect(() =>
        validateEnvironment({
          ...prodBase,
          AUTH_EMAIL_DELIVERY_ENABLED: 'false',
          PASSWORD_RESET_EMAIL_ENABLED: 'false',
        }),
      ).not.toThrow();
    });

    it('rejects invalid AUTH_EMAIL_DELIVERY_ENABLED and PASSWORD_RESET_EMAIL_ENABLED values', () => {
      expect(() =>
        validateEnvironment({ ...prodBase, AUTH_EMAIL_DELIVERY_ENABLED: 'yes' }),
      ).toThrow('AUTH_EMAIL_DELIVERY_ENABLED must be "true" or "false"');

      expect(() =>
        validateEnvironment({ ...prodBase, PASSWORD_RESET_EMAIL_ENABLED: '1' }),
      ).toThrow('PASSWORD_RESET_EMAIL_ENABLED must be "true" or "false"');
    });

    it('requires RESEND_API_KEY, EMAIL_FROM, and HTTPS FRONTEND_URL when AUTH_EMAIL_DELIVERY_ENABLED=true in production', () => {
      // Missing EMAIL_FROM fails even if PASSWORD_RESET_EMAIL_FROM is set (no cross-contamination)
      expect(() =>
        validateEnvironment({
          ...prodBase,
          AUTH_EMAIL_DELIVERY_ENABLED: 'true',
          RESEND_API_KEY: 're_live_example_1234567890',
          FRONTEND_URL: 'https://app.mycashflo.com/',
          PASSWORD_RESET_EMAIL_FROM: 'Security <security@mycashflo.com>',
        }),
      ).toThrow(/EMAIL_FROM must be configured/);

      // Succeeds when valid live key, verified EMAIL_FROM, and HTTPS FRONTEND_URL are set (reset stays false)
      expect(() =>
        validateEnvironment({
          ...prodBase,
          AUTH_EMAIL_DELIVERY_ENABLED: 'true',
          RESEND_API_KEY: 're_live_example_1234567890',
          EMAIL_FROM: 'myCashflo <no-reply@mycashflo.com>',
          FRONTEND_URL: 'https://app.mycashflo.com/',
        }),
      ).not.toThrow();
    });

    it('requires PASSWORD_RESET_EMAIL_FROM or fallback EMAIL_FROM when PASSWORD_RESET_EMAIL_ENABLED=true in production', () => {
      expect(() =>
        validateEnvironment({
          ...prodBase,
          PASSWORD_RESET_EMAIL_ENABLED: 'true',
          RESEND_API_KEY: 're_live_example_1234567890',
          FRONTEND_URL: 'https://app.mycashflo.com',
        }),
      ).toThrow(/PASSWORD_RESET_EMAIL_FROM or fallback EMAIL_FROM/);

      // Fails if explicit PASSWORD_RESET_EMAIL_FROM override is invalid even if EMAIL_FROM is valid
      expect(() =>
        validateEnvironment({
          ...prodBase,
          PASSWORD_RESET_EMAIL_ENABLED: 'true',
          RESEND_API_KEY: 're_live_example_1234567890',
          FRONTEND_URL: 'https://app.mycashflo.com',
          EMAIL_FROM: 'myCashflo <no-reply@mycashflo.com>',
          PASSWORD_RESET_EMAIL_FROM: 'bad-sender-format',
        }),
      ).toThrow(/PASSWORD_RESET_EMAIL_FROM/);

      // Fallback to verified EMAIL_FROM succeeds
      expect(() =>
        validateEnvironment({
          ...prodBase,
          PASSWORD_RESET_EMAIL_ENABLED: 'true',
          RESEND_API_KEY: 're_live_example_1234567890',
          FRONTEND_URL: 'https://app.mycashflo.com',
          EMAIL_FROM: 'myCashflo <no-reply@mycashflo.com>',
        }),
      ).not.toThrow();
    });

    it('rejects mock/sim/placeholder RESEND_API_KEY in production without leaking secret values and keeps parity for EMAIL_DELIVERY_ENABLED', () => {
      const secretVal = 'mock_super_secret_key_999';
      for (const badKey of [
        secretVal,
        'sim_secret_key_999',
        're_your_resend_api_key',
        're_placeholder_key_1234',
        're_mock_key_123456',
      ]) {
        try {
          validateEnvironment({
            ...prodBase,
            AUTH_EMAIL_DELIVERY_ENABLED: 'true',
            RESEND_API_KEY: badKey,
            EMAIL_FROM: 'myCashflo <no-reply@mycashflo.com>',
            FRONTEND_URL: 'https://app.mycashflo.com',
          });
          expect.fail(`Expected validateEnvironment to fail for ${badKey}`);
        } catch (err: any) {
          expect(err.message).toContain('RESEND_API_KEY');
          expect(err.message).not.toContain(badKey);
        }
      }

      // Same live-key requirement applies to EMAIL_DELIVERY_ENABLED=true in production
      expect(() =>
        validateEnvironment({
          ...prodBase,
          EMAIL_DELIVERY_ENABLED: 'true',
          RESEND_API_KEY: 're_your_resend_api_key',
        }),
      ).toThrow(/RESEND_API_KEY/);

      // A genuine random live re_ key that happens to contain "mock" in its body must NOT be rejected
      expect(() =>
        validateEnvironment({
          ...prodBase,
          AUTH_EMAIL_DELIVERY_ENABLED: 'true',
          RESEND_API_KEY: 're_9aMockXyZ1234567890',
          EMAIL_FROM: 'myCashflo <no-reply@mycashflo.com>',
          FRONTEND_URL: 'https://app.mycashflo.com',
        }),
      ).not.toThrow();

      // Placeholder key does NOT block startup when all email delivery features are disabled
      expect(() =>
        validateEnvironment({
          ...prodBase,
          RESEND_API_KEY: 're_your_resend_api_key',
        }),
      ).not.toThrow();
    });

    it('blocks non-empty EMAIL_TEST_RECIPIENT in production even if REMINDERS_TEST_MODE=true while treating whitespace-only as unset and keeping reminder-only test mode working', () => {
      const enabledSignupProd = {
        ...prodBase,
        AUTH_EMAIL_DELIVERY_ENABLED: 'true',
        RESEND_API_KEY: 're_live_example_1234567890',
        EMAIL_FROM: 'myCashflo <no-reply@mycashflo.com>',
        FRONTEND_URL: 'https://app.mycashflo.com',
      };
      const enabledResetProd = {
        ...prodBase,
        PASSWORD_RESET_EMAIL_ENABLED: 'true',
        RESEND_API_KEY: 're_live_example_1234567890',
        EMAIL_FROM: 'myCashflo <no-reply@mycashflo.com>',
        FRONTEND_URL: 'https://app.mycashflo.com',
      };

      // 1. Both auth flags false, test recipient set, REMINDERS_TEST_MODE=true -> requires live RESEND_API_KEY and passes when valid
      expect(() =>
        validateEnvironment({
          ...prodBase,
          EMAIL_DELIVERY_ENABLED: 'false',
          AUTH_EMAIL_DELIVERY_ENABLED: 'false',
          PASSWORD_RESET_EMAIL_ENABLED: 'false',
          EMAIL_TEST_RECIPIENT: 'delivered@resend.dev',
          REMINDERS_TEST_MODE: 'true',
        }),
      ).toThrow(/RESEND_API_KEY is required/);

      expect(() =>
        validateEnvironment({
          ...prodBase,
          EMAIL_DELIVERY_ENABLED: 'false',
          AUTH_EMAIL_DELIVERY_ENABLED: 'false',
          PASSWORD_RESET_EMAIL_ENABLED: 'false',
          RESEND_API_KEY: 're_placeholder_key_1234',
          EMAIL_TEST_RECIPIENT: 'delivered@resend.dev',
          REMINDERS_TEST_MODE: 'true',
        }),
      ).toThrow(/RESEND_API_KEY is required/);

      expect(() =>
        validateEnvironment({
          ...prodBase,
          EMAIL_DELIVERY_ENABLED: 'false',
          AUTH_EMAIL_DELIVERY_ENABLED: 'false',
          PASSWORD_RESET_EMAIL_ENABLED: 'false',
          RESEND_API_KEY: 're_live_example_1234567890',
          EMAIL_TEST_RECIPIENT: 'delivered@resend.dev',
          REMINDERS_TEST_MODE: 'true',
        }),
      ).not.toThrow();

      // 2. Auth delivery enabled, test recipient set, REMINDERS_TEST_MODE=false -> rejects
      expect(() =>
        validateEnvironment({
          ...enabledSignupProd,
          EMAIL_TEST_RECIPIENT: 'delivered@resend.dev',
          REMINDERS_TEST_MODE: 'false',
        }),
      ).toThrow(/EMAIL_TEST_RECIPIENT must be unset in production/);

      // 3. Auth delivery enabled (signup or password reset), test recipient set, REMINDERS_TEST_MODE=true -> MUST STILL reject
      expect(() =>
        validateEnvironment({
          ...enabledSignupProd,
          EMAIL_TEST_RECIPIENT: 'delivered@resend.dev',
          REMINDERS_TEST_MODE: 'true',
        }),
      ).toThrow(/EMAIL_TEST_RECIPIENT must be unset in production/);
      expect(() =>
        validateEnvironment({
          ...enabledResetProd,
          EMAIL_TEST_RECIPIENT: 'delivered@resend.dev',
          REMINDERS_TEST_MODE: 'true',
        }),
      ).toThrow(/EMAIL_TEST_RECIPIENT must be unset in production/);

      // 4. Auth delivery enabled, whitespace-only test recipient -> behaves as unset
      expect(() =>
        validateEnvironment({ ...enabledSignupProd, EMAIL_TEST_RECIPIENT: '   ' }),
      ).not.toThrow();

      // Non-production preserves test recipient cleanly
      expect(() =>
        validateEnvironment({
          ...validConfig,
          NODE_ENV: 'development',
          AUTH_EMAIL_DELIVERY_ENABLED: 'true',
          EMAIL_TEST_RECIPIENT: 'delivered@resend.dev',
        }),
      ).not.toThrow();
    });

    it('validates FRONTEND_URL rules in production (rejects IPv4/IPv6 literals and non-root paths) and supports localhost/IPs in non-production', () => {
      const enabledProd = {
        ...prodBase,
        AUTH_EMAIL_DELIVERY_ENABLED: 'true',
        RESEND_API_KEY: 're_live_example_1234567890',
        EMAIL_FROM: 'myCashflo <no-reply@mycashflo.com>',
      };

      // Root URL and trailing slash accepted and normalized
      expect(() =>
        validateEnvironment({ ...enabledProd, FRONTEND_URL: 'https://app.mycashflo.com' }),
      ).not.toThrow();
      expect(() =>
        validateEnvironment({ ...enabledProd, FRONTEND_URL: 'https://app.mycashflo.com/' }),
      ).not.toThrow();

      expect(() =>
        validateEnvironment({ ...enabledProd, FRONTEND_URL: 'http://app.mycashflo.com' }),
      ).toThrow('FRONTEND_URL must use https:// in production');

      for (const badHostUrl of [
        'https://localhost:5173',
        'https://127.0.0.1',
        'https://127.0.0.2',
        'https://10.0.0.1',
        'https://169.254.169.254',
        'https://192.0.2.10',
        'https://[::1]',
        'https://[2001:db8::1]',
      ]) {
        expect(() =>
          validateEnvironment({ ...enabledProd, FRONTEND_URL: badHostUrl }),
        ).toThrow('FRONTEND_URL must have a valid public hostname in production');
      }

      for (const nonRootPathUrl of [
        'https://app.mycashflo.com/v1',
        'https://app.mycashflo.com/subpath/',
      ]) {
        expect(() =>
          validateEnvironment({ ...enabledProd, FRONTEND_URL: nonRootPathUrl }),
        ).toThrow('FRONTEND_URL must not contain a non-root path in production');
      }

      expect(() =>
        validateEnvironment({ ...enabledProd, FRONTEND_URL: 'not-a-url' }),
      ).toThrow('FRONTEND_URL must be a valid URL');

      expect(() =>
        validateEnvironment({ ...enabledProd, FRONTEND_URL: 'https://user:pass@app.mycashflo.com' }),
      ).toThrow('FRONTEND_URL must not contain credentials, query strings, or hash fragments');

      expect(() =>
        validateEnvironment({ ...enabledProd, FRONTEND_URL: 'https://app.mycashflo.com?foo=bar' }),
      ).toThrow('FRONTEND_URL must not contain credentials, query strings, or hash fragments');

      expect(() =>
        validateEnvironment({ ...enabledProd, FRONTEND_URL: 'https://app.mycashflo.com#section' }),
      ).toThrow('FRONTEND_URL must not contain credentials, query strings, or hash fragments');

      // Localhost and IPv4/IPv6 dev URLs remain supported in non-production
      for (const devUrl of [
        'http://localhost:5173/',
        'http://127.0.0.1:5173',
        'http://[::1]:5173',
      ]) {
        expect(() =>
          validateEnvironment({
            ...validConfig,
            NODE_ENV: 'development',
            AUTH_EMAIL_DELIVERY_ENABLED: 'true',
            FRONTEND_URL: devUrl,
          }),
        ).not.toThrow();
      }
    });
  });
});
