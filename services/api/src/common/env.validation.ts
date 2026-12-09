import * as net from 'net';
import { parseIntegrationEncryptionKey } from './secret-encryption.util.js';

/**
 * Startup Environment Variable Validation
 *
 * Validates critical environment variables required by the application.
 * Fails fast with clear names of missing or malformed configuration
 * without EVER leaking secret values into error messages or logs.
 */

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const UNVERIFIED_OR_PLACEHOLDER_DOMAINS = new Set([
  'resend.dev',
  'example.com',
  'example.org',
  'example.net',
  'localhost',
]);
const EMAIL_ADDR_SYNTAX_REGEX = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export function isPlaceholderEnvValue(val: unknown): boolean {
  if (typeof val !== 'string') return true;
  const t = val.trim().toLowerCase();
  return (
    !t ||
    t.includes('placeholder') ||
    t.startsWith('your_') ||
    t.includes('mock') ||
    t.includes('test_dummy') ||
    t === 'changeme' ||
    t === 're_your_resend_api_key'
  );
}

export function isPlaceholderOrSimulationResendApiKey(val: unknown): boolean {
  if (typeof val !== 'string') return true;
  const t = val.trim().toLowerCase();
  return (
    !t ||
    t.startsWith('mock_') ||
    t.startsWith('sim_') ||
    t.startsWith('your_') ||
    t.startsWith('re_mock_') ||
    t.startsWith('re_sim_') ||
    t.startsWith('re_your_') ||
    t.startsWith('re_placeholder') ||
    t.startsWith('re_test_dummy') ||
    t.includes('placeholder') ||
    t.includes('test_dummy') ||
    t === 're_your_resend_api_key' ||
    t === 'changeme'
  );
}

export function isValidLiveResendApiKey(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (!trimmed.startsWith('re_') || trimmed.length < 10) return false;
  return !isPlaceholderOrSimulationResendApiKey(trimmed);
}

export function parseAndValidateEmailSender(raw: unknown): { email: string; domain: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;

  let emailPart = trimmed;
  if (trimmed.includes('<') || trimmed.includes('>')) {
    const match = trimmed.match(/^([^<>]+)<([^<>]+)>$/);
    if (!match) return null;
    const displayName = match[1].trim();
    if (!displayName) return null;
    emailPart = match[2].trim();
  }

  if (!EMAIL_ADDR_SYNTAX_REGEX.test(emailPart)) {
    return null;
  }

  const atIdx = emailPart.lastIndexOf('@');
  const domain = emailPart.slice(atIdx + 1).toLowerCase();
  if (!domain || domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    return null;
  }

  return { email: emailPart, domain };
}

export function isUnverifiedOrPlaceholderSender(raw: unknown, isProd: boolean): boolean {
  const parsed = parseAndValidateEmailSender(raw);
  if (!parsed) return true;
  if (!isProd) return false;

  const { email, domain } = parsed;
  if (isPlaceholderEnvValue(email)) return true;
  if (UNVERIFIED_OR_PLACEHOLDER_DOMAINS.has(domain)) return true;
  if (
    domain.endsWith('.resend.dev') ||
    domain.endsWith('.local') ||
    domain.endsWith('.test') ||
    domain.endsWith('.internal')
  ) {
    return true;
  }
  return false;
}

