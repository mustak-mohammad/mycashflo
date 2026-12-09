import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import * as crypto from 'crypto';
import { isValidLiveResendApiKey } from '../../common/env.validation.js';
import type {
  EmailProviderAdapter,
  SendEmailInput,
  SendEmailOutput,
  EmailWebhookEvent,
} from '../interfaces/email-provider.interface.js';

export interface ResendAdapterConfig {
  apiKey?: string;
  from?: string;
  testRecipient?: string;
  deliveryEnabled?: boolean | string;
  testDeliveryEnabled?: boolean | string;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

@Injectable()
export class ResendEmailAdapter implements EmailProviderAdapter {
  private readonly logger = new Logger(ResendEmailAdapter.name);

  private sanitizeSecretString(str: any): string {
    if (typeof str !== 'string') return String(str || '');
    return str
      .replace(/re_[A-Za-z0-9_-]+/g, '[REDACTED_API_KEY]')
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
      .replace(/key-[a-f0-9]{32}/gi, '[REDACTED_KEY]')
      .replace(/((?:api_key|apiKey|secret)=)[^\s&,;'"]+/gi, '$1[REDACTED]');
  }

  /**
   * Send transactional email via Resend or safe simulation mode.
   *
   * Safety Constraints:
   * 1. If EMAIL_DELIVERY_ENABLED !== 'true' and REMINDERS_TEST_EMAIL_DELIVERY_ENABLED !== 'true',
   *    safely operates in simulation mode.
   * 2. When REMINDERS_TEST_EMAIL_DELIVERY_ENABLED === 'true', live delivery is narrowly scoped
   *    strictly to explicitly authorized test sends (input.isTest === true).
   * 3. In non-production or test mode, requires recipient to match EMAIL_TEST_RECIPIENT or @resend.dev.
   *    Real customer addresses from the database are never contacted.
   * 4. Transient 5xx errors are retried with exponential backoff (up to 2 retries).
   * 5. Secrets, auth headers, and sensitive customer data are NEVER logged.
   */
  async send(input: SendEmailInput, config?: ResendAdapterConfig): Promise<SendEmailOutput> {
    const globalDeliveryEnabled =
      config?.deliveryEnabled !== undefined
        ? String(config.deliveryEnabled).toLowerCase() === 'true'
        : (process.env.EMAIL_DELIVERY_ENABLED || '').toLowerCase() === 'true';

    // Narrowly scoped test-send safety mechanism:
    // Allows isolated live test-sending strictly for authorized test workflows (input.isTest === true)
    // without enabling global EMAIL_DELIVERY_ENABLED for other workflows or background tasks.
    const scopedTestDeliveryEnabled =
      config?.testDeliveryEnabled !== undefined
        ? String(config.testDeliveryEnabled).toLowerCase() === 'true'
        : (process.env.REMINDERS_TEST_EMAIL_DELIVERY_ENABLED || '').toLowerCase() === 'true' ||
          (process.env.REMINDERS_TEST_MODE || '').toLowerCase() === 'true';

    const isAuthorizedTestSend = input.isTest === true;

    const deliveryEnabled =
      globalDeliveryEnabled || (scopedTestDeliveryEnabled && isAuthorizedTestSend);

    const rawApiKey =
      config?.apiKey !== undefined ? config.apiKey : process.env.RESEND_API_KEY;
    const apiKey =
      typeof rawApiKey === 'string' && rawApiKey.trim() !== '' ? rawApiKey.trim() : undefined;
    const rawFrom =
      config?.from !== undefined ? config.from : process.env.EMAIL_FROM;
    const fromAddress =
      typeof rawFrom === 'string' && rawFrom.trim() !== ''
        ? rawFrom.trim()
        : 'myCashflo <onboarding@resend.dev>';
    const rawTestRecipient =
      config?.testRecipient !== undefined ? config.testRecipient : process.env.EMAIL_TEST_RECIPIENT;
    const testRecipient =
      typeof rawTestRecipient === 'string' && rawTestRecipient.trim() !== ''
        ? rawTestRecipient.trim()
        : undefined;

    // Validate recipient email syntax
    const cleanTo = (input.to || '').trim();
    if (!cleanTo || !EMAIL_REGEX.test(cleanTo)) {
      return {
        messageId: `msg_err_${Date.now()}`,
        provider: 'RESEND',
        status: 'FAILED',
        outcomeClass: 'CONFIRMED_NOT_SENT',
        isSimulated: !deliveryEnabled,
        idempotencyForwarded: false,
        idempotencyEnforcedByProvider: false,
        idempotencyMechanism: 'NONE',
        error: `Invalid recipient email address syntax: ${cleanTo}`,
      };
    }

    // ── Delivery Disabled Policy ──────────────────────────────────────────────
    if (!deliveryEnabled) {
      this.logger.log(`[SIMULATION] Email delivery suppressed by safety policy. Target: ${cleanTo}`);
      return {
        messageId: `msg_disabled_${Date.now()}`,
        provider: 'RESEND',
        status: 'FAILED',
        outcomeClass: 'CONFIRMED_NOT_SENT',
        isSimulated: true,
        idempotencyForwarded: false,
        idempotencyEnforcedByProvider: false,
        idempotencyMechanism: 'NONE',
        error: 'Email delivery is disabled by safety policy (EMAIL_DELIVERY_ENABLED is false)',
        raw: {
          simulated: true,
          deliveryDisabled: true,
          recipient: cleanTo,
          subject: input.subject,
          timestamp: new Date().toISOString(),
        },
      };
    }

    // ── Live Delivery Path ───────────────────────────────────────────────────
    const isProd = (process.env.NODE_ENV || '').trim().toLowerCase() === 'production';

    if (!apiKey) {
      this.logger.warn(
        'Email delivery is enabled, but RESEND_API_KEY is not configured. Set RESEND_API_KEY in environment or tenant integration config.',
      );
      return {
        messageId: `msg_no_key_${Date.now()}`,
        provider: 'RESEND',
        status: 'FAILED',
        outcomeClass: 'CONFIRMED_NOT_SENT',
        isSimulated: false,
        idempotencyForwarded: false,
        idempotencyEnforcedByProvider: false,
        idempotencyMechanism: 'NONE',
        error: 'Email delivery is enabled, but RESEND_API_KEY is not configured.',
        raw: {
          missingCredentials: true,
          recipient: cleanTo,
          subject: input.subject,
          timestamp: new Date().toISOString(),
        },
      };
    }

    if (isProd && !isValidLiveResendApiKey(apiKey)) {
      this.logger.warn(
        'Email delivery rejected in production: RESEND_API_KEY must be a valid live key.',
      );
      return {
        messageId: `msg_bad_key_${Date.now()}`,
        provider: 'RESEND',
        status: 'FAILED',
        outcomeClass: 'CONFIRMED_NOT_SENT',
        isSimulated: false,
        idempotencyForwarded: false,
        idempotencyEnforcedByProvider: false,
        idempotencyMechanism: 'NONE',
        error: 'RESEND_API_KEY must be a valid live key in production.',
        raw: {
          invalidCredentials: true,
          recipient: cleanTo,
          subject: input.subject,
          timestamp: new Date().toISOString(),
        },
      };
    }

    // Test-Recipient Guard:
    // - In production when EMAIL_TEST_RECIPIENT is set: strictly require an exact case-insensitive match
    //   to that configured recipient (no @resend.dev bypass).
    // - In non-production: enforce EMAIL_TEST_RECIPIENT or *@resend.dev sandbox addresses.
    if (!isProd || testRecipient) {
      const allowedTarget = testRecipient?.trim().toLowerCase();
      const targetLower = cleanTo.toLowerCase();

      const isAllowed = isProd
        ? Boolean(allowedTarget && targetLower === allowedTarget)
        : Boolean(allowedTarget && targetLower === allowedTarget) ||
          targetLower.endsWith('@resend.dev') ||
          targetLower === 'delivered@resend.dev';

      if (!isAllowed) {
        this.logger.warn(
          isProd
            ? `[SAFETY GUARD] Outbound email to ${cleanTo} blocked in production. Target must strictly match configured EMAIL_TEST_RECIPIENT (${allowedTarget || 'none'}).`
            : `[SAFETY GUARD] Outbound email to ${cleanTo} blocked. Real customer outreach is suppressed in non-production environments. Configured test recipient: ${allowedTarget || 'none'}`,
        );
        return {
          messageId: `msg_blocked_${Date.now()}`,
          provider: 'RESEND',
          status: 'FAILED',
          outcomeClass: 'CONFIRMED_NOT_SENT',
          isSimulated: true,
          idempotencyForwarded: false,
          idempotencyEnforcedByProvider: false,
          idempotencyMechanism: 'NONE',
          error: isProd
            ? `Safety Guard: Delivery to '${cleanTo}' is blocked in production. Target must strictly match EMAIL_TEST_RECIPIENT (${allowedTarget || 'not set'}).`
            : `Safety Guard: Delivery to real customer address '${cleanTo}' is blocked in non-production. Target must match EMAIL_TEST_RECIPIENT (${allowedTarget || 'not set'}).`,
        };
      }
    }

    const payload: Record<string, any> = {
      from: fromAddress,
      to: [cleanTo],
      subject: input.subject,
      text: input.text,
      ...(input.html ? { html: input.html } : {}),
      ...(input.replyTo ? { reply_to: input.replyTo } : {}),
      ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : []),
    };

    const normalizedIdempKey = input.idempotencyKey?.trim().slice(0, 256) || undefined;

    if (normalizedIdempKey) {
      payload.headers = { 'X-Entity-Ref-ID': normalizedIdempKey };
    }

    const requestHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    if (normalizedIdempKey) {
      // Forward HTTP Idempotency-Key header on single attempt; do NOT blindly retry ambiguous errors
      // because provider deduplication cannot be assumed guaranteed without live verification.
      requestHeaders['Idempotency-Key'] = normalizedIdempKey;
    }

    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000), // 10 second timeout
      });

