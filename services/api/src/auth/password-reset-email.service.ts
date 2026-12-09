import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ResendEmailAdapter } from '../integrations/adapters/resend-email.adapter.js';
import {
  AuthEmailService,
  type AuthEmailDeliveryResult,
  type SendPasswordResetEmailInput,
} from './auth-email.service.js';

export type { SendPasswordResetEmailInput };
export type SendPasswordResetEmailResult = AuthEmailDeliveryResult;

/**
 * Backward-compatible wrapper around AuthEmailService for password recovery flows.
 */
@Injectable()
export class PasswordResetEmailService extends AuthEmailService {
  constructor(
    @Optional() config?: ConfigService,
    @Optional() resendAdapter?: ResendEmailAdapter,
  ) {
    super(config, resendAdapter);
  }

  buildResetUrl(resetToken: string): string {
    return this.buildFragmentUrl('/reset-password', resetToken);
  }
}
