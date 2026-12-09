import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';
import { AuthEmailService } from './auth-email.service.js';
import { ResendEmailAdapter } from '../integrations/adapters/resend-email.adapter.js';

describe('AuthEmailService - Independent Feature Flags, Sender Selection, URL & Provider Hardening', () => {
  let envValues: Record<string, string | undefined>;
  let mockConfig: any;
  let originalFetch: typeof globalThis.fetch;
  let originalNodeEnv: string | undefined;
  let originalEmailTestRecipient: string | undefined;
  let originalAuthEmailEnabled: string | undefined;
  let originalResetEmailEnabled: string | undefined;
  let originalResendApiKey: string | undefined;
  let originalEmailFrom: string | undefined;
  let originalResetFrom: string | undefined;
  let originalFrontendUrl: string | undefined;

  const createService = () => {
    const adapter = new ResendEmailAdapter();
    return new AuthEmailService(mockConfig, adapter);
  };

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalNodeEnv = process.env.NODE_ENV;
    originalEmailTestRecipient = process.env.EMAIL_TEST_RECIPIENT;
    originalAuthEmailEnabled = process.env.AUTH_EMAIL_DELIVERY_ENABLED;
    originalResetEmailEnabled = process.env.PASSWORD_RESET_EMAIL_ENABLED;
    originalResendApiKey = process.env.RESEND_API_KEY;
    originalEmailFrom = process.env.EMAIL_FROM;
    originalResetFrom = process.env.PASSWORD_RESET_EMAIL_FROM;
    originalFrontendUrl = process.env.FRONTEND_URL;

    process.env.NODE_ENV = 'production';
    delete process.env.EMAIL_TEST_RECIPIENT;
    delete process.env.AUTH_EMAIL_DELIVERY_ENABLED;
    delete process.env.PASSWORD_RESET_EMAIL_ENABLED;
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_FROM;
    delete process.env.PASSWORD_RESET_EMAIL_FROM;
    delete process.env.FRONTEND_URL;

    envValues = {
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://app.mycashflo.com/',
      RESEND_API_KEY: 're_live_example_1234567890',
      EMAIL_FROM: 'myCashflo <no-reply@mycashflo.com>',
    };

    mockConfig = {
      get: vi.fn((key: string) => envValues[key]),
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env.NODE_ENV = originalNodeEnv;
    const restore = (key: string, val: string | undefined) => {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    };
    restore('EMAIL_TEST_RECIPIENT', originalEmailTestRecipient);
    restore('AUTH_EMAIL_DELIVERY_ENABLED', originalAuthEmailEnabled);
    restore('PASSWORD_RESET_EMAIL_ENABLED', originalResetEmailEnabled);
    restore('RESEND_API_KEY', originalResendApiKey);
    restore('EMAIL_FROM', originalEmailFrom);
    restore('PASSWORD_RESET_EMAIL_FROM', originalResetFrom);
    restore('FRONTEND_URL', originalFrontendUrl);
    vi.restoreAllMocks();
  });

  it('keeps both authentication email paths disabled by default and eliminates cross-flag fallback', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 're_1' }),
    });
    globalThis.fetch = fetchMock as any;
    const service = createService();

    // 1. Both unset -> both disabled
    const ver0 = await service.sendVerificationEmail({
      to: 'founder@acme.in',
      companyName: 'Acme',
      verificationToken: 'ver_tok_0',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: '11111111',
    });
    const inv0 = await service.sendInvitationEmail({
      to: 'agent@acme.in',
      companyName: 'Acme',
      role: 'AGENT',
      invitationToken: 'inv_tok_0',
      invitationId: 'i1',
      tenantId: 't1',
      tokenHashPrefix: '22222222',
    });
    const rst0 = await service.sendPasswordResetEmail({
      to: 'founder@acme.in',
      resetToken: 'rst_tok_0',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: '33333333',
    });
    expect(ver0).toMatchObject({ sent: false, simulated: true });
    expect(inv0).toMatchObject({ sent: false, simulated: true });
    expect(rst0).toMatchObject({ sent: false, simulated: true });
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. AUTH_EMAIL_DELIVERY_ENABLED=true, PASSWORD_RESET_EMAIL_ENABLED=false -> only verification/invite enabled
    envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'true';
    envValues.PASSWORD_RESET_EMAIL_ENABLED = 'false';

    const ver1 = await service.sendVerificationEmail({
      to: 'founder@acme.in',
      companyName: 'Acme',
      verificationToken: 'ver_tok_1',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: '11111111',
    });
    const inv1 = await service.sendInvitationEmail({
      to: 'agent@acme.in',
      companyName: 'Acme',
      role: 'MANAGER',
      invitationToken: 'inv_tok_1',
      invitationId: 'i1',
      tenantId: 't1',
      tokenHashPrefix: '22222222',
    });
    const rst1 = await service.sendPasswordResetEmail({
      to: 'founder@acme.in',
      resetToken: 'rst_tok_1',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: '33333333',
    });
    expect(ver1.sent).toBe(true);
    expect(inv1.sent).toBe(true);
    expect(rst1).toMatchObject({ sent: false, simulated: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 3. AUTH_EMAIL_DELIVERY_ENABLED=false, PASSWORD_RESET_EMAIL_ENABLED=true -> only password reset enabled
    fetchMock.mockClear();
    envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'false';
    envValues.PASSWORD_RESET_EMAIL_ENABLED = 'true';

    const ver2 = await service.sendVerificationEmail({
      to: 'founder@acme.in',
      companyName: 'Acme',
      verificationToken: 'ver_tok_2',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: '11111111',
    });
    const inv2 = await service.sendInvitationEmail({
      to: 'agent@acme.in',
      companyName: 'Acme',
      role: 'AGENT',
      invitationToken: 'inv_tok_2',
      invitationId: 'i1',
      tenantId: 't1',
      tokenHashPrefix: '22222222',
    });
    const rst2 = await service.sendPasswordResetEmail({
      to: 'founder@acme.in',
      resetToken: 'rst_tok_2',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: '33333333',
    });
    expect(ver2).toMatchObject({ sent: false, simulated: true });
    expect(inv2).toMatchObject({ sent: false, simulated: true });
    expect(rst2.sent).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 4. Both invalid values -> remain strictly disabled
    fetchMock.mockClear();
    envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'yes';
    envValues.PASSWORD_RESET_EMAIL_ENABLED = '1';
    expect(service.isSignupEmailDeliveryEnabled()).toBe(false);
    expect(service.isPasswordResetEmailDeliveryEnabled()).toBe(false);
  });

  it('resolves senders separately per flow and blocks missing or unverified default senders in production', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 're_sender_1' }),
    });
    globalThis.fetch = fetchMock as any;
    const service = createService();

    envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'true';
    envValues.PASSWORD_RESET_EMAIL_ENABLED = 'true';
    envValues.EMAIL_FROM = 'myCashflo <no-reply@mycashflo.com>';
    envValues.PASSWORD_RESET_EMAIL_FROM = 'myCashflo Security <security@mycashflo.com>';

    // Verification & invitation use EMAIL_FROM (not PASSWORD_RESET_EMAIL_FROM)
    await service.sendVerificationEmail({
      to: 'founder@acme.in',
      companyName: 'Acme',
      verificationToken: 't1',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: 'aaaa1111',
    });
    await service.sendInvitationEmail({
      to: 'agent@acme.in',
      companyName: 'Acme',
      role: 'AGENT',
      invitationToken: 't2',
      invitationId: 'i1',
      tenantId: 't1',
      tokenHashPrefix: 'bbbb2222',
    });
    // Password reset uses PASSWORD_RESET_EMAIL_FROM override
    await service.sendPasswordResetEmail({
      to: 'founder@acme.in',
      resetToken: 't3',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: 'cccc3333',
    });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body).from).toBe('myCashflo <no-reply@mycashflo.com>');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).from).toBe('myCashflo <no-reply@mycashflo.com>');
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).from).toBe('myCashflo Security <security@mycashflo.com>');

    // Password reset falls back to EMAIL_FROM when override is omitted
    delete envValues.PASSWORD_RESET_EMAIL_FROM;
    await service.sendPasswordResetEmail({
      to: 'founder@acme.in',
      resetToken: 't4',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: 'dddd4444',
    });
    expect(JSON.parse(fetchMock.mock.calls[3][1].body).from).toBe('myCashflo <no-reply@mycashflo.com>');

    // Missing or onboarding@resend.dev sender is strictly rejected in production (never falls back silently)
    fetchMock.mockClear();
    delete envValues.EMAIL_FROM;
    const missingFromRes = await service.sendVerificationEmail({
      to: 'founder@acme.in',
      companyName: 'Acme',
      verificationToken: 't5',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: 'eeee5555',
    });
    expect(missingFromRes.sent).toBe(false);
    expect(missingFromRes.simulated).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    envValues.EMAIL_FROM = 'myCashflo <onboarding@resend.dev>';
    const unverifiedSenderRes = await service.sendPasswordResetEmail({
      to: 'founder@acme.in',
      resetToken: 't6',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: 'ffff6666',
    });
    expect(unverifiedSenderRes.sent).toBe(false);
    expect(unverifiedSenderRes.simulated).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('validates RESEND_API_KEY in production and never retries uncertain 5xx/timeouts or leaks API keys', async () => {
    const logSpy = vi.spyOn(Logger.prototype, 'log');
    const warnSpy = vi.spyOn(Logger.prototype, 'warn');
    const errSpy = vi.spyOn(Logger.prototype, 'error');
    const service = createService();

    envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'true';
    envValues.PASSWORD_RESET_EMAIL_ENABLED = 'true';

    // Rejects mock/sim/missing keys in production without calling fetch
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as any;

    for (const badKey of [
      undefined,
      '',
      'mock_live_secret_12345',
      'sim_key_12345',
      're_your_resend_api_key',
      're_placeholder_1234',
      're_mock_123456',
      'invalid_key',
    ]) {
      envValues.RESEND_API_KEY = badKey;
      const res = await service.sendVerificationEmail({
        to: 'founder@acme.in',
        companyName: 'Acme',
        verificationToken: 'tok_badkey',
        userId: 'u1',
        tenantId: 't1',
        tokenHashPrefix: '12341234',
      });
      expect(res.sent).toBe(false);
      expect(res.simulated).toBe(false);
      if (badKey) {
        expect(res.reason).not.toContain(badKey);
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Legitimate random re_ key containing "mock" in its body succeeds
    const keyWithMockSubstring = 're_9aMockXyZ1234567890';
    envValues.RESEND_API_KEY = keyWithMockSubstring;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ id: 're_mock_body_ok' }),
    });
    const okRandomKeyRes = await service.sendVerificationEmail({
      to: 'founder@acme.in',
      companyName: 'Acme',
      verificationToken: 'tok_ok_mock_sub',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: 'abcd0000',
    });
    expect(okRandomKeyRes.sent).toBe(true);
    fetchMock.mockClear();

    // Provider 401, 422, network failure, and timeout through AuthEmailService never leak secrets or falsely report sent=true
    const liveSecret = 're_super_secret_prod_key_999999';
    envValues.RESEND_API_KEY = liveSecret;

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ message: `Invalid key ${liveSecret}` }),
    });
    const unauthRes = await service.sendVerificationEmail({
      to: 'founder@acme.in',
      companyName: 'Acme',
      verificationToken: 'tok_401',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: '40104010',
    });
    expect(unauthRes).toMatchObject({ sent: false, simulated: false });
    expect(unauthRes.reason).not.toContain(liveSecret);

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 422,
      json: async () => ({ message: 'Domain unverified' }),
    });
    const unprocRes = await service.sendVerificationEmail({
      to: 'founder@acme.in',
      companyName: 'Acme',
      verificationToken: 'tok_422',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: '42204220',
    });
    expect(unprocRes).toMatchObject({ sent: false, simulated: false });
    expect(unprocRes.reason).toContain('Domain unverified');

    fetchMock.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND api.resend.com'));
    const netRes = await service.sendPasswordResetEmail({
      to: 'founder@acme.in',
      resetToken: 'tok_net',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: '90009000',
    });
    expect(netRes).toMatchObject({ sent: false, simulated: false });
    expect(netRes.reason).toContain('ENOTFOUND');

    const timeoutErr = new Error('Timed out');
    timeoutErr.name = 'TimeoutError';
    fetchMock.mockRejectedValueOnce(timeoutErr);
    const timeoutRes = await service.sendInvitationEmail({
      to: 'agent@acme.in',
      companyName: 'Acme',
      role: 'AGENT',
      invitationToken: 'tok_timeout',
      invitationId: 'i_to',
      tenantId: 't1',
      tokenHashPrefix: '80008000',
    });
    expect(timeoutRes).toMatchObject({ sent: false, simulated: false });
    expect(timeoutRes.reason).toContain('timed out');

    fetchMock.mockClear();

    // Ambiguous 5xx sends single attempt (no retry) and reports sent=false
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => ({ message: `Upstream error with ${liveSecret}` }),
    });
    const serverErrRes = await service.sendPasswordResetEmail({
      to: 'founder@acme.in',
      resetToken: 'tok_502',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: '50205020',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(serverErrRes.sent).toBe(false);
    expect(serverErrRes.simulated).toBe(false);
    expect(serverErrRes.reason).not.toContain(liveSecret);

    // Unset/whitespace EMAIL_TEST_RECIPIENT allows real users in prod; delivered@resend.dev locks delivery
    process.env.EMAIL_TEST_RECIPIENT = '   ';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ id: 're_ws_ok' }),
    });
    const wsRecipientRes = await service.sendVerificationEmail({
      to: 'founder@acme.in',
      companyName: 'Acme',
      verificationToken: 'tok_ws_ok',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: '77777777',
    });
    expect(wsRecipientRes.sent).toBe(true);

    envValues.EMAIL_TEST_RECIPIENT = 'delivered@resend.dev';
    const lockedRes = await service.sendVerificationEmail({
      to: 'founder@acme.in',
      companyName: 'Acme',
      verificationToken: 'tok_locked',
      userId: 'u1',
      tenantId: 't1',
      tokenHashPrefix: '66666666',
    });
    expect(lockedRes).toMatchObject({ sent: false, simulated: true });

    const allLogs = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errSpy.mock.calls]
      .flat()
      .map(String)
      .join('\n');
    expect(allLogs).not.toContain(liveSecret);
    expect(allLogs).not.toContain(keyWithMockSubstring);
    expect(allLogs).not.toContain('mock_live_secret_12345');
  });

  it('normalizes trailing slashes, enforces URL/path/IP rules, supports WEB_ORIGIN fallback & dev localhost, and generates matching fragment routes', () => {
    const service = createService();

    // Production trailing slash normalized cleanly -> exact frontend routes
    expect(service.buildFragmentUrl('/verify-email', 'tok+/=1')).toBe(
      'https://app.mycashflo.com/verify-email#token=tok%2B%2F%3D1',
    );
    expect(service.buildFragmentUrl('/reset-password', 'tok2')).toBe(
      'https://app.mycashflo.com/reset-password#token=tok2',
    );
    expect(service.buildFragmentUrl('/accept-invite', 'tok3')).toBe(
      'https://app.mycashflo.com/accept-invite#token=tok3',
    );

    // Reject invalid production URLs (scheme, localhost, IPv4/IPv6 literals, non-root paths, creds, query, fragment)
    for (const badUrl of [
      'http://app.mycashflo.com',
      'https://localhost:5173',
      'https://127.0.0.1',
      'https://127.0.0.2',
      'https://10.0.0.1',
      'https://169.254.169.254',
      'https://[::1]',
      'https://[2001:db8::1]',
      'https://app.mycashflo.com/v1',
      'https://app.mycashflo.com/app/',
      'https://user:pass@app.mycashflo.com',
      'https://app.mycashflo.com?x=1',
      'https://app.mycashflo.com#hash',
      'not-a-valid-url',
    ]) {
      envValues.FRONTEND_URL = badUrl;
      expect(() => service.resolveFrontendBaseUrl()).toThrow();
    }

    // WEB_ORIGIN fallback when FRONTEND_URL is omitted: single valid HTTPS passes, multi-origin rejects
    delete envValues.FRONTEND_URL;
    envValues.WEB_ORIGIN = 'https://portal.mycashflo.com/';
    expect(service.resolveFrontendBaseUrl()).toBe('https://portal.mycashflo.com');

    envValues.WEB_ORIGIN = 'https://a.mycashflo.com,https://b.mycashflo.com';
    expect(() => service.resolveFrontendBaseUrl()).toThrow(
      'FRONTEND_URL must be explicitly configured when WEB_ORIGIN contains multiple origins',
    );

    // Localhost HTTP supported in non-production
    envValues.NODE_ENV = 'development';
    envValues.FRONTEND_URL = 'http://localhost:5173/';
    expect(service.buildFragmentUrl('/verify-email', 'dev_tok')).toBe(
      'http://localhost:5173/verify-email#token=dev_tok',
    );
  });

  it('keeps REMINDERS_TEST_MODE strictly isolated from auth email enabling or delivery', async () => {
    const origRemindersTestMode = process.env.REMINDERS_TEST_MODE;
    process.env.REMINDERS_TEST_MODE = 'true';
    envValues.REMINDERS_TEST_MODE = 'true';
    envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'false';
    envValues.PASSWORD_RESET_EMAIL_ENABLED = 'false';

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 're_iso_1' }),
    });
    globalThis.fetch = fetchMock as any;

    try {
      const service = createService();
      const ver = await service.sendVerificationEmail({
        to: 'founder@acme.in',
        companyName: 'Acme',
        verificationToken: 'tok_r1',
        userId: 'u1',
        tenantId: 't1',
        tokenHashPrefix: '1234abcd',
      });
      const rst = await service.sendPasswordResetEmail({
        to: 'founder@acme.in',
        resetToken: 'tok_r2',
        userId: 'u1',
        tenantId: 't1',
        tokenHashPrefix: 'abcd1234',
      });
      expect(ver).toMatchObject({ sent: false, simulated: true });
      expect(rst).toMatchObject({ sent: false, simulated: true });
      expect(fetchMock).not.toHaveBeenCalled();

      // Enabling auth email sends normally to real recipient even if REMINDERS_TEST_MODE=true (with EMAIL_TEST_RECIPIENT unset)
      envValues.AUTH_EMAIL_DELIVERY_ENABLED = 'true';
      const sentVer = await service.sendVerificationEmail({
        to: 'founder@acme.in',
        companyName: 'Acme',
        verificationToken: 'tok_r3',
        userId: 'u1',
        tenantId: 't1',
        tokenHashPrefix: '5678abcd',
      });
      expect(sentVer.sent).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      if (origRemindersTestMode === undefined) delete process.env.REMINDERS_TEST_MODE;
      else process.env.REMINDERS_TEST_MODE = origRemindersTestMode;
    }
  });
});