export function validateFrontendUrl(
  raw: unknown,
  isProd: boolean,
): { normalizedBaseUrl: string } | { error: string } {
  if (typeof raw !== 'string') {
    return { error: 'FRONTEND_URL must be a valid URL' };
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\s]/.test(trimmed)) {
    return { error: 'FRONTEND_URL must be a valid URL' };
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return { error: 'FRONTEND_URL must not contain credentials, query strings, or hash fragments' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: 'FRONTEND_URL must be a valid URL' };
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { error: 'FRONTEND_URL must not contain credentials, query strings, or hash fragments' };
  }

  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  const unbracketedHostname = hostname.replace(/^\[|\]$/g, '');
  const cleanPath = parsed.pathname.replace(/\/+$/, '');

  if (isProd) {
    if (protocol !== 'https:') {
      return { error: 'FRONTEND_URL must use https:// in production' };
    }
    if (
      !hostname ||
      LOCAL_HTTP_HOSTS.has(hostname) ||
      net.isIP(unbracketedHostname) !== 0 ||
      !hostname.includes('.')
    ) {
      return { error: 'FRONTEND_URL must have a valid public hostname in production' };
    }
    if (cleanPath !== '') {
      return { error: 'FRONTEND_URL must not contain a non-root path in production' };
    }
  } else if (
    protocol !== 'https:' &&
    !(protocol === 'http:' && (LOCAL_HTTP_HOSTS.has(hostname) || net.isIP(unbracketedHostname) !== 0))
  ) {
    return { error: 'FRONTEND_URL must use https:// (or http://localhost in non-production)' };
  } else if (!hostname) {
    return { error: 'FRONTEND_URL must be a valid URL' };
  }

  return { normalizedBaseUrl: `${parsed.origin}${cleanPath}` };
}

export interface ValidatedEnvironment {
  DATABASE_URL: string;
  DIRECT_DATABASE_URL?: string;
  JWT_ACCESS_SECRET: string;
  JWT_REFRESH_SECRET: string;
  PORT?: number;
  WEB_ORIGIN?: string;
  FRONTEND_URL?: string;
  NODE_ENV?: string;
  AUTH_EMAIL_DELIVERY_ENABLED?: string;
  PASSWORD_RESET_EMAIL_ENABLED?: string;
  PASSWORD_RESET_EMAIL_FROM?: string;
  EMAIL_FROM?: string;
  OUTBOUND_CALLS_ENABLED?: string;
  ENABLE_OUTBOUND_CALLS?: string;
  AUTOMATED_REMINDERS_ENABLED?: string;
  REMINDERS_TEST_MODE?: string;
  WHATSAPP_TEST_RECIPIENT?: string;
  TRUST_RAILWAY_X_REAL_IP?: string;
  [key: string]: unknown;
}