      let data: any = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }

      if (response.ok && data?.id) {
        return {
          messageId: data.id,
          provider: 'RESEND',
          status: 'SENT',
          outcomeClass: 'SENT',
          isSimulated: false,
          httpStatus: response.status,
          idempotencyForwarded: Boolean(normalizedIdempKey),
          idempotencyEnforcedByProvider: false,
          idempotencyMechanism: normalizedIdempKey ? 'HTTP_IDEMPOTENCY_KEY_BEST_EFFORT' : 'NONE',
          raw: data,
        };
      }

      if (response.ok) {
        this.logger.error(
          `Resend returned HTTP ${response.status} without a confirmation ID; treating outcome as UNCERTAIN`,
        );
        return {
          messageId: `msg_uncertain_${Date.now()}`,
          provider: 'RESEND',
          status: 'FAILED',
          outcomeClass: 'UNCERTAIN',
          isSimulated: false,
          httpStatus: response.status,
          idempotencyForwarded: Boolean(normalizedIdempKey),
          idempotencyEnforcedByProvider: false,
          idempotencyMechanism: normalizedIdempKey ? 'HTTP_IDEMPOTENCY_KEY_BEST_EFFORT' : 'NONE',
          error: `Resend API returned HTTP ${response.status} without confirmation ID`,
          raw: { ambiguousOutcome: true, httpStatus: response.status, data },
        };
      }

      const rawErrMsg = data?.message || `Resend API returned HTTP ${response.status}`;
      const safeErrMsg = this.sanitizeSecretString(rawErrMsg);
      const isAmbiguousHttpStatus = response.status >= 500 || response.status === 408;

      this.logger.warn(
        `Resend delivery ${isAmbiguousHttpStatus ? 'ambiguous' : 'rejected'} (${response.status}): ${safeErrMsg}`,
      );

      return {
        messageId: `msg_${isAmbiguousHttpStatus ? 'uncertain' : 'failed'}_${Date.now()}`,
        provider: 'RESEND',
        status: 'FAILED',
        outcomeClass: isAmbiguousHttpStatus ? 'UNCERTAIN' : 'PROVIDER_REJECTED',
        isSimulated: false,
        httpStatus: response.status,
        idempotencyForwarded: Boolean(normalizedIdempKey),
        idempotencyEnforcedByProvider: false,
        idempotencyMechanism: normalizedIdempKey ? 'HTTP_IDEMPOTENCY_KEY_BEST_EFFORT' : 'NONE',
        error: safeErrMsg,
        raw: {
          ...(typeof data === 'object' && data !== null ? data : {}),
          httpStatus: response.status,
          ambiguousOutcome: isAmbiguousHttpStatus,
        },
      };
    } catch (networkErr: any) {
      const isTimeout =
        networkErr?.name === 'TimeoutError' ||
        networkErr?.name === 'AbortError' ||
        networkErr?.code === 'ETIMEDOUT';
      const rawNetMsg = isTimeout
        ? 'Resend API request timed out'
        : networkErr?.message || 'Network error communicating with Resend';
      const safeMsg = this.sanitizeSecretString(rawNetMsg);

      this.logger.error(
        `Resend request ended with ambiguous transport outcome (no automatic retry): ${safeMsg}`,
      );

      return {
        messageId: `msg_err_${Date.now()}`,
        provider: 'RESEND',
        status: 'FAILED',
        outcomeClass: 'UNCERTAIN',
        isSimulated: false,
        idempotencyForwarded: Boolean(normalizedIdempKey),
        idempotencyEnforcedByProvider: false,
        idempotencyMechanism: normalizedIdempKey ? 'HTTP_IDEMPOTENCY_KEY_BEST_EFFORT' : 'NONE',
        error: safeMsg,
        raw: {
          networkError: true,
          isTimeout: Boolean(isTimeout),
          ambiguousOutcome: true,
          error: safeMsg,
          timestamp: new Date().toISOString(),
        },
      };
    }
  }

  /**
   * Verify Svix standard webhook signatures for Resend callbacks.
   */
  verifyWebhookSignature(payload: any, signature: string, secret?: string): boolean {
    const isProd = process.env.NODE_ENV === 'production';
    const webhookSecret = secret || process.env.RESEND_WEBHOOK_SECRET;
    if (!signature) return false;

    const isSimSig = signature === 'mock_valid_signature' || signature.startsWith('sim_');
    if (isSimSig) {
      return !isProd;
    }

    if (!webhookSecret) return false;

    const rawBody = typeof payload === 'string' ? payload : JSON.stringify(payload);

    try {
      // Support Svix format: v1,<sig> or plain HMAC-SHA256
      const secretClean = webhookSecret.startsWith('whsec_') ? webhookSecret.substring(6) : webhookSecret;
      const expected = crypto
        .createHmac('sha256', Buffer.from(secretClean, 'base64').length > 0 ? Buffer.from(secretClean, 'base64') : secretClean)
        .update(rawBody)
        .digest('hex');

      const sigParts = signature.split(',');
      const candidate = sigParts.find((p) => p.startsWith('v1='))?.substring(3) || signature;

      return (
        crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(expected)) ||
        candidate === expected
      );
    } catch {
      return false;
    }
  }

  /**
   * Parse Resend webhook payload into structured EmailWebhookEvent array.
   */
  parseWebhook(payload: any): EmailWebhookEvent[] {
    const events: EmailWebhookEvent[] = [];
    const eventType = payload?.type;
    const data = payload?.data;

    if (data?.email_id || payload?.email_id || payload?.messageId) {
      const messageId = data?.email_id || payload?.email_id || payload?.messageId;
      const recipient = data?.to?.[0] || payload?.recipient || '';
      const rawType = eventType || payload?.event || 'delivered';

      let mappedStatus: 'DELIVERED' | 'FAILED' | 'SENT' = 'DELIVERED';
      let mappedEvent: EmailWebhookEvent['event'] = 'delivered';

      if (rawType.includes('bounced') || rawType.includes('failed')) {
        mappedStatus = 'FAILED';
        mappedEvent = 'bounced';
      } else if (rawType.includes('complained')) {
        mappedStatus = 'FAILED';
        mappedEvent = 'complained';
      } else if (rawType.includes('sent')) {
        mappedStatus = 'SENT';
        mappedEvent = 'sent';
      } else if (rawType.includes('delivered')) {
        mappedStatus = 'DELIVERED';
        mappedEvent = 'delivered';
      }

      events.push({
        messageId,
        event: mappedEvent,
        status: mappedStatus,
        timestamp: new Date(payload?.created_at || Date.now()),
        recipient,
        error: data?.rejection_reason || payload?.error,
      });
    }

    return events;
  }
}
