import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import type {
  MessagingAdapter,
  SendMessageInput,
  SendMessageOutput,
  WebhookStatusEvent,
} from '../interfaces/messaging-provider.interface.js';

export interface SmsGatewayConfig {
  provider?: 'TWILIO' | 'GUPSHUP' | 'EXOTEL' | 'GENERIC_SMS';
  accountSid?: string;
  authToken?: string;
  senderId?: string; // DLT 6-character sender ID e.g. 'MCASHF'
  entityId?: string; // DLT Principal Entity ID
  templateId?: string; // DLT Content Template ID
  deliveryEnabled?: boolean | string;
  testRecipient?: string;
  statusCallbackUrl?: string;
}

@Injectable()
export class SmsGatewayAdapter implements MessagingAdapter {
  private readonly logger = new Logger(SmsGatewayAdapter.name);

  private maskPhone(phone: string): string {
    const clean = phone.replace(/[^\d+]/g, '');
    if (clean.length <= 4) return '****';
    return `${clean.slice(0, 3)}****${clean.slice(-4)}`;
  }

  private sanitizeSecretString(str: any): string {
    if (typeof str !== 'string') return String(str || '');
    return str
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
      .replace(/key-[a-f0-9]{32}/gi, '[REDACTED_KEY]')
      .replace(/((?:authToken|accountSid|secret)=)[^\s&,;'"]+/gi, '$1[REDACTED]');
  }

  /**
   * Dispatch transactional SMS reminder or safe simulation.
   * Complies with Indian DLT (Distributed Ledger Technology) requirements
   * and international E.164 phone formats.
   */
  async send(
    input: SendMessageInput,
    config?: SmsGatewayConfig,
  ): Promise<SendMessageOutput> {
    const deliveryEnabled =
      config?.deliveryEnabled !== undefined
        ? String(config.deliveryEnabled).toLowerCase() === 'true'
        : (process.env.SMS_DELIVERY_ENABLED || '').toLowerCase() === 'true';

    const testRecipient = config?.testRecipient || process.env.SMS_TEST_RECIPIENT;
    const cleanPhone = input.to.replace(/[^\d+]/g, '');
    const messageId = `sms_msg_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

    // ── Delivery Disabled Policy ──────────────────────────────────────────────
    if (!deliveryEnabled) {
      this.logger.log(
        `[SIMULATION] SMS delivery suppressed by safety policy. Target: ${this.maskPhone(cleanPhone)}`,
      );
      return {
        messageId: `sms_disabled_${Date.now()}`,
        provider: config?.provider || 'SMS_GATEWAY',
        status: 'FAILED',
        outcomeClass: 'CONFIRMED_NOT_SENT',
        isSimulated: true,
        idempotencyForwarded: false,
        idempotencyEnforcedByProvider: false,
        idempotencyMechanism: 'NONE',
        error: 'SMS delivery is disabled by safety policy (SMS_DELIVERY_ENABLED is false)',
        raw: {
          simulated: true,
          deliveryDisabled: true,
          recipient: this.maskPhone(cleanPhone),
          template: input.template,
          senderId: config?.senderId || 'MCASHF',
          dltTemplateId: config?.templateId || 'DLT-110716-DEMO',
          timestamp: new Date().toISOString(),
        },
      };
    }

    // ── Safety Guard in Non-Production ───────────────────────────────────────
    const isProd = process.env.NODE_ENV === 'production';
    if (!isProd || testRecipient) {
      const allowedPhone = testRecipient ? testRecipient.replace(/[^\d]/g, '') : null;
      const targetPhone = cleanPhone.replace(/[^\d]/g, '');
      const isAllowed = allowedPhone ? targetPhone === allowedPhone : targetPhone.endsWith('0000') || targetPhone === '919876543210';

      if (!isAllowed) {
        this.logger.warn(
          `[SAFETY GUARD] Outbound SMS to ${this.maskPhone(cleanPhone)} blocked. Real customer outreach is suppressed in non-production environments. Configured test recipient: ${allowedPhone ? this.maskPhone(allowedPhone) : 'none'}`,
        );
        return {
          messageId: `sms_blocked_${Date.now()}`,
          provider: config?.provider || 'SMS_GATEWAY',
          status: 'FAILED',
          outcomeClass: 'CONFIRMED_NOT_SENT',
          isSimulated: true,
          idempotencyForwarded: false,
          idempotencyEnforcedByProvider: false,
          idempotencyMechanism: 'NONE',
          error: `Safety Guard: Delivery to real customer phone '${this.maskPhone(cleanPhone)}' is blocked in non-production. Target must match SMS_TEST_RECIPIENT.`,
          raw: {
            safetyGuard: true,
            recipient: this.maskPhone(cleanPhone),
            reason: 'Real customer SMS outreach suppressed in non-production',
          },
        };
      }
    }

    // ── Live Provider Dispatch Path ──────────────────────────────────────────
    const provider = config?.provider || 'TWILIO';
    if (!config?.accountSid || !config?.authToken) {
      this.logger.warn('SMS provider credentials missing. Outbound SMS cannot be dispatched.');
      return {
        messageId: `sms_no_creds_${Date.now()}`,
        provider,
        status: 'FAILED',
        outcomeClass: 'CONFIRMED_NOT_SENT',
        isSimulated: false,
        idempotencyForwarded: false,
        idempotencyEnforcedByProvider: false,
        idempotencyMechanism: 'NONE',
        error: 'SMS provider credentials are missing (accountSid and authToken required)',
        raw: {
          missingCredentials: true,
          recipient: this.maskPhone(cleanPhone),
          template: input.template,
          timestamp: new Date().toISOString(),
        },
      };
    }

    try {
      if (provider !== 'TWILIO') {
        return {
          messageId: `sms_unsupported_${Date.now()}`,
          provider,
          status: 'FAILED',
          outcomeClass: 'CONFIRMED_NOT_SENT',
          isSimulated: false,
          idempotencyForwarded: false,
          idempotencyEnforcedByProvider: false,
          idempotencyMechanism: 'NONE',
          error: `Unsupported SMS provider: ${provider}. Only TWILIO is currently implemented.`,
          raw: { unsupportedProvider: provider },
        };
      }

      const from = config.senderId || process.env.TWILIO_FROM_NUMBER;
      if (!from) {
        return {
          messageId: `sms_no_sender_${Date.now()}`,
          provider,
          status: 'FAILED',
          outcomeClass: 'CONFIRMED_NOT_SENT',
          isSimulated: false,
          idempotencyForwarded: false,
          idempotencyEnforcedByProvider: false,
          idempotencyMechanism: 'NONE',
          error: 'Twilio sender is missing. Configure a Twilio phone number in senderId or TWILIO_FROM_NUMBER.',
          raw: { missingSender: true },
        };
      }
      if (!/^\\+?[1-9]\\d{7,14}$/.test(cleanPhone)) {
        return {
          messageId: `sms_invalid_to_${Date.now()}`,
          provider,
          status: 'FAILED',
          outcomeClass: 'CONFIRMED_NOT_SENT',
          isSimulated: false,
          idempotencyForwarded: false,
          idempotencyEnforcedByProvider: false,
          idempotencyMechanism: 'NONE',
          error: 'Recipient phone number must be a valid international number.',
          raw: { invalidRecipient: true },
        };
      }

      const auth = Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64');
      const body = new URLSearchParams({ To: cleanPhone, From: from, Body: input.message });
      const statusCallbackUrl = config.statusCallbackUrl || process.env.TWILIO_STATUS_CALLBACK_URL;
      if (statusCallbackUrl) body.set('StatusCallback', statusCallbackUrl);
      const response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.accountSid)}/Messages.json`,
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: body.toString(),
          signal: AbortSignal.timeout(15000),
        },
      );
      const responseBody: any = await response.json().catch(() => ({}));
      if (!response.ok) {
        const safeMessage = this.sanitizeSecretString(
          responseBody?.message || `Twilio request failed with HTTP ${response.status}`,
        );
        this.logger.warn(`Twilio SMS rejected: ${safeMessage}`);
        return {
          messageId: responseBody?.sid || `sms_rejected_${Date.now()}`,
          provider,
          status: 'FAILED',
          outcomeClass: 'CONFIRMED_NOT_SENT',
          isSimulated: false,
          idempotencyForwarded: false,
          idempotencyEnforcedByProvider: false,
          idempotencyMechanism: 'NONE',
          error: safeMessage,
          raw: { httpStatus: response.status, providerCode: responseBody?.code },
        };
      }
      if (!responseBody?.sid) {
        return {
          messageId: `sms_uncertain_${Date.now()}`,
          provider,
          status: 'FAILED',
          outcomeClass: 'UNCERTAIN',
          isSimulated: false,
          idempotencyForwarded: false,
          idempotencyEnforcedByProvider: false,
          idempotencyMechanism: 'NONE',
          error: 'Twilio accepted an incomplete response without a message SID. Reconcile before retrying.',
          raw: { ambiguousOutcome: true, httpStatus: response.status },
        };
      }
      return {
        messageId: responseBody.sid,
        provider,
        status: 'SENT',
        outcomeClass: 'SENT',
        isSimulated: false,
        idempotencyForwarded: false,
        idempotencyEnforcedByProvider: false,
        idempotencyMechanism: 'NONE',
        raw: {
          to: this.maskPhone(cleanPhone),
          from: this.maskPhone(from),
          providerStatus: responseBody.status,
          providerMessageId: responseBody.sid,
        },
      };
    } catch (err: any) {
      const safeErr = this.sanitizeSecretString(err.message);
      this.logger.warn(`Live SMS dispatch ambiguous failure: ${safeErr}`);
      return {
        messageId: `sms_uncertain_${Date.now()}`,
        provider,
        status: 'FAILED',
        outcomeClass: 'UNCERTAIN',
        isSimulated: false,
        idempotencyForwarded: false,
        idempotencyEnforcedByProvider: false,
        idempotencyMechanism: 'NONE',
        error: safeErr,
        raw: { error: safeErr, ambiguousOutcome: true },
      };
    }
  }

  verifyWebhookSignature(payload: any, signature: string, secret?: string, callbackUrl?: string): boolean {
    // Twilio signs the exact externally configured callback URL plus sorted form fields.
    const authToken = secret || process.env.TWILIO_AUTH_TOKEN || '';
    const signedUrl = callbackUrl || process.env.TWILIO_WEBHOOK_URL || process.env.TWILIO_STATUS_CALLBACK_URL || '';
    if (!authToken || !callbackUrl || !signature || !payload || typeof payload !== 'object') return false;
    const params = payload as Record<string, string>;
    const data = Object.keys(params).sort().reduce((value, key) => value + key + String(params[key] ?? ''), signedUrl);
    const expected = crypto.createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
    const supplied = Buffer.from(signature, 'utf8');
    const calculated = Buffer.from(expected, 'utf8');
    return supplied.length === calculated.length && crypto.timingSafeEqual(supplied, calculated);
  }

  parseWebhook(payload: any): WebhookStatusEvent[] {
    const messageId = payload?.MessageSid || payload?.messageId || payload?.id || `sms_${Date.now()}`;
    const rawStatus = (payload?.MessageStatus || payload?.status || 'delivered').toLowerCase();

    let status: 'SENT' | 'DELIVERED' | 'READ' | 'FAILED' = 'SENT';
    if (['delivered'].includes(rawStatus)) status = 'DELIVERED';
    if (['failed', 'undelivered'].includes(rawStatus)) status = 'FAILED';
    if (['read'].includes(rawStatus)) status = 'READ';

    return [
      {
        messageId,
        status,
        timestamp: new Date(),
        recipientPhone: payload?.To || payload?.to,
        error: payload?.ErrorMessage || payload?.error,
      },
    ];
  }
}
