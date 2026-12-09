import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ResendEmailAdapter } from '../integrations/adapters/resend-email.adapter.js';
import {
  isUnverifiedOrPlaceholderSender,
  isValidLiveResendApiKey,
  parseAndValidateEmailSender,
  validateFrontendUrl,
} from '../common/env.validation.js';

export type AuthEmailFlow = 'password_reset' | 'email_verification' | 'workspace_invitation';

export interface AuthEmailDeliveryResult {
  sent: boolean;
  simulated: boolean;
  reason?: string;
}

export interface SendPasswordResetEmailInput {
  to: string;
  recipientName?: string | null;
  resetToken: string;
  userId: string;
  tenantId: string;
  tokenHashPrefix: string;
}

export interface SendVerificationEmailInput {
  to: string;
  recipientName?: string | null;
  companyName: string;
  verificationToken: string;
  userId: string;
  tenantId: string;
  tokenHashPrefix: string;
}

export interface SendInvitationEmailInput {
  to: string;
  recipientName?: string | null;
  companyName: string;
  inviterName?: string | null;
  role: 'AGENT' | 'MANAGER';
  invitationToken: string;
  invitationId: string;
  tenantId: string;
  tokenHashPrefix: string;
}

const NON_PROD_DEV_SENDER = 'myCashflo <onboarding@resend.dev>';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cleanSingleLine(value: string | null | undefined, fallback: string): string {
  const cleaned = (value || '').replace(/[\r\n]+/g, ' ').trim();
  return cleaned || fallback;
}

function sanitizeSafeLogMessage(raw: string | undefined, secretToken: string, apiKey?: string): string {
  if (!raw) return 'Unknown email delivery error';
  let sanitized = raw;
  if (secretToken) {
    sanitized = sanitized.split(secretToken).join('[REDACTED_TOKEN]');
    sanitized = sanitized.split(encodeURIComponent(secretToken)).join('[REDACTED_TOKEN]');
  }
  if (apiKey) {
    sanitized = sanitized.split(apiKey).join('[REDACTED_API_KEY]');
  }
  return sanitized
    .replace(/re_[A-Za-z0-9_-]+/g, '[REDACTED_API_KEY]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[REDACTED_URL]');
}

@Injectable()
export class AuthEmailService {
  private readonly logger = new Logger(AuthEmailService.name);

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
   * Controls signup verification and workspace invitation emails strictly via AUTH_EMAIL_DELIVERY_ENABLED.
   * Never implicitly enabled by PASSWORD_RESET_EMAIL_ENABLED or global EMAIL_DELIVERY_ENABLED.
   */
  isSignupEmailDeliveryEnabled(): boolean {
    const authFlag = this.getConfigValue('AUTH_EMAIL_DELIVERY_ENABLED') ?? 'false';
    return authFlag.toLowerCase() === 'true';
  }

  /**
   * Controls password-reset emails strictly via PASSWORD_RESET_EMAIL_ENABLED.
   * Never implicitly enabled by AUTH_EMAIL_DELIVERY_ENABLED or global EMAIL_DELIVERY_ENABLED.
   */
  isPasswordResetEmailDeliveryEnabled(): boolean {
    const resetFlag = this.getConfigValue('PASSWORD_RESET_EMAIL_ENABLED') ?? 'false';
    return resetFlag.toLowerCase() === 'true';
  }

  isFlowDeliveryEnabled(flow: AuthEmailFlow): boolean {
    if (flow === 'password_reset') {
      return this.isPasswordResetEmailDeliveryEnabled();
    }
    return this.isSignupEmailDeliveryEnabled();
  }

  /**
   * Resolves and validates the sender address per auth flow.
   * - Verification & invitation use EMAIL_FROM.
   * - Password reset uses PASSWORD_RESET_EMAIL_FROM with fallback to EMAIL_FROM.
   * - Production never falls back silently to an unverified default sender.
   */
  resolveSenderAddress(flow: AuthEmailFlow): string {
    const isProd = this.isProduction();
    const rawSender =
      flow === 'password_reset'
        ? (this.getConfigValue('PASSWORD_RESET_EMAIL_FROM') ?? this.getConfigValue('EMAIL_FROM'))
        : this.getConfigValue('EMAIL_FROM');

    if (!rawSender) {
      if (isProd) {
        const varLabel =
          flow === 'password_reset' ? 'PASSWORD_RESET_EMAIL_FROM or EMAIL_FROM' : 'EMAIL_FROM';
        throw new Error(`${varLabel} must be configured with a verified domain sender in production`);
      }
      return NON_PROD_DEV_SENDER;
    }

    if (!parseAndValidateEmailSender(rawSender)) {
      throw new Error('Configured authentication email sender address has invalid syntax');
    }

    if (isProd && isUnverifiedOrPlaceholderSender(rawSender, true)) {
      throw new Error('Authentication email sender must use a verified custom domain in production');
    }

    return rawSender;
  }

