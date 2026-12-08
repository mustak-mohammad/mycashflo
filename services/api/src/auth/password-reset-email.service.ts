import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ResendEmailAdapter } from '../integrations/adapters/resend-email.adapter.js';

export interface SendPasswordResetEmailInput {
  to: string;
  recipientName?: string | null;
  resetToken: string;
  userId: string;
  tenantId: string;
  tokenHashPrefix: string;
}

export interface SendPasswordResetEmailResult {
  sent: boolean;
  simulated: boolean;
  reason?: string;
}

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeSafeLogMessage(raw: string | undefined, resetToken: string): string {
  if (!raw) return 'Unknown email delivery error';
  let sanitized = raw;
  if (resetToken) {
    sanitized = sanitized.split(resetToken).join('[REDACTED_RESET_TOKEN]');
    sanitized = sanitized.split(encodeURIComponent(resetToken)).join('[REDACTED_RESET_TOKEN]');
  }
  return sanitized.replace(/https?:\/\/[^\s"'<>]+/gi, '[REDACTED_URL]');
}

@Injectable()
export class PasswordResetEmailService {
  private readonly logger = new Logger(PasswordResetEmailService.name);

  constructor(
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly resendAdapter?: ResendEmailAdapter,
  ) {}

  private getConfigValue(key: string): string | undefined {
    const fromConfig = this.config?.get<string>(key);
    const raw = fromConfig !== undefined && fromConfig !== null ? fromConfig : process.env[key];
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed === '' ? undefined : trimmed;
  }

  private isProduction(): boolean {
    const nodeEnv = this.getConfigValue('NODE_ENV') ?? '';
    return nodeEnv.toLowerCase() === 'production';
  }

  /**
   * Resolves and validates the configurable frontend base URL for password reset links.
   * Never hardcodes localhost or a production domain; enforces HTTPS in production.
   */
  resolveFrontendBaseUrl(): string {
    const explicitUrl = this.getConfigValue('FRONTEND_URL') ?? this.getConfigValue('APP_URL');
    let candidate = explicitUrl;

    if (!candidate) {
      const webOrigin = this.getConfigValue('WEB_ORIGIN');
      if (webOrigin) {
        const origins = webOrigin
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        if (origins.length === 1) {
          candidate = origins[0];
        } else if (origins.length > 1) {
          throw new Error(
            'FRONTEND_URL must be explicitly configured when WEB_ORIGIN contains multiple origins',
          );
        }
      }
    }

    if (!candidate) {
      throw new Error('FRONTEND_URL (or single-origin WEB_ORIGIN) is required to build password reset links');
    }

    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new Error('FRONTEND_URL must be a valid absolute URL');
    }

    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('FRONTEND_URL must not contain credentials, query strings, or hash fragments');
    }

    const protocol = parsed.protocol.toLowerCase();
    const hostname = parsed.hostname.toLowerCase();
    const isProd = this.isProduction();

    if (isProd) {
      if (protocol !== 'https:') {
        throw new Error('FRONTEND_URL must use https:// in production');
      }
    } else if (protocol !== 'https:' && !(protocol === 'http:' && LOCAL_HTTP_HOSTS.has(hostname))) {
      throw new Error('FRONTEND_URL must use https:// (or http://localhost in non-production)');
    }

    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  }

  buildResetUrl(resetToken: string): string {
    const baseUrl = this.resolveFrontendBaseUrl();
    return `${baseUrl}/reset-password#token=${encodeURIComponent(resetToken)}`;
  }

  async sendPasswordResetEmail(
    input: SendPasswordResetEmailInput,
  ): Promise<SendPasswordResetEmailResult> {
    const adapter = this.resendAdapter ?? new ResendEmailAdapter();

    // Dedicated opt-in flag so password recovery never enables unrelated reminders/notifications globally.
    const rawFlag = this.getConfigValue('PASSWORD_RESET_EMAIL_ENABLED') ?? 'false';
    const deliveryEnabled = rawFlag.toLowerCase() === 'true';

    if (!deliveryEnabled) {
      this.logger.warn(
        `Password reset email suppressed because PASSWORD_RESET_EMAIL_ENABLED is disabled (user=${input.userId}, tenant=${input.tenantId}, tokenHash=${input.tokenHashPrefix})`,
      );
      return {
        sent: false,
        simulated: true,
        reason: 'PASSWORD_RESET_EMAIL_ENABLED is false',
      };
    }

    let resetUrl: string;
    try {
      resetUrl = this.buildResetUrl(input.resetToken);
    } catch (err: any) {
      this.logger.error(
        `Password reset email aborted due to invalid frontend URL configuration (user=${input.userId}, tenant=${input.tenantId}, tokenHash=${input.tokenHashPrefix}): ${err?.message}`,
      );
      return {
        sent: false,
        simulated: false,
        reason: err?.message || 'Invalid frontend base URL',
      };
    }

    const displayName = (input.recipientName || '').replace(/[\r\n]+/g, ' ').trim() || 'there';
    const safeHtmlName = escapeHtml(displayName);
    const safeHtmlResetUrl = escapeHtml(resetUrl);

    const subject = 'Reset your myCashflo password';
    const text = [
      `Hi ${displayName},`,
      '',
      'We received a request to reset your myCashflo password.',
      'Use the single-use link below within 15 minutes to choose a new password:',
      '',
      resetUrl,
      '',
      'If you did not request a password reset, you can safely ignore this email and your current password will remain unchanged.',
    ].join('\n');

    const html = [
      '<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#0f172a;color:#e2e8f0;border-radius:12px;">',
      '<h2 style="margin:0 0 12px;font-size:20px;color:#ffffff;">Reset your myCashflo password</h2>',
      `<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#cbd5e1;">Hi ${safeHtmlName},</p>`,
      '<p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#cbd5e1;">We received a request to reset your myCashflo password. This link expires in <strong>15 minutes</strong> and can be used only once.</p>',
      `<p style="margin:0 0 24px;"><a href="${safeHtmlResetUrl}" style="display:inline-block;padding:12px 20px;background:#4f46e5;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:14px;">Reset Password</a></p>`,
      '<p style="margin:0 0 12px;font-size:12px;line-height:1.5;color:#94a3b8;">If you did not request this change, you can safely ignore this email.</p>',
      '</div>',
    ].join('');

    const apiKey = this.getConfigValue('RESEND_API_KEY');
    const from =
      this.getConfigValue('PASSWORD_RESET_EMAIL_FROM') ??
      this.getConfigValue('EMAIL_FROM') ??
      'myCashflo <onboarding@resend.dev>';
    const testRecipient = this.getConfigValue('EMAIL_TEST_RECIPIENT');

    try {
      const result = await adapter.send(
        {
          to: input.to,
          subject,
          text,
          html,
          tags: [{ name: 'flow', value: 'password_reset' }],
        },
        {
          apiKey,
          from,
          testRecipient,
          deliveryEnabled: true,
          testDeliveryEnabled: false,
        },
      );

      if (result.status === 'SENT' || result.status === 'DELIVERED') {
        this.logger.log(
          `Password reset email accepted by provider (user=${input.userId}, tenant=${input.tenantId}, tokenHash=${input.tokenHashPrefix}, messageId=${result.messageId})`,
        );
        return { sent: true, simulated: false };
      }

      const safeReason = sanitizeSafeLogMessage(result.error, input.resetToken);
      this.logger.error(
        `Password reset email delivery failed (user=${input.userId}, tenant=${input.tenantId}, tokenHash=${input.tokenHashPrefix}, outcome=${result.outcomeClass ?? 'FAILED'}): ${safeReason}`,
      );
      return {
        sent: false,
        simulated: Boolean(result.isSimulated),
        reason: safeReason,
      };
    } catch (err: any) {
      const safeReason = sanitizeSafeLogMessage(err?.message, input.resetToken);
      this.logger.error(
        `Password reset email transport failed (user=${input.userId}, tenant=${input.tenantId}, tokenHash=${input.tokenHashPrefix}): ${safeReason}`,
      );
      return {
        sent: false,
        simulated: false,
        reason: safeReason,
      };
    }
  }
}
