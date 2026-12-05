import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  PrismaClient,
  ProposalStatus,
  UserRole,
  ActionRisk,
  NotificationChannel,
  ConsentState,
  InvoiceStatus,
  OutboxJobStatus,
} from '@prisma/client';
import { IntelligenceService } from './intelligence.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';

const testDbUrl = process.env.TEST_DATABASE_URL || '';

function assertSafeTestDatabaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const dbName = parsed.pathname.replace(/^\//, '').split('/')[0];
  if (!dbName || dbName === 'mycashflo' || dbName === 'postgres' || !dbName.toLowerCase().includes('test')) {
    throw new Error(
      `SAFETY ABORT: Refusing to execute PostgreSQL concurrency test on database "${dbName}".`,
    );
  }
  return dbName;
}

describe.runIf(Boolean(testDbUrl))(
  'C-2 PostgreSQL Live Concurrency & Durability: ActionProposal + NotificationOutbox',
  () => {
    let prisma: PrismaClient;
    let service: IntelligenceService;
    let notificationsService: NotificationsService;
    let tenantId: string;
    let userId1: string;
    let userId2: string;
    let customerId: string;
    let invoiceId: string;
    let customerCreateCalls = 0;
    let emailSendCalls = 0;
    let failEmailWithTimeout = false;

    beforeAll(async () => {
      assertSafeTestDatabaseUrl(testDbUrl);
      prisma = new PrismaClient({ datasources: { db: { url: testDbUrl } } });
      await prisma.$connect();

      const ts = Date.now();
      const t = await prisma.tenant.create({
        data: { name: `C2 PG Concurrency ${ts}`, slug: `c2-pg-test-${ts}` },
      });
      tenantId = t.id;
      const u1 = await prisma.user.create({
        data: {
          tenantId,
          email: `c2-p1-${ts}@test.local`,
          name: 'Proposer',
          passwordHash: 'hash',
          role: UserRole.MANAGER,
        },
      });
      const u2 = await prisma.user.create({
        data: {
          tenantId,
          email: `c2-p2-${ts}@test.local`,
          name: 'Approver',
          passwordHash: 'hash',
          role: UserRole.ADMIN,
        },
      });
      userId1 = u1.id;
      userId2 = u2.id;

      const c = await prisma.customer.create({
        data: {
          tenantId,
          name: 'PG Test Customer',
          phone: `+9198${ts.toString().slice(-8)}`,
          email: `delivered+${ts}@resend.dev`,
          status: 'ACTIVE',
          emailConsent: ConsentState.OPTED_IN,
          whatsappConsent: ConsentState.OPTED_IN,
          smsConsent: ConsentState.OPTED_IN,
        },
      });
      customerId = c.id;

      const inv = await prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          number: `INV-PG-${ts}`,
          amount: 10000,
          outstanding: 10000,
          status: InvoiceStatus.OVERDUE,
          issueDate: new Date('2026-10-01'),
          dueDate: new Date('2026-11-01'),
        },
      });
      invoiceId = inv.id;

      const auditLogs = { log: async () => ({ id: 'audit' }) } as any;
      const integrations = {
        getRawConfig: async () => ({}),
        email: {
          send: async (input: any) => {
            emailSendCalls++;
            if (failEmailWithTimeout) {
              return {
                messageId: `msg_err_${Date.now()}`,
                provider: 'RESEND',
                status: 'FAILED',
                outcomeClass: 'UNCERTAIN',
                isSimulated: false,
                error: 'Resend API request timed out',
                raw: { networkError: true, isTimeout: true, ambiguousOutcome: true },
              };
            }
            return {
              messageId: `re_pg_${emailSendCalls}_${input.idempotencyKey?.slice(-8) ?? ''}`,
              provider: 'RESEND',
              status: 'SENT',
              outcomeClass: 'SENT',
              isSimulated: false,
              idempotencyForwarded: Boolean(input.idempotencyKey),
              idempotencyEnforcedByProvider: false,
            };
          },
        },
      } as any;

      notificationsService = new NotificationsService(prisma as any, auditLogs, integrations);
      service = new IntelligenceService(prisma as any, auditLogs, notificationsService);

      const origCreate = prisma.customer.create.bind(prisma.customer);
      (prisma.customer as any).create = async (args: any) => {
        customerCreateCalls++;
        return origCreate(args);
      };
    });

    afterAll(async () => {
      if (prisma && tenantId) {
        await prisma.notificationOutbox.deleteMany({ where: { tenantId } }).catch(() => {});
        await prisma.notification.deleteMany({ where: { tenantId } }).catch(() => {});
        await prisma.actionProposal.deleteMany({ where: { tenantId } }).catch(() => {});
        await prisma.invoice.deleteMany({ where: { tenantId } }).catch(() => {});
        await prisma.customer.deleteMany({ where: { tenantId } }).catch(() => {});
        await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
        await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
        await prisma.$disconnect();
      }
    });

    it('allows only one concurrent approveProposal in real PostgreSQL for the same PENDING proposal', async () => {
      const proposer = { userId: userId1, tenantId, role: UserRole.MANAGER };
      const approver = { userId: userId2, tenantId, role: UserRole.ADMIN };

      const proposal = await prisma.actionProposal.create({
        data: {
          tenantId,
          actionType: 'create_customer',
          toolName: 'create_customer',
          parameters: { name: 'Race Safe Corp', phone: `+9197${Date.now().toString().slice(-8)}` },
          summary: 'Concurrency test customer',
          riskLevel: ActionRisk.MEDIUM,
          status: ProposalStatus.PENDING,
          proposedBy: proposer.userId,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });

      const results = await Promise.allSettled([
        service.approveProposal(proposal.id, approver),
        service.approveProposal(proposal.id, approver),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(customerCreateCalls).toBe(1);
    });

    it('prevents concurrent outbox workers and recreated proposals from sending duplicate emails in real PostgreSQL', async () => {
      const manager = { userId: userId1, tenantId, role: UserRole.MANAGER };
      const admin = { userId: userId2, tenantId, role: UserRole.ADMIN };
      const callsBefore = emailSendCalls;

      // 1. Two concurrent NotificationsService workers using same idempotencyKey
      const sharedKey = `pg_concurrent_key_${Date.now()}`;
      const race = await Promise.allSettled([
        notificationsService.dispatch(admin, {
          customerId,
          channel: NotificationChannel.EMAIL,
          template: 'PAYMENT_REMINDER_OVERDUE',
          payload: { invoiceId, idempotencyKey: sharedKey },
        }),
        notificationsService.dispatch(admin, {
          customerId,
          channel: NotificationChannel.EMAIL,
          template: 'PAYMENT_REMINDER_OVERDUE',
          payload: { invoiceId, idempotencyKey: sharedKey },
        }),
      ]);
      expect(emailSendCalls - callsBefore).toBe(1);
      expect(race.some((r) => r.status === 'fulfilled')).toBe(true);

      // 2. Two distinct proposals recreating the same reminder business action
      const p1 = await service.executeTool(manager, {
        toolName: 'dispatch_reminder',
        parameters: {
          customerId,
          channel: NotificationChannel.EMAIL,
          template: 'CUSTOM',
          payload: { customMessage: 'PG Dedup Business Action' },
        },
        confirmed: false,
      });
      const r1 = await service.approveProposal(p1.proposal.id, admin);
      expect(r1.proposal.status).toBe(ProposalStatus.EXECUTED);
      expect(emailSendCalls - callsBefore).toBe(2);

      const p2 = await service.executeTool(manager, {
        toolName: 'dispatch_reminder',
        parameters: {
          customerId,
          channel: NotificationChannel.EMAIL,
          template: 'CUSTOM',
          payload: { customMessage: 'PG Dedup Business Action' },
        },
        confirmed: false,
      });
      const r2 = await service.approveProposal(p2.proposal.id, admin);
      expect(r2.proposal.status).toBe(ProposalStatus.EXECUTED);
      expect(emailSendCalls - callsBefore).toBe(2); // Zero second email sent!
    });

    it('recovers stale EXECUTING leases, preserves live leases, blocks legacy CHOTU_AI, and reconciles CONFIRMED_NOT_SENT retries in PostgreSQL', async () => {
      const admin = { userId: userId2, tenantId, role: UserRole.ADMIN };
      const manager = { userId: userId1, tenantId, role: UserRole.MANAGER };

      // Legacy CHOTU_AI proposal blocked even if present in DB
      const legacy = await prisma.actionProposal.create({
        data: {
          tenantId,
          actionType: 'create_customer',
          toolName: 'create_customer',
          parameters: { name: 'Legacy Blocked', phone: '+919988776655' },
          summary: 'Legacy CHOTU_AI',
          riskLevel: ActionRisk.MEDIUM,
          status: ProposalStatus.PENDING,
          proposedBy: 'CHOTU_AI',
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await expect(service.approveProposal(legacy.id, admin)).rejects.toThrow();

      // Stale EXECUTING vs live EXECUTING
      const stale = await prisma.actionProposal.create({
        data: {
          tenantId,
          actionType: 'dispatch_reminder',
          toolName: 'dispatch_reminder',
          parameters: {
            customerId,
            channel: NotificationChannel.EMAIL,
            template: 'CUSTOM',
            payload: { customMessage: 'PG Stale Crash Test' },
          },
          summary: 'Stale crash proposal',
          riskLevel: ActionRisk.MEDIUM,
          status: ProposalStatus.EXECUTING,
          proposedBy: manager.userId,
          reviewedBy: admin.userId,
          executingStartedAt: new Date(Date.now() - 120_000),
          leaseExpiresAt: new Date(Date.now() - 30_000),
          claimedBy: 'exec_dead_worker_pg',
        },
      });
      const live = await prisma.actionProposal.create({
        data: {
          tenantId,
          actionType: 'dispatch_reminder',
          toolName: 'dispatch_reminder',
          parameters: {
            customerId,
            channel: NotificationChannel.EMAIL,
            template: 'CUSTOM',
            payload: { customMessage: 'PG Live Lease Test' },
          },
          summary: 'Live lease proposal',
          riskLevel: ActionRisk.MEDIUM,
          status: ProposalStatus.EXECUTING,
          proposedBy: manager.userId,
          reviewedBy: admin.userId,
          executingStartedAt: new Date(),
          leaseExpiresAt: new Date(Date.now() + 120_000),
          claimedBy: 'exec_live_worker_pg',
        },
      });

      const rec = await service.recoverStaleExecutingProposals(tenantId);
      expect(rec.recoveredIds).toContain(stale.id);
      expect(rec.recoveredIds).not.toContain(live.id);

      const liveRow = await prisma.actionProposal.findUnique({ where: { id: live.id } });
      expect(liveRow?.status).toBe(ProposalStatus.EXECUTING);

      // Timeout proposal -> UNCERTAIN -> CONFIRMED_NOT_SENT retry reusing same outbox row
      failEmailWithTimeout = true;
      const pTimeout = await service.executeTool(manager, {
        toolName: 'dispatch_reminder',
        parameters: {
          customerId,
          channel: NotificationChannel.EMAIL,
          template: 'CUSTOM',
          payload: { customMessage: 'PG Timeout Reconcile Retry' },
        },
        confirmed: false,
      });
      const uncertainOutcome = await service.approveProposal(pTimeout.proposal.id, admin);
      expect(uncertainOutcome.proposal.status).toBe(ProposalStatus.UNCERTAIN);

      failEmailWithTimeout = false;
      const retried = await service.reconcileProposal(pTimeout.proposal.id, admin, {
        decision: 'CONFIRMED_NOT_SENT',
        notes: 'Confirmed in provider console that timed-out email was not delivered',
        retryAfterConfirmNotSent: true,
      });
      expect(retried.proposal.status).toBe(ProposalStatus.EXECUTED);
      expect(retried.proposal.reconciledBy).toBe(admin.userId);
      expect(retried.proposal.reconciliationDecision).toBe('CONFIRMED_NOT_SENT');
    });
  },
);