export function validateEnvironment(config: Record<string, unknown>): ValidatedEnvironment {
  const errors: string[] = [];
  const nodeEnv = String(config.NODE_ENV || '').trim().toLowerCase();
  const isProd = nodeEnv === 'production';

  // 1. DATABASE_URL
  const dbUrl = config.DATABASE_URL;
  if (!dbUrl || typeof dbUrl !== 'string' || dbUrl.trim() === '') {
    errors.push('DATABASE_URL is required (must be a valid PostgreSQL connection string)');
  } else if (!dbUrl.startsWith('postgresql://') && !dbUrl.startsWith('postgres://')) {
    errors.push('DATABASE_URL must be a valid PostgreSQL connection URI starting with postgresql:// or postgres://');
  }

  // 1b. DIRECT_DATABASE_URL (optional at runtime; used by Prisma CLI for direct unpooled migrations)
  const directDbUrl = config.DIRECT_DATABASE_URL;
  if (directDbUrl !== undefined && directDbUrl !== null && String(directDbUrl).trim() !== '') {
    if (
      typeof directDbUrl !== 'string' ||
      (!directDbUrl.trim().startsWith('postgresql://') && !directDbUrl.trim().startsWith('postgres://'))
    ) {
      errors.push(
        'DIRECT_DATABASE_URL must be a valid PostgreSQL connection URI starting with postgresql:// or postgres://',
      );
    }
  }

  // 2. JWT_ACCESS_SECRET
  const jwtAccess = config.JWT_ACCESS_SECRET;
  if (!jwtAccess || typeof jwtAccess !== 'string' || jwtAccess.trim() === '') {
    errors.push('JWT_ACCESS_SECRET is required');
  } else if (jwtAccess.length < 16) {
    errors.push('JWT_ACCESS_SECRET must be at least 16 characters for cryptographic safety');
  }

  // 3. JWT_REFRESH_SECRET
  const jwtRefresh = config.JWT_REFRESH_SECRET;
  if (!jwtRefresh || typeof jwtRefresh !== 'string' || jwtRefresh.trim() === '') {
    errors.push('JWT_REFRESH_SECRET is required');
  } else if (jwtRefresh.length < 16) {
    errors.push('JWT_REFRESH_SECRET must be at least 16 characters for cryptographic safety');
  }

  // 4. PORT (optional, default 3000)
  if (config.PORT !== undefined && config.PORT !== null && config.PORT !== '') {
    const portNum = Number(config.PORT);
    if (isNaN(portNum) || portNum <= 0 || portNum > 65535) {
      errors.push('PORT must be a valid integer between 1 and 65535');
    }
  }

  // 5. RESEND_API_KEY (optional when features are disabled; reject simulation prefixes in production)
  if (
    config.RESEND_API_KEY !== undefined &&
    config.RESEND_API_KEY !== null &&
    String(config.RESEND_API_KEY).trim() !== ''
  ) {
    const resendKey = typeof config.RESEND_API_KEY === 'string' ? config.RESEND_API_KEY.trim() : '';
    if (isProd) {
      if (!resendKey.startsWith('re_')) {
        errors.push('RESEND_API_KEY must be a valid live Resend API key starting with re_ in production');
      }
    } else if (!resendKey.startsWith('re_') && !resendKey.startsWith('mock_') && !resendKey.startsWith('sim_')) {
      errors.push('RESEND_API_KEY must be a valid Resend API key starting with re_');
    }
  }

  // 6. EMAIL_FROM & PASSWORD_RESET_EMAIL_FROM (optional unless feature enabled in production, must be valid syntax if provided)
  if (config.EMAIL_FROM !== undefined && config.EMAIL_FROM !== null && config.EMAIL_FROM !== '') {
    if (!parseAndValidateEmailSender(config.EMAIL_FROM)) {
      errors.push('EMAIL_FROM must be a valid email address or "Sender Name <email@example.com>"');
    }
  }

  if (
    config.PASSWORD_RESET_EMAIL_FROM !== undefined &&
    config.PASSWORD_RESET_EMAIL_FROM !== null &&
    String(config.PASSWORD_RESET_EMAIL_FROM).trim() !== ''
  ) {
    if (!parseAndValidateEmailSender(config.PASSWORD_RESET_EMAIL_FROM)) {
      errors.push(
        'PASSWORD_RESET_EMAIL_FROM must be a valid email address or "Sender Name <email@example.com>"',
      );
    }
  }

  // 7. EMAIL_TEST_RECIPIENT (optional; whitespace-only behaves as unset)
  const trimmedTestRecipient =
    config.EMAIL_TEST_RECIPIENT !== undefined && config.EMAIL_TEST_RECIPIENT !== null
      ? String(config.EMAIL_TEST_RECIPIENT).trim()
      : '';
  if (trimmedTestRecipient !== '' && !trimmedTestRecipient.includes('@')) {
    errors.push('EMAIL_TEST_RECIPIENT must be a valid email address');
  }

  // 8. AUTOMATED_REMINDERS_ENABLED (optional, boolean string 'true' or 'false')
  if (
    config.AUTOMATED_REMINDERS_ENABLED !== undefined &&
    config.AUTOMATED_REMINDERS_ENABLED !== null &&
    config.AUTOMATED_REMINDERS_ENABLED !== ''
  ) {
    const flag = String(config.AUTOMATED_REMINDERS_ENABLED).trim().toLowerCase();
    if (flag !== 'true' && flag !== 'false') {
      errors.push('AUTOMATED_REMINDERS_ENABLED must be "true" or "false"');
    }
  }

  // 9. REMINDERS_TEST_EMAIL_DELIVERY_ENABLED (optional, boolean string 'true' or 'false')
  if (
    config.REMINDERS_TEST_EMAIL_DELIVERY_ENABLED !== undefined &&
    config.REMINDERS_TEST_EMAIL_DELIVERY_ENABLED !== null &&
    config.REMINDERS_TEST_EMAIL_DELIVERY_ENABLED !== ''
  ) {
    const flag = String(config.REMINDERS_TEST_EMAIL_DELIVERY_ENABLED).trim().toLowerCase();
    if (flag !== 'true' && flag !== 'false') {
      errors.push('REMINDERS_TEST_EMAIL_DELIVERY_ENABLED must be "true" or "false"');
    }
  }

  // 10. REMINDERS_TEST_MODE (optional, boolean string 'true' or 'false')
  if (
    config.REMINDERS_TEST_MODE !== undefined &&
    config.REMINDERS_TEST_MODE !== null &&
    config.REMINDERS_TEST_MODE !== ''
  ) {
    const flag = String(config.REMINDERS_TEST_MODE).trim().toLowerCase();
    if (flag !== 'true' && flag !== 'false') {
      errors.push('REMINDERS_TEST_MODE must be "true" or "false"');
    }
  }

  // 11. WHATSAPP_TEST_RECIPIENT (optional, must be numeric phone string if provided)
  if (
    config.WHATSAPP_TEST_RECIPIENT !== undefined &&
    config.WHATSAPP_TEST_RECIPIENT !== null &&
    config.WHATSAPP_TEST_RECIPIENT !== ''
  ) {
    const cleanDigits = String(config.WHATSAPP_TEST_RECIPIENT).replace(/[^\d]/g, '');
    if (cleanDigits.length < 8) {
      errors.push('WHATSAPP_TEST_RECIPIENT must be a valid phone number (at least 8 digits)');
    }
  }

  // 12. ENABLE_OUTBOUND_CALLS (optional, boolean string 'true' or 'false')
  if (
    config.ENABLE_OUTBOUND_CALLS !== undefined &&
    config.ENABLE_OUTBOUND_CALLS !== null &&
    config.ENABLE_OUTBOUND_CALLS !== ''
  ) {
    const flag = String(config.ENABLE_OUTBOUND_CALLS).trim().toLowerCase();
    if (flag !== 'true' && flag !== 'false') {
      errors.push('ENABLE_OUTBOUND_CALLS must be "true" or "false"');
    }
  }

  // 13. OUTBOUND_CALLS_ENABLED (optional, boolean string 'true' or 'false')
  if (
    config.OUTBOUND_CALLS_ENABLED !== undefined &&
    config.OUTBOUND_CALLS_ENABLED !== null &&
    config.OUTBOUND_CALLS_ENABLED !== ''
  ) {
    const flag = String(config.OUTBOUND_CALLS_ENABLED).trim().toLowerCase();
    if (flag !== 'true' && flag !== 'false') {
      errors.push('OUTBOUND_CALLS_ENABLED must be "true" or "false"');
    }
  }

  // 14. LIVEKIT_URL (optional, must be valid URL scheme if provided)
  if (config.LIVEKIT_URL !== undefined && config.LIVEKIT_URL !== null && config.LIVEKIT_URL !== '') {
    const lkUrl = String(config.LIVEKIT_URL).trim();
    if (
      !lkUrl.startsWith('wss://') &&
      !lkUrl.startsWith('ws://') &&
      !lkUrl.startsWith('https://') &&
      !lkUrl.startsWith('http://')
    ) {
      errors.push('LIVEKIT_URL must start with wss://, ws://, https://, or http://');
    }
  }

  // 15. SIP_OUTBOUND_CALLER_ID (optional, must be E.164 if provided)
  if (
    config.SIP_OUTBOUND_CALLER_ID !== undefined &&
    config.SIP_OUTBOUND_CALLER_ID !== null &&
    config.SIP_OUTBOUND_CALLER_ID !== ''
  ) {
    const callerId = String(config.SIP_OUTBOUND_CALLER_ID).trim();
    if (!callerId.startsWith('+') || callerId.length < 8) {
      errors.push('SIP_OUTBOUND_CALLER_ID must be a valid E.164 phone number starting with +');
    }
  }

  // 16. ALLOW_DEV_MOCK_AUTH (optional, boolean string 'true' or 'false'; ignored/forbidden in production)
  if (
    config.ALLOW_DEV_MOCK_AUTH !== undefined &&
    config.ALLOW_DEV_MOCK_AUTH !== null &&
    config.ALLOW_DEV_MOCK_AUTH !== ''
  ) {
    const flag = String(config.ALLOW_DEV_MOCK_AUTH).trim().toLowerCase();
    if (flag !== 'true' && flag !== 'false') {
      errors.push('ALLOW_DEV_MOCK_AUTH must be "true" or "false"');
    }
  }

  // 17. ALLOW_DEV_LIVEKIT_SIMULATION (optional, boolean string 'true' or 'false'; ignored/forbidden in production)
  if (
    config.ALLOW_DEV_LIVEKIT_SIMULATION !== undefined &&
    config.ALLOW_DEV_LIVEKIT_SIMULATION !== null &&
    config.ALLOW_DEV_LIVEKIT_SIMULATION !== ''
  ) {
    const flag = String(config.ALLOW_DEV_LIVEKIT_SIMULATION).trim().toLowerCase();
    if (flag !== 'true' && flag !== 'false') {
      errors.push('ALLOW_DEV_LIVEKIT_SIMULATION must be "true" or "false"');
    }
  }

  // 18. PAYMENT_SIMULATION_MODE & Razorpay Test Mode Configuration Safety
  const isPlaceholderVal = isPlaceholderEnvValue;

  if (
    config.PAYMENT_SIMULATION_MODE !== undefined &&
    config.PAYMENT_SIMULATION_MODE !== null &&
    config.PAYMENT_SIMULATION_MODE !== ''
  ) {
    const flag = String(config.PAYMENT_SIMULATION_MODE).trim().toLowerCase();
    if (flag !== 'true' && flag !== 'false') {
      errors.push('PAYMENT_SIMULATION_MODE must be "true" or "false"');
    } else if (isProd && flag === 'true') {
      errors.push('PAYMENT_SIMULATION_MODE cannot be "true" in production');
    }
  }

  if (
    config.RAZORPAY_KEY_ID !== undefined &&
    config.RAZORPAY_KEY_ID !== null &&
    String(config.RAZORPAY_KEY_ID).trim() !== '' &&
    !isPlaceholderVal(config.RAZORPAY_KEY_ID)
  ) {
    const rzpKeyId = String(config.RAZORPAY_KEY_ID).trim();
    if (!rzpKeyId.startsWith('rzp_test_') && !rzpKeyId.startsWith('rzp_live_')) {
      errors.push('RAZORPAY_KEY_ID must start with rzp_test_ or rzp_live_');
    } else if (!isProd && rzpKeyId.startsWith('rzp_live_')) {
      errors.push('RAZORPAY_KEY_ID cannot use Live Mode credentials (rzp_live_*) outside production');
    }

    if (isPlaceholderVal(config.RAZORPAY_KEY_SECRET)) {
      errors.push('RAZORPAY_KEY_SECRET is required when RAZORPAY_KEY_ID is configured');
    }
    if (isProd && isPlaceholderVal(config.RAZORPAY_WEBHOOK_SECRET)) {
      errors.push('RAZORPAY_WEBHOOK_SECRET is required in production when Razorpay is configured');
    }
  }

  // 19. Separate Auth Email Flags (AUTH_EMAIL_DELIVERY_ENABLED, PASSWORD_RESET_EMAIL_ENABLED), Sender & FRONTEND_URL
  const authEmailFlag =
    config.AUTH_EMAIL_DELIVERY_ENABLED !== undefined &&
    config.AUTH_EMAIL_DELIVERY_ENABLED !== null &&
    config.AUTH_EMAIL_DELIVERY_ENABLED !== ''
      ? String(config.AUTH_EMAIL_DELIVERY_ENABLED).trim().toLowerCase()
      : 'false';

  if (
    config.AUTH_EMAIL_DELIVERY_ENABLED !== undefined &&
    config.AUTH_EMAIL_DELIVERY_ENABLED !== null &&
    config.AUTH_EMAIL_DELIVERY_ENABLED !== ''
  ) {
    if (authEmailFlag !== 'true' && authEmailFlag !== 'false') {
      errors.push('AUTH_EMAIL_DELIVERY_ENABLED must be "true" or "false"');
    }
  }

  const passwordResetEmailFlag =
    config.PASSWORD_RESET_EMAIL_ENABLED !== undefined &&
    config.PASSWORD_RESET_EMAIL_ENABLED !== null &&
    config.PASSWORD_RESET_EMAIL_ENABLED !== ''
      ? String(config.PASSWORD_RESET_EMAIL_ENABLED).trim().toLowerCase()
      : 'false';

  if (
    config.PASSWORD_RESET_EMAIL_ENABLED !== undefined &&
    config.PASSWORD_RESET_EMAIL_ENABLED !== null &&
    config.PASSWORD_RESET_EMAIL_ENABLED !== ''
  ) {
    if (passwordResetEmailFlag !== 'true' && passwordResetEmailFlag !== 'false') {
      errors.push('PASSWORD_RESET_EMAIL_ENABLED must be "true" or "false"');
    }
  }

  const signupEmailEnabled = authEmailFlag === 'true';
  const passwordResetEmailEnabled = passwordResetEmailFlag === 'true';
  const anyAuthEmailEnabled = signupEmailEnabled || passwordResetEmailEnabled;
  const globalEmailDeliveryEnabled =
    String(config.EMAIL_DELIVERY_ENABLED || '').trim().toLowerCase() === 'true';
  const remindersTestEmailEnabled =
    String(config.REMINDERS_TEST_EMAIL_DELIVERY_ENABLED || '').trim().toLowerCase() === 'true';
  const remindersTestModeEnabled =
    String(config.REMINDERS_TEST_MODE || '').trim().toLowerCase() === 'true';
  const anyResendEmailEnabled =
    anyAuthEmailEnabled ||
    globalEmailDeliveryEnabled ||
    remindersTestEmailEnabled ||
    remindersTestModeEnabled;

  let hasValidHttpsFrontendOrigin = false;
  if (
    config.FRONTEND_URL !== undefined &&
    config.FRONTEND_URL !== null &&
    String(config.FRONTEND_URL).trim() !== ''
  ) {
    const urlCheck = validateFrontendUrl(String(config.FRONTEND_URL), isProd);
    if ('error' in urlCheck) {
      errors.push(urlCheck.error);
    } else {
      hasValidHttpsFrontendOrigin = urlCheck.normalizedBaseUrl.startsWith('https://');
    }
  }

  if (isProd && anyResendEmailEnabled && !isValidLiveResendApiKey(config.RESEND_API_KEY)) {
    errors.push(
      'RESEND_API_KEY is required (valid live re_ key) in production when email delivery is enabled',
    );
  }

  if (isProd && anyAuthEmailEnabled) {
    if (trimmedTestRecipient !== '') {
      errors.push(
        'EMAIL_TEST_RECIPIENT must be unset in production when auth email delivery is enabled so real-user emails are not suppressed',
      );
    }

    if (signupEmailEnabled) {
      const hasEmailFrom =
        config.EMAIL_FROM !== undefined &&
        config.EMAIL_FROM !== null &&
        String(config.EMAIL_FROM).trim() !== '';
      if (!hasEmailFrom || isUnverifiedOrPlaceholderSender(config.EMAIL_FROM, true)) {
        errors.push(
          'EMAIL_FROM must be configured with a verified domain sender in production when AUTH_EMAIL_DELIVERY_ENABLED is "true"',
        );
      }
    }

    if (passwordResetEmailEnabled) {
      const hasResetFromOverride =
        config.PASSWORD_RESET_EMAIL_FROM !== undefined &&
        config.PASSWORD_RESET_EMAIL_FROM !== null &&
        String(config.PASSWORD_RESET_EMAIL_FROM).trim() !== '';
      if (hasResetFromOverride) {
        if (isUnverifiedOrPlaceholderSender(config.PASSWORD_RESET_EMAIL_FROM, true)) {
          errors.push(
            'PASSWORD_RESET_EMAIL_FROM must be configured with a verified domain sender in production when PASSWORD_RESET_EMAIL_ENABLED is "true"',
          );
        }
      } else {
        const hasFallbackFrom =
          config.EMAIL_FROM !== undefined &&
          config.EMAIL_FROM !== null &&
          String(config.EMAIL_FROM).trim() !== '';
        if (!hasFallbackFrom || isUnverifiedOrPlaceholderSender(config.EMAIL_FROM, true)) {
          errors.push(
            'PASSWORD_RESET_EMAIL_FROM or fallback EMAIL_FROM must be configured with a verified domain sender in production when PASSWORD_RESET_EMAIL_ENABLED is "true"',
          );
        }
      }
    }

    const hasFrontendUrl =
      config.FRONTEND_URL !== undefined &&
      config.FRONTEND_URL !== null &&
      String(config.FRONTEND_URL).trim() !== '';

    if (!hasFrontendUrl) {
      const rawWebOrigin =
        typeof config.WEB_ORIGIN === 'string' ? config.WEB_ORIGIN.trim() : '';
      const origins = rawWebOrigin
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean);

      let singleOriginValid = false;
      if (origins.length === 1) {
        const originCheck = validateFrontendUrl(origins[0], true);
        if ('normalizedBaseUrl' in originCheck && originCheck.normalizedBaseUrl.startsWith('https://')) {
          singleOriginValid = true;
        }
      }

      if (!singleOriginValid) {
        errors.push(
          'A valid HTTPS FRONTEND_URL or unambiguous single HTTPS WEB_ORIGIN is required in production when auth email delivery is enabled',
        );
      }
    } else if (!hasValidHttpsFrontendOrigin) {
      errors.push(
        'FRONTEND_URL must be a valid HTTPS origin in production when auth email delivery is enabled',
      );
    }
  }

  // 20. INTEGRATION_ENCRYPTION_KEY (required in production; validated for 32-byte key length whenever provided)
  const rawEncKey = config.INTEGRATION_ENCRYPTION_KEY;
  if (rawEncKey !== undefined && rawEncKey !== null && String(rawEncKey).trim() !== '') {
    try {
      parseIntegrationEncryptionKey(String(rawEncKey));
    } catch {
      errors.push(
        'INTEGRATION_ENCRYPTION_KEY must be a valid 32-byte (256-bit) hex or base64 key',
      );
    }
  } else if (isProd) {
    errors.push('INTEGRATION_ENCRYPTION_KEY is required in production to protect stored credentials');
  }

  // 21. TRUST_RAILWAY_X_REAL_IP (optional boolean flag; defaults to false so forwarding headers are ignored)
  const rawTrustRailwayXRealIp = config.TRUST_RAILWAY_X_REAL_IP;
  if (rawTrustRailwayXRealIp !== undefined && rawTrustRailwayXRealIp !== null) {
    const flagStr =
      typeof rawTrustRailwayXRealIp === 'string' || typeof rawTrustRailwayXRealIp === 'boolean'
        ? String(rawTrustRailwayXRealIp).trim().toLowerCase()
        : null;
    if (flagStr !== '') {
      if (flagStr !== 'true' && flagStr !== 'false') {
        errors.push('TRUST_RAILWAY_X_REAL_IP must be "true" or "false"');
      }
    }
  }

  if (errors.length > 0) {
    const formattedErrors = errors.map((err) => `  - ${err}`).join('\n');
    throw new Error(
      `\n❌ [EnvironmentValidationError] Invalid application configuration:\n${formattedErrors}\n\nPlease check your .env file or deployment environment variables.\n`,
    );
  }

  return config as ValidatedEnvironment;
}
