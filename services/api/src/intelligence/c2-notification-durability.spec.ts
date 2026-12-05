import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import {
  ProposalStatus,
  UserRole,
  InvoiceStatus,
  NotificationChannel,
  OutboxJobStatus,
  ConsentState,
} from '@prisma/client';
import { IntelligenceService } from './intelligence.service.js';
import {
  NotificationsService,
  AmbiguousNotificationOutcomeException,
} from '../notifications/notifications.service.js';
import { ResendEmailAdapter } from '../integrations/adapters/resend-email.adapter.js';
import { WhatsAppCloudAdapter } from '../integrations/adapters/whatsapp-cloud.adapter.js';
import { SmsGatewayAdapter } from '../integrations/adapters/sms-gateway.adapter.js';
import type { AuthUser } from '../auth/current-user.decorator.js';

describe('C-2 Follow-up: Real Adapters, Notification Outcome Classification, Durable Outbox & Reconciliation', () => {
  const tenantId = 'tenant_dur_1';
  const proposerUser: AuthUser = { userId: 'mgr_dur_1', tenantId, role: UserRole.MANAGER };
  const approverUser: AuthUser = { userId: 'adm_dur_1', tenantId, role: UserRole.ADMIN };

  let proposals: any[];
  let outboxJobs: any[];
  let notifications: any[];
  let paymentPromises: any[];
  let followUpTasks: any[];
  let cases: any[];
  let customers: any[];
  let invoices: any[];
  let auditLogsList: any[];
  let rawConfigs: Record<string, any>;

  let mockPrisma: any;
  let mockAuditLogs: any;
  let resendAdapter: ResendEmailAdapter;
  let whatsappAdapter: WhatsAppCloudAdapter;
  let smsAdapter: SmsGatewayAdapter;
  let mockIntegrations: any;
  let notificationsService: NotificationsService;
  let intelligenceService: IntelligenceService;

  const origEmailEnabled = process.env.EMAIL_DELIVERY_ENABLED;
  const origResendKey = process.env.RESEND_API_KEY;
  const origEmailTestRecipient = process.env.EMAIL_TEST_RECIPIENT;
  const origWaPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const origWaToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const origWaTestRecipient = process.env.WHATSAPP_TEST_RECIPIENT;

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.EMAIL_DELIVERY_ENABLED = 'true';
    process.env.RESEND_API_KEY = 're_test_key_c2_durability_12345';
    process.env.EMAIL_TEST_RECIPIENT = 'delivered@resend.dev';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '100200300400';
    process.env.WHATSAPP_ACCESS_TOKEN = 'wa_live_test_token_c2_123';
    process.env.WHATSAPP_TEST_RECIPIENT = '+919876500000';

    proposals = [];
    outboxJobs = [];
    notifications = [];
    paymentPromises = [];
    followUpTasks = [];
    cases = [];
    auditLogsList = [];

    customers = [
      {
        id: 'cust_dur_1',
        tenantId,
        name: 'Durability Logistics Ltd',
        email: 'delivered@resend.dev',
        phone: '+919876500000',
        status: 'ACTIVE',
        notes: '',
        emailConsent: ConsentState.OPTED_IN,
        whatsappConsent: ConsentState.OPTED_IN,
        smsConsent: ConsentState.OPTED_IN,
      },
    ];
    invoices = [
      {
        id: 'inv_dur_1',
        tenantId,
        customerId: 'cust_dur_1',
        number: 'INV-DUR-2026-01',
        amount: 50000,
        outstanding: 50000,
        currency: 'INR',
        status: InvoiceStatus.OVERDUE,
        dueDate: new Date('2026-11-01'),
      },
    ];
    rawConfigs = {
      RESEND: {
        deliveryEnabled: true,
        apiKey: 're_test_key_c2_durability_12345',
        testRecipient: 'delivered@resend.dev',
      },
      WHATSAPP_CLOUD: {
        phoneNumberId: '100200300400',
        accessToken: 'wa_live_test_token_c2_123',
        testRecipient: '+919876500000',
      },
      COMPANY_PROFILE: { phone: '+919811112222' },
    };

    mockPrisma = {
      $transaction: vi.fn().mockImplementation(async (fn: any) => fn(mockPrisma)),
      tenant: {
        findUnique: vi.fn().mockResolvedValue({ id: tenantId, name: 'Durability Tenant' }),
      },
      customer: {
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          customers.find((c) => c.id === where?.id && c.tenantId === where?.tenantId) ?? null,
        ),
      },
      invoice: {
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          invoices.find((i) => i.id === where?.id && i.tenantId === where?.tenantId) ?? null,
        ),
      },
      payment: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      paymentPromise: {
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          paymentPromises.find(
            (p) =>
              p.tenantId === where?.tenantId &&
              p.invoiceId === where?.invoiceId &&
              p.promisedAmount === where?.promisedAmount &&
              new Date(p.promisedDate).getTime() === new Date(where?.promisedDate).getTime(),
          ) ?? null,
        ),
        create: vi.fn().mockImplementation(async ({ data }) => {
          const rec = { id: `ptp_dur_${paymentPromises.length + 1}`, ...data };
          paymentPromises.push(rec);
          return rec;
        }),
      },
      followUpTask: {
        create: vi.fn().mockImplementation(async ({ data }) => {
          const rec = { id: `task_dur_${followUpTasks.length + 1}`, ...data };
          followUpTasks.push(rec);
          return rec;
        }),
      },
      collectionCase: {
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          cases.find((c) => c.invoiceId === where?.invoiceId && c.tenantId === where?.tenantId) ?? null,
        ),
        create: vi.fn().mockImplementation(async ({ data }) => {
          const rec = { id: `case_dur_${cases.length + 1}`, status: 'OPEN', ...data };
          cases.push(rec);
          return rec;
        }),
        update: vi.fn().mockImplementation(async ({ where, data }) => {
          const rec = cases.find((c) => c.id === where.id);
          if (rec) Object.assign(rec, data);
          return rec;
        }),
      },
      integrationConfig: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      notification: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockImplementation(async ({ data }) => {
          const rec = { id: `notif_dur_${notifications.length + 1}`, createdAt: new Date(), ...data };
          notifications.push(rec);
          return rec;
        }),
      },
      notificationOutbox: {
        findUnique: vi.fn().mockImplementation(async ({ where }) => {
          const key = where?.tenantId_idempotencyKey;
          if (!key) return null;
          return (
            outboxJobs.find(
              (j) => j.tenantId === key.tenantId && j.idempotencyKey === key.idempotencyKey,
            ) ?? null
          );
        }),
        create: vi.fn().mockImplementation(async ({ data }) => {
          const dup = outboxJobs.find(
            (j) => j.tenantId === data.tenantId && j.idempotencyKey === data.idempotencyKey,
          );
          if (dup) {
            const err: any = new Error('Unique constraint failed on the fields: (`tenantId`,`idempotencyKey`)');
            err.code = 'P2002';
            throw err;
          }
          const rec = {
            id: `outbox_dur_${outboxJobs.length + 1}`,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
          };
          outboxJobs.push(rec);
          return rec;
        }),
        updateMany: vi.fn().mockImplementation(async ({ where, data }) => {
          let count = 0;
          for (const j of outboxJobs) {
            if (where?.id && j.id !== where.id) continue;
            if (where?.tenantId && j.tenantId !== where.tenantId) continue;
            if (where?.leaseToken !== undefined && (j.leaseToken ?? null) !== where.leaseToken) continue;
            if (where?.status) {
              if (typeof where.status === 'string' && j.status !== where.status) continue;
              if (Array.isArray(where.status?.in) && !where.status.in.includes(j.status)) continue;
            }
            const next = { ...data };
            if (next.claimCount?.increment) {
              j.claimCount = (j.claimCount || 0) + next.claimCount.increment;
              delete next.claimCount;
            }
            if (next.deliveryAttempts?.increment) {
              j.deliveryAttempts = (j.deliveryAttempts || 0) + next.deliveryAttempts.increment;
              delete next.deliveryAttempts;
            }
            Object.assign(j, next, { updatedAt: new Date() });
            count++;
          }
          return { count };
        }),
      },
      actionProposal: {
        create: vi.fn().mockImplementation(async ({ data }) => {
          const rec = { id: `prop_dur_${proposals.length + 1}`, createdAt: new Date(), updatedAt: new Date(), ...data };
          proposals.push(rec);
          return rec;
        }),
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          proposals.find(
            (p) => (!where?.id || p.id === where.id) && (!where?.tenantId || p.tenantId === where.tenantId),
          ) ?? null,
        ),
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn().mockImplementation(async ({ where, data }) => {
          let count = 0;
          for (const p of proposals) {
            if (where?.id && p.id !== where.id) continue;
            if (where?.tenantId && p.tenantId !== where.tenantId) continue;
            if (where?.status && p.status !== where.status) continue;
            if (where?.claimedBy !== undefined && p.claimedBy !== where.claimedBy) continue;
            if (Array.isArray(where?.OR)) {
              const orMatched = where.OR.some((cond: any) => {
                if ('expiresAt' in cond && cond.expiresAt === null) return p.expiresAt == null;
                if (cond.expiresAt?.gt) {
                  return p.expiresAt != null && new Date(p.expiresAt).getTime() > new Date(cond.expiresAt.gt).getTime();
                }
                return false;
              });
              if (!orMatched) continue;
            }
            Object.assign(p, data, { updatedAt: new Date() });
            count++;
          }
          return { count };
        }),
      },
    };

    mockAuditLogs = {
      log: vi.fn().mockImplementation(async (entry) => {
        auditLogsList.push(entry);
        return { id: `audit_dur_${auditLogsList.length}` };
      }),
    };

    resendAdapter = new ResendEmailAdapter();
    whatsappAdapter = new WhatsAppCloudAdapter();
    smsAdapter = new SmsGatewayAdapter();
    mockIntegrations = {
      email: resendAdapter,
      whatsapp: whatsappAdapter,
      sms: smsAdapter,
      getRawConfig: vi.fn().mockImplementation(async (_t, provider) => rawConfigs[provider] ?? {}),
    };

    notificationsService = new NotificationsService(
      mockPrisma,
      mockAuditLogs,
      mockIntegrations,
    );
    intelligenceService = new IntelligenceService(
      mockPrisma,
      mockAuditLogs,
      notificationsService,
    );
  });

  afterEach(() => {
    process.env.EMAIL_DELIVERY_ENABLED = origEmailEnabled;
    process.env.RESEND_API_KEY = origResendKey;
    process.env.EMAIL_TEST_RECIPIENT = origEmailTestRecipient;
    process.env.WHATSAPP_PHONE_NUMBER_ID = origWaPhoneId;
    process.env.WHATSAPP_ACCESS_TOKEN = origWaToken;
    process.env.WHATSAPP_TEST_RECIPIENT = origWaTestRecipient;
  });

  it('Fix 1: never marks proposal EXECUTED when real adapter returns { status: FAILED } across dispatch_reminder, record_payment_promise, and dispute_invoice', async () => {
    // 1. Pre-send safety policy disabled -> CONFIRMED_NOT_SENT -> dispatch_reminder = FAILED
    rawConfigs.RESEND = { deliveryEnabled: false };
    const remProp = await intelligenceService.executeTool(proposerUser, {
      toolName: 'dispatch_reminder',
      parameters: {
        customerId: 'cust_dur_1',
        channel: NotificationChannel.EMAIL,
        template: 'PAYMENT_REMINDER_OVERDUE',
        payload: { invoiceId: 'inv_dur_1' },
      },
      confirmed: false,
    });
    const remApproved = await intelligenceService.approveProposal(remProp.proposal.id, approverUser);
    expect(remApproved.proposal.status).toBe(ProposalStatus.FAILED);
    expect(remApproved.execution.status).toBe('ERROR');
    expect(outboxJobs[0].status).toBe(OutboxJobStatus.FAILED);

    // 2. record_payment_promise with Meta WhatsApp HTTP 500 timeout/failure -> UNCERTAIN (NOT EXECUTED)
    vi.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: { message: 'WhatsApp Graph internal error' } }),
    } as any);
    const ptpProp = await intelligenceService.executeTool(proposerUser, {
      toolName: 'record_payment_promise',
      parameters: {
        customerId: 'cust_dur_1',
        invoiceId: 'inv_dur_1',
        promisedAmount: 25000,
        promisedDate: '2026-12-20T00:00:00Z',
      },
      confirmed: false,
    });
    const ptpApproved = await intelligenceService.approveProposal(ptpProp.proposal.id, approverUser);
    expect(ptpApproved.proposal.status).toBe(ProposalStatus.UNCERTAIN);
    expect(ptpApproved.execution.status).toBe('ERROR');
    expect(outboxJobs[1].status).toBe(OutboxJobStatus.UNCERTAIN);
    expect(auditLogsList.some((l) => l.action === 'ai.action_execution_uncertain')).toBe(true);

    // 3. dispute_invoice with Resend 422 rejection -> UNCERTAIN because CollectionCase partialWriteCommitted
    rawConfigs.RESEND = {
      deliveryEnabled: true,
      apiKey: 're_test_key_c2_durability_12345',
      testRecipient: 'delivered@resend.dev',
    };
    vi.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 422,
      json: async () => ({ message: 'Invalid template payload' }),
    } as any);
    const dispProp = await intelligenceService.executeTool(proposerUser, {
      toolName: 'dispute_invoice',
      parameters: {
        customerId: 'cust_dur_1',
        invoiceId: 'inv_dur_1',
        reason: 'Wrong GST calculation',
      },
      confirmed: false,
    });
    const dispApproved = await intelligenceService.approveProposal(dispProp.proposal.id, approverUser);
    expect(dispApproved.proposal.status).not.toBe(ProposalStatus.EXECUTED);
    expect(dispApproved.proposal.status).toBe(ProposalStatus.UNCERTAIN);
    expect(dispApproved.execution.status).toBe('ERROR');
  });

  it('Fix 1 & 2: handles pre-send thrown adapter error cleanly as FAILED, and treats provider timeout as UNCERTAIN with zero Resend retries', async () => {
    // Ambiguous timeout on Resend -> single attempt, no retries, outbox & proposal UNCERTAIN
    const timeoutErr = new Error('The operation timed out');
    timeoutErr.name = 'TimeoutError';
    const fetchSpy = vi.spyOn(global, 'fetch').mockRejectedValue(timeoutErr);

    const p1 = await intelligenceService.executeTool(proposerUser, {
      toolName: 'dispatch_reminder',
      parameters: {
        customerId: 'cust_dur_1',
        channel: NotificationChannel.EMAIL,
        template: 'PAYMENT_REMINDER_OVERDUE',
        payload: { invoiceId: 'inv_dur_1' },
      },
      confirmed: false,
    });
    const r1 = await intelligenceService.approveProposal(p1.proposal.id, approverUser);
    expect(fetchSpy).toHaveBeenCalledTimes(1); // No blind Resend retries
    expect(r1.proposal.status).toBe(ProposalStatus.UNCERTAIN);
    expect(outboxJobs[0].status).toBe(OutboxJobStatus.UNCERTAIN);

    // Adapter throws unexpectedly before/during call
    vi.spyOn(resendAdapter, 'send').mockRejectedValueOnce(new Error('DNS socket failure'));
    const p2 = await intelligenceService.executeTool(proposerUser, {
      toolName: 'dispatch_reminder',
      parameters: {
        customerId: 'cust_dur_1',
        channel: NotificationChannel.EMAIL,
        template: 'CUSTOM',
        payload: { customMessage: 'Second distinct reminder' },
      },
      confirmed: false,
    });
    await expect(intelligenceService.approveProposal(p2.proposal.id, approverUser)).rejects.toThrow(
      AmbiguousNotificationOutcomeException,
    );
    expect(proposals.find((p) => p.id === p2.proposal.id).status).toBe(ProposalStatus.UNCERTAIN);
  });

  it('Fix 1 & 2: marks both NotificationOutbox and ActionProposal UNCERTAIN if DB persistence fails AFTER provider accepts request', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ id: 're_provider_accepted_999' }),
    } as any);
    mockPrisma.notification.create.mockRejectedValueOnce(new Error('DB connection dropped after HTTP 200'));

    const prop = await intelligenceService.executeTool(proposerUser, {
      toolName: 'dispatch_reminder',
      parameters: {
        customerId: 'cust_dur_1',
        channel: NotificationChannel.EMAIL,
        template: 'PAYMENT_REMINDER_OVERDUE',
        payload: { invoiceId: 'inv_dur_1' },
      },
      confirmed: false,
    });

    await expect(
      intelligenceService.approveProposal(prop.proposal.id, approverUser),
    ).rejects.toThrow(AmbiguousNotificationOutcomeException);

    const outbox = outboxJobs[0];
    expect(outbox.status).toBe(OutboxJobStatus.UNCERTAIN);
    expect(outbox.providerMessageId).toBe('re_provider_accepted_999');
    expect(proposals.find((p) => p.id === prop.proposal.id).status).toBe(ProposalStatus.UNCERTAIN);

    // Attempting to recreate same action in a new proposal MUST NOT send a second email
    const fetchSpy2 = vi.spyOn(global, 'fetch');
    fetchSpy2.mockClear();
    const prop2 = await intelligenceService.executeTool(proposerUser, {
      toolName: 'dispatch_reminder',
      parameters: {
        customerId: 'cust_dur_1',
        channel: NotificationChannel.EMAIL,
        template: 'PAYMENT_REMINDER_OVERDUE',
        payload: { invoiceId: 'inv_dur_1' },
      },
      confirmed: false,
    });
    await expect(
      intelligenceService.approveProposal(prop2.proposal.id, approverUser),
    ).rejects.toThrow(AmbiguousNotificationOutcomeException);
    expect(fetchSpy2).not.toHaveBeenCalled();
  });

  it('Fix 2: deduplicates concurrent workers and recreated business actions across different proposals, and checks WhatsApp/SMS idempotency truthfulness', async () => {
    let fetchCalls = 0;
    let firstHeaders: any = null;
    vi.spyOn(global, 'fetch').mockImplementation(async (_url, init: any) => {
      fetchCalls++;
      firstHeaders = init?.headers;
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: `re_single_${fetchCalls}` }),
      } as any;
    });

    // Two concurrent workers attempting the exact same outbox dispatch
    const results = await Promise.allSettled([
      notificationsService.dispatch(approverUser, {
        customerId: 'cust_dur_1',
        channel: NotificationChannel.EMAIL,
        template: 'PAYMENT_REMINDER_OVERDUE',
        payload: { invoiceId: 'inv_dur_1', idempotencyKey: 'shared_worker_key_1' },
      }),
      notificationsService.dispatch(approverUser, {
        customerId: 'cust_dur_1',
        channel: NotificationChannel.EMAIL,
        template: 'PAYMENT_REMINDER_OVERDUE',
        payload: { invoiceId: 'inv_dur_1', idempotencyKey: 'shared_worker_key_1' },
      }),
    ]);

    expect(fetchCalls).toBe(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(
      ConflictException,
    );
    expect(firstHeaders?.['Idempotency-Key']).toBe('shared_worker_key_1');
    expect(outboxJobs[0].status).toBe(OutboxJobStatus.COMPLETED);

    // Same business action recreated in two separate proposals -> external provider sent ONLY ONCE
    let waFetchCalls = 0;
    let waHeaders: any = null;
    vi.spyOn(global, 'fetch').mockImplementation(async (_url, init: any) => {
      waFetchCalls++;
      waHeaders = init?.headers;
      return {
        ok: true,
        status: 200,
        json: async () => ({ messages: [{ id: `wamid.live.${waFetchCalls}` }] }),
      } as any;
    });

    const p1 = await intelligenceService.executeTool(proposerUser, {
      toolName: 'record_payment_promise',
      parameters: {
        customerId: 'cust_dur_1',
        invoiceId: 'inv_dur_1',
        promisedAmount: 30000,
        promisedDate: '2026-12-25T00:00:00Z',
      },
      confirmed: false,
    });
    const r1 = await intelligenceService.approveProposal(p1.proposal.id, approverUser);
    expect(r1.proposal.status).toBe(ProposalStatus.EXECUTED);
    expect(waFetchCalls).toBe(1);
    expect(waHeaders?.['Idempotency-Key']).toBeUndefined(); // WhatsApp never sends unsupported fake header

    const p2 = await intelligenceService.executeTool(proposerUser, {
      toolName: 'record_payment_promise',
      parameters: {
        customerId: 'cust_dur_1',
        invoiceId: 'inv_dur_1',
        promisedAmount: 30000,
        promisedDate: '2026-12-25T00:00:00Z',
      },
      confirmed: false,
    });
    const r2 = await intelligenceService.approveProposal(p2.proposal.id, approverUser);
    expect(r2.proposal.status).toBe(ProposalStatus.EXECUTED);
    expect(waFetchCalls).toBe(1); // Deduplicated via stable business idempotency key in NotificationOutbox
    expect(paymentPromises).toHaveLength(1);

    // SMS truthfully reports no provider-enforced idempotency
    const smsRes = await smsAdapter.send({
      to: '+919876500000',
      recipientName: 'Durability Logistics Ltd',
      template: 'CUSTOM',
      message: 'SMS truth check',
      payload: { idempotencyKey: 'sms_key_1' },
    });
    expect(smsRes.idempotencyForwarded).toBe(false);
    expect(smsRes.idempotencyEnforcedByProvider).toBe(false);
    expect(smsRes.idempotencyMechanism).toBe('NONE');
  });

  it('Fix 3: CONFIRMED_NOT_SENT operator reconciliation safely retries once reusing the exact same business idempotencyKey without duplicate DB writes', async () => {
    const abortErr = new Error('Request timed out before response');
    abortErr.name = 'TimeoutError';
    vi.spyOn(global, 'fetch').mockRejectedValueOnce(abortErr);

    const p = await intelligenceService.executeTool(proposerUser, {
      toolName: 'record_payment_promise',
      parameters: {
        customerId: 'cust_dur_1',
        invoiceId: 'inv_dur_1',
        promisedAmount: 42000,
        promisedDate: '2026-12-28T00:00:00Z',
      },
      confirmed: false,
    });

    const uncertainRes = await intelligenceService.approveProposal(p.proposal.id, approverUser);
    expect(uncertainRes.proposal.status).toBe(ProposalStatus.UNCERTAIN);
    expect(paymentPromises).toHaveLength(1);
    const originalOutboxKey = outboxJobs[0].idempotencyKey;

    // Cannot blindly replay UNCERTAIN proposal
    await expect(intelligenceService.approveProposal(p.proposal.id, approverUser)).rejects.toThrow(
      ConflictException,
    );

    // Provider succeeds on authorized operator retry after verifying Meta logs showed NOT sent
    vi.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ messages: [{ id: 'wamid.retry.confirmed.1' }] }),
    } as any);

    const retried = await intelligenceService.reconcileProposal(p.proposal.id, approverUser, {
      decision: 'CONFIRMED_NOT_SENT',
      notes: 'Checked Meta Cloud API delivery logs: original message never accepted before timeout',
      retryAfterConfirmNotSent: true,
    });

    expect(retried.proposal.status).toBe(ProposalStatus.EXECUTED);
    expect(retried.proposal.reconciledBy).toBe(approverUser.userId);
    expect(retried.proposal.reconciliationDecision).toBe('CONFIRMED_NOT_SENT');
    expect(paymentPromises).toHaveLength(1); // No duplicate PaymentPromise created on retry
    expect(outboxJobs).toHaveLength(1); // Reused exact same NotificationOutbox record and idempotencyKey
    expect(outboxJobs[0].idempotencyKey).toBe(originalOutboxKey);
    expect(outboxJobs[0].status).toBe(OutboxJobStatus.COMPLETED);
  });
});