  /**
   * Resolves and validates the canonical frontend base URL for auth links.
   * Never hardcodes localhost or a production domain; enforces HTTPS in production.
   */
  resolveFrontendBaseUrl(): string {
    const explicitUrl = this.getConfigValue('FRONTEND_URL');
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
      throw new Error('FRONTEND_URL (or single-origin WEB_ORIGIN) is required to build auth action links');
    }

    const result = validateFrontendUrl(candidate, this.isProduction());
    if ('error' in result) {
      throw new Error(result.error);
    }
    return result.normalizedBaseUrl;
  }

  buildFragmentUrl(routePath: string, token: string): string {
    const baseUrl = this.resolveFrontendBaseUrl();
    const normalizedPath = routePath.startsWith('/') ? routePath : `/${routePath}`;
    return `${baseUrl}${normalizedPath}#token=${encodeURIComponent(token)}`;
  }

  private async dispatchAuthEmail(params: {
    flow: AuthEmailFlow;
    to: string;
    subject: string;
    text: string;
    html: string;
    token: string;
    entityRef: string;
    tenantId: string;
    tokenHashPrefix: string;
  }): Promise<AuthEmailDeliveryResult> {
    const adapter = this.resendAdapter ?? new ResendEmailAdapter();

    if (!this.isFlowDeliveryEnabled(params.flow)) {
      const flagName =
        params.flow === 'password_reset'
          ? 'PASSWORD_RESET_EMAIL_ENABLED'
          : 'AUTH_EMAIL_DELIVERY_ENABLED';
      this.logger.warn(
        `Auth email (${params.flow}) suppressed because ${flagName} is disabled (${params.entityRef}, tenant=${params.tenantId}, tokenHash=${params.tokenHashPrefix})`,
      );
      return {
        sent: false,
        simulated: true,
        reason: `Auth email (${params.flow}) delivery is disabled (${flagName} is false)`,
      };
    }

    const apiKey = this.getConfigValue('RESEND_API_KEY');
    const isProd = this.isProduction();
    if (isProd) {
      if (!isValidLiveResendApiKey(apiKey)) {
        const reason = 'RESEND_API_KEY is missing or invalid for production auth email delivery';
        this.logger.error(
          `Auth email (${params.flow}) aborted due to invalid API key configuration (${params.entityRef}, tenant=${params.tenantId}, tokenHash=${params.tokenHashPrefix})`,
        );
        return { sent: false, simulated: false, reason };
      }
    } else if (!apiKey) {
      const reason = 'RESEND_API_KEY is not configured';
      this.logger.error(
        `Auth email (${params.flow}) aborted due to missing RESEND_API_KEY (${params.entityRef}, tenant=${params.tenantId}, tokenHash=${params.tokenHashPrefix})`,
      );
      return { sent: false, simulated: false, reason };
    }

    let from: string;
    try {
      from = this.resolveSenderAddress(params.flow);
    } catch (senderErr: any) {
      const safeReason = sanitizeSafeLogMessage(senderErr?.message, params.token, apiKey);
      this.logger.error(
        `Auth email (${params.flow}) aborted due to invalid sender configuration (${params.entityRef}, tenant=${params.tenantId}, tokenHash=${params.tokenHashPrefix}): ${safeReason}`,
      );
      return {
        sent: false,
        simulated: false,
        reason: safeReason,
      };
    }

    const testRecipient = this.getConfigValue('EMAIL_TEST_RECIPIENT');

    try {
      const result = await adapter.send(
        {
          to: params.to,
          subject: params.subject,
          text: params.text,
          html: params.html,
          tags: [{ name: 'flow', value: params.flow }],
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
          `Auth email (${params.flow}) accepted by provider (${params.entityRef}, tenant=${params.tenantId}, tokenHash=${params.tokenHashPrefix}, messageId=${result.messageId})`,
        );
        return { sent: true, simulated: false };
      }

      const safeReason = sanitizeSafeLogMessage(result.error, params.token, apiKey);
      this.logger.error(
        `Auth email (${params.flow}) delivery failed (${params.entityRef}, tenant=${params.tenantId}, tokenHash=${params.tokenHashPrefix}, outcome=${result.outcomeClass ?? 'FAILED'}): ${safeReason}`,
      );
      return {
        sent: false,
        simulated: Boolean(result.isSimulated),
        reason: safeReason,
      };
    } catch (err: any) {
      const safeReason = sanitizeSafeLogMessage(err?.message, params.token, apiKey);
      this.logger.error(
        `Auth email (${params.flow}) transport failed (${params.entityRef}, tenant=${params.tenantId}, tokenHash=${params.tokenHashPrefix}): ${safeReason}`,
      );
      return {
        sent: false,
        simulated: false,
        reason: safeReason,
      };
    }
  }

  async sendPasswordResetEmail(
    input: SendPasswordResetEmailInput,
  ): Promise<AuthEmailDeliveryResult> {
    let resetUrl: string;
    try {
      resetUrl = this.buildFragmentUrl('/reset-password', input.resetToken);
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

    const displayName = cleanSingleLine(input.recipientName, 'there');
    const safeHtmlName = escapeHtml(displayName);
    const safeHtmlUrl = escapeHtml(resetUrl);

    return this.dispatchAuthEmail({
      flow: 'password_reset',
      to: input.to,
      subject: 'Reset your myCashflo password',
      text: [
        `Hi ${displayName},`,
        '',
        'We received a request to reset your myCashflo password.',
        'Use the single-use link below within 15 minutes to choose a new password:',
        '',
        resetUrl,
        '',
        'If you did not request a password reset, you can safely ignore this email and your current password will remain unchanged.',
      ].join('\n'),
      html: [
        '<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#0f172a;color:#e2e8f0;border-radius:12px;">',
        '<h2 style="margin:0 0 12px;font-size:20px;color:#ffffff;">Reset your myCashflo password</h2>',
        `<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#cbd5e1;">Hi ${safeHtmlName},</p>`,
        '<p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#cbd5e1;">We received a request to reset your myCashflo password. This link expires in <strong>15 minutes</strong> and can be used only once.</p>',
        `<p style="margin:0 0 24px;"><a href="${safeHtmlUrl}" style="display:inline-block;padding:12px 20px;background:#4f46e5;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:14px;">Reset Password</a></p>`,
        '<p style="margin:0 0 12px;font-size:12px;line-height:1.5;color:#94a3b8;">If you did not request this change, you can safely ignore this email.</p>',
        '</div>',
      ].join(''),
      token: input.resetToken,
      entityRef: `user=${input.userId}`,
      tenantId: input.tenantId,
      tokenHashPrefix: input.tokenHashPrefix,
    });
  }

  async sendVerificationEmail(
    input: SendVerificationEmailInput,
  ): Promise<AuthEmailDeliveryResult> {
    let verifyUrl: string;
    try {
      verifyUrl = this.buildFragmentUrl('/verify-email', input.verificationToken);
    } catch (err: any) {
      this.logger.error(
        `Verification email aborted due to invalid frontend URL configuration (user=${input.userId}, tenant=${input.tenantId}, tokenHash=${input.tokenHashPrefix}): ${err?.message}`,
      );
      return {
        sent: false,
        simulated: false,
        reason: err?.message || 'Invalid frontend base URL',
      };
    }

    const displayName = cleanSingleLine(input.recipientName, 'there');
    const companyName = cleanSingleLine(input.companyName, 'your workspace');
    const safeHtmlName = escapeHtml(displayName);
    const safeHtmlCompany = escapeHtml(companyName);
    const safeHtmlUrl = escapeHtml(verifyUrl);

    return this.dispatchAuthEmail({
      flow: 'email_verification',
      to: input.to,
      subject: 'Verify your myCashflo workspace email',
      text: [
        `Hi ${displayName},`,
        '',
        `Thanks for registering ${companyName} on myCashflo.`,
        'Verify your email address within 30 minutes to activate your workspace and administrator account:',
        '',
        verifyUrl,
        '',
        'If you did not create this workspace, you can safely ignore this email.',
      ].join('\n'),
      html: [
        '<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#0f172a;color:#e2e8f0;border-radius:12px;">',
        '<h2 style="margin:0 0 12px;font-size:20px;color:#ffffff;">Verify your myCashflo email</h2>',
        `<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#cbd5e1;">Hi ${safeHtmlName},</p>`,
        `<p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#cbd5e1;">Confirm your email to activate <strong>${safeHtmlCompany}</strong> on myCashflo. This single-use link expires in <strong>30 minutes</strong>.</p>`,
        `<p style="margin:0 0 24px;"><a href="${safeHtmlUrl}" style="display:inline-block;padding:12px 20px;background:#4f46e5;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:14px;">Verify Email Address</a></p>`,
        '<p style="margin:0 0 12px;font-size:12px;line-height:1.5;color:#94a3b8;">If you did not register on myCashflo, you can safely ignore this email.</p>',
        '</div>',
      ].join(''),
      token: input.verificationToken,
      entityRef: `user=${input.userId}`,
      tenantId: input.tenantId,
      tokenHashPrefix: input.tokenHashPrefix,
    });
  }

  async sendInvitationEmail(
    input: SendInvitationEmailInput,
  ): Promise<AuthEmailDeliveryResult> {
    let inviteUrl: string;
    try {
      inviteUrl = this.buildFragmentUrl('/accept-invite', input.invitationToken);
    } catch (err: any) {
      this.logger.error(
        `Invitation email aborted due to invalid frontend URL configuration (invitation=${input.invitationId}, tenant=${input.tenantId}, tokenHash=${input.tokenHashPrefix}): ${err?.message}`,
      );
      return {
        sent: false,
        simulated: false,
        reason: err?.message || 'Invalid frontend base URL',
      };
    }

    const displayName = cleanSingleLine(input.recipientName, 'there');
    const companyName = cleanSingleLine(input.companyName, 'a myCashflo workspace');
    const inviterName = cleanSingleLine(input.inviterName, 'A workspace administrator');
    const safeHtmlName = escapeHtml(displayName);
    const safeHtmlCompany = escapeHtml(companyName);
    const safeHtmlInviter = escapeHtml(inviterName);
    const safeHtmlRole = escapeHtml(input.role);
    const safeHtmlUrl = escapeHtml(inviteUrl);

    return this.dispatchAuthEmail({
      flow: 'workspace_invitation',
      to: input.to,
      subject: `You're invited to join ${companyName} on myCashflo`,
      text: [
        `Hi ${displayName},`,
        '',
        `${inviterName} invited you to join ${companyName} on myCashflo as ${input.role}.`,
        'Accept your invitation and set your password using the link below (expires in 72 hours):',
        '',
        inviteUrl,
        '',
        'If you did not expect this invitation, you can safely ignore this email.',
      ].join('\n'),
      html: [
        '<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#0f172a;color:#e2e8f0;border-radius:12px;">',
        '<h2 style="margin:0 0 12px;font-size:20px;color:#ffffff;">Workspace invitation</h2>',
        `<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#cbd5e1;">Hi ${safeHtmlName},</p>`,
        `<p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#cbd5e1;"><strong>${safeHtmlInviter}</strong> invited you to join <strong>${safeHtmlCompany}</strong> on myCashflo with the role <strong>${safeHtmlRole}</strong>. This single-use invitation expires in <strong>72 hours</strong>.</p>`,
        `<p style="margin:0 0 24px;"><a href="${safeHtmlUrl}" style="display:inline-block;padding:12px 20px;background:#4f46e5;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:14px;">Accept Invitation</a></p>`,
        '<p style="margin:0 0 12px;font-size:12px;line-height:1.5;color:#94a3b8;">If you were not expecting this invitation, you can safely ignore this email.</p>',
        '</div>',
      ].join(''),
      token: input.invitationToken,
      entityRef: `invitation=${input.invitationId}`,
      tenantId: input.tenantId,
      tokenHashPrefix: input.tokenHashPrefix,
    });
  }
}
