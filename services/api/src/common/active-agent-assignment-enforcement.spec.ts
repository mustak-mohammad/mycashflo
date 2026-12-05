import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { AppController } from '../app.controller.js';
import { CustomersService } from '../customers/customers.service.js';
import { InvoicesService } from '../invoices/invoices.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { ReportsService } from '../reports/reports.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { VoiceService } from '../voice/voice.service.js';
import { CallsService } from '../calls/calls.service.js';
import { DocumentDeliveryService } from '../voice/document-delivery.service.js';
import { IntelligenceService } from '../intelligence/intelligence.service.js';
import { ChotuService } from '../chotu/chotu.service.js';
import type { AuthUser } from '../auth/current-user.decorator.js';

describe('Active AGENT Assignment Policy Across All Consumers', () => {
  const tenantId = 'tenant_active_policy';
  const agent1: AuthUser = { userId: 'agent_1', tenantId, role: UserRole.AGENT };
  const agent2: AuthUser = { userId: 'agent_2', tenantId, role: UserRole.AGENT };
  const adminUser: AuthUser = { userId: 'admin_1', tenantId, role: UserRole.ADMIN };
  const superAdminUser: AuthUser = { userId: 'sa_1', tenantId, role: UserRole.SUPER_ADMIN };

  const custTaskId = 'cust_via_task';
  const custCaseId = 'cust_via_case';

  let casesState: Array<{
    id: string;
    tenantId: string;
    customerId: string;
    invoiceId?: string;
    assignedTo: string | null;
    status: string;
    priority?: string;
    createdAt?: Date;
  }>;
  let tasksState: Array<{
    id: string;
    tenantId: string;
    customerId: string | null;
    collectionCaseId?: string | null;
    assignedTo: string | null;
    done: boolean;
    dueDate?: Date;
  }>;
  let callSessionsState: Array<{
    id: string;
    tenantId: string;
    customerId: string;
    collectionCaseId?: string | null;
    userId: string;
    livekitRoom?: string | null;
    startedAt: Date;
    endedAt?: Date | null;
  }>;

  let mockPrisma: any;
  let mockAuditLogs: any;
  let mockIntegrations: any;
  let mockPaymentsServiceForDoc: any;
  let mockNotificationsForIntel: any;

  let appController: AppController;
  let customersService: CustomersService;
  let invoicesService: InvoicesService;
  let paymentsService: PaymentsService;
  let reportsService: ReportsService;
  let notificationsService: NotificationsService;
  let voiceService: VoiceService;
  let callsService: CallsService;
  let documentDeliveryService: DocumentDeliveryService;
  let intelligenceService: IntelligenceService;
  let chotuService: ChotuService;

  const customersData = [
    {
      id: custTaskId,
      tenantId,
      name: 'Task Client Pvt Ltd',
      phone: '+919900112233',
      email: 'task@client.in',
      outstandingBalance: 15000,
      status: 'ACTIVE',
      notes: '',
      emailConsent: 'OPTED_IN',
      whatsappConsent: 'OPTED_IN',
      smsConsent: 'OPTED_IN',
      voiceConsent: 'OPTED_IN',
    },
    {
      id: custCaseId,
      tenantId,
      name: 'Case Client Pvt Ltd',
      phone: '+919900112244',
      email: 'case@client.in',
      outstandingBalance: 25000,
      status: 'ACTIVE',
      notes: '',
      emailConsent: 'OPTED_IN',
      whatsappConsent: 'OPTED_IN',
      smsConsent: 'OPTED_IN',
      voiceConsent: 'OPTED_IN',
    },
  ];

  const invoicesData = [
    {
      id: 'inv_task',
      tenantId,
      customerId: custTaskId,
      number: 'INV-TASK-01',
      amount: 15000,
      outstanding: 15000,
      currency: 'INR',
      status: 'OVERDUE',
      issueDate: new Date('2026-10-01'),
      dueDate: new Date('2026-10-15'),
      customer: customersData[0],
    },
    {
      id: 'inv_case',
      tenantId,
      customerId: custCaseId,
      number: 'INV-CASE-01',
      amount: 25000,
      outstanding: 25000,
      currency: 'INR',
      status: 'OVERDUE',
      issueDate: new Date('2026-10-01'),
      dueDate: new Date('2026-10-15'),
      customer: customersData[1],
    },
  ];

  const paymentsData = [
    {
      id: 'pay_task',
      tenantId,
      customerId: custTaskId,
      invoiceId: 'inv_task',
      amount: 1000,
      status: 'COMPLETED',
      method: 'UPI',
      paidAt: new Date('2026-11-01'),
      createdAt: new Date('2026-11-01'),
      customer: customersData[0],
      invoice: invoicesData[0],
    },
    {
      id: 'pay_case',
      tenantId,
      customerId: custCaseId,
      invoiceId: 'inv_case',
      amount: 2000,
      status: 'COMPLETED',
      method: 'UPI',
      paidAt: new Date('2026-11-01'),
      createdAt: new Date('2026-11-01'),
      customer: customersData[1],
      invoice: invoicesData[1],
    },
  ];

  beforeEach(() => {
    casesState = [
      {
        id: 'case_active_1',
        tenantId,
        customerId: custCaseId,
        invoiceId: 'inv_case',
        assignedTo: 'agent_1',
        status: 'OPEN',
        priority: 'HIGH',
        createdAt: new Date('2026-11-10'),
      },
    ];
    tasksState = [
      {
        id: 'task_active_1',
        tenantId,
        customerId: custTaskId,
        assignedTo: 'agent_1',
        done: false,
        dueDate: new Date('2026-12-10'),
      },
    ];
    callSessionsState = [
      {
        id: 'sess_case_cust',
        tenantId,
        customerId: custCaseId,
        collectionCaseId: 'case_active_1',
        userId: 'agent_1',
        livekitRoom: `mcf-${tenantId}-${custCaseId}-room1`,
        startedAt: new Date(),
        endedAt: null,
      },
      {
        id: 'sess_task_cust',
        tenantId,
        customerId: custTaskId,
        userId: 'agent_1',
        livekitRoom: `mcf-${tenantId}-${custTaskId}-room1`,
        startedAt: new Date(),
        endedAt: null,
      },
    ];

    const filterCustomerIdWhere = (rowCustomerId: string, where: any) => {
      if (!where?.customerId) return true;
      if (typeof where.customerId === 'string') return rowCustomerId === where.customerId;
      if (Array.isArray(where.customerId?.in)) return where.customerId.in.includes(rowCustomerId);
      return true;
    };

    mockPrisma = {
      tenant: {
        findUnique: vi.fn().mockResolvedValue({ id: tenantId, name: 'Active Policy Tenant' }),
      },
      collectionCase: {
        findMany: vi.fn().mockImplementation(async ({ where } = {}) =>
          casesState.filter((c) => {
            if (where?.tenantId && c.tenantId !== where.tenantId) return false;
            if (where?.assignedTo && c.assignedTo !== where.assignedTo) return false;
            if (where?.status?.in && !where.status.in.includes(c.status)) return false;
            return true;
          }),
        ),
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          casesState.find(
            (c) => (!where?.id || c.id === where.id) && (!where?.tenantId || c.tenantId === where.tenantId),
          ) ?? null,
        ),
        count: vi.fn().mockImplementation(async ({ where } = {}) =>
          casesState.filter(
            (c) =>
              (!where?.tenantId || c.tenantId === where.tenantId) &&
              (!where?.assignedTo || c.assignedTo === where.assignedTo) &&
              (!where?.status?.in || where.status.in.includes(c.status)),
          ).length,
        ),
      },
      followUpTask: {
        findMany: vi.fn().mockImplementation(async ({ where } = {}) =>
          tasksState.filter((t) => {
            if (where?.tenantId && t.tenantId !== where.tenantId) return false;
            if (where?.assignedTo && t.assignedTo !== where.assignedTo) return false;
            if (where?.done !== undefined && t.done !== where.done) return false;
            if (where?.customerId?.not === null && t.customerId === null) return false;
            return true;
          }),
        ),
        create: vi.fn().mockResolvedValue({ id: 'created_task' }),
      },
      customer: {
        findMany: vi.fn().mockImplementation(async ({ where } = {}) =>
          customersData.filter((c) => {
            if (where?.tenantId && c.tenantId !== where.tenantId) return false;
            if (Array.isArray(where?.id?.in)) return where.id.in.includes(c.id);
            return true;
          }),
        ),
        findFirst: vi.fn().mockImplementation(async ({ where }) => {
          const found = customersData.find(
            (c) =>
              (!where?.id || c.id === where.id) &&
              (!where?.tenantId || c.tenantId === where.tenantId),
          );
          if (!found) return null;
          return {
            ...found,
            invoices: invoicesData.filter((i) => i.customerId === found.id),
            payments: paymentsData.filter((p) => p.customerId === found.id),
          };
        }),
        count: vi.fn().mockImplementation(async ({ where } = {}) =>
          customersData.filter((c) => (!where?.tenantId || c.tenantId === where.tenantId)).length,
        ),
        update: vi.fn().mockResolvedValue({}),
      },
      invoice: {
        findMany: vi.fn().mockImplementation(async ({ where } = {}) =>
          invoicesData.filter(
            (i) =>
              (!where?.tenantId || i.tenantId === where.tenantId) &&
              filterCustomerIdWhere(i.customerId, where),
          ),
        ),
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          invoicesData.find(
            (i) => (!where?.id || i.id === where.id) && (!where?.tenantId || i.tenantId === where.tenantId),
          ) ?? null,
        ),
        count: vi.fn().mockImplementation(async ({ where } = {}) =>
          invoicesData.filter(
            (i) =>
              (!where?.tenantId || i.tenantId === where.tenantId) &&
              filterCustomerIdWhere(i.customerId, where),
          ).length,
        ),
        aggregate: vi.fn().mockImplementation(async ({ where } = {}) => {
          const rows = invoicesData.filter(
            (i) =>
              (!where?.tenantId || i.tenantId === where.tenantId) &&
              filterCustomerIdWhere(i.customerId, where),
          );
          const sum = rows.reduce((acc, r) => acc + r.outstanding, 0);
          return { _sum: { amount: sum, outstanding: sum }, _count: rows.length };
        }),
      },
      payment: {
        findMany: vi.fn().mockImplementation(async ({ where } = {}) =>
          paymentsData.filter(
            (p) =>
              (!where?.tenantId || p.tenantId === where.tenantId) &&
              filterCustomerIdWhere(p.customerId, where),
          ),
        ),
        count: vi.fn().mockImplementation(async ({ where } = {}) =>
          paymentsData.filter(
            (p) =>
              (!where?.tenantId || p.tenantId === where.tenantId) &&
              filterCustomerIdWhere(p.customerId, where),
          ).length,
        ),
        aggregate: vi.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
      paymentPromise: {
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
        create: vi.fn().mockResolvedValue({ id: 'ptp_1' }),
      },
      callSession: {
        findMany: vi.fn().mockImplementation(async ({ where } = {}) =>
          callSessionsState.filter(
            (s) =>
              (!where?.tenantId || s.tenantId === where.tenantId) &&
              filterCustomerIdWhere(s.customerId, where),
          ),
        ),
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          callSessionsState.find(
            (s) =>
              (!where?.id || s.id === where.id) &&
              (!where?.tenantId || s.tenantId === where.tenantId) &&
              (!where?.livekitRoom || s.livekitRoom === where.livekitRoom),
          ) ?? null,
        ),
        count: vi.fn().mockImplementation(async ({ where } = {}) =>
          callSessionsState.filter(
            (s) =>
              (!where?.tenantId || s.tenantId === where.tenantId) &&
              filterCustomerIdWhere(s.customerId, where),
          ).length,
        ),
        create: vi.fn().mockResolvedValue({ id: 'new_sess', startedAt: new Date() }),
        update: vi.fn().mockResolvedValue({}),
      },
      notification: {
        create: vi.fn().mockResolvedValue({ id: 'notif_1' }),
        update: vi.fn().mockResolvedValue({ id: 'notif_1' }),
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      documentDeliveryRequest: {
        create: vi.fn().mockResolvedValue({ id: 'dlv_1' }),
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      deliveryAttempt: {
        create: vi.fn().mockResolvedValue({ id: 'att_1' }),
      },
      actionProposal: {
        create: vi.fn().mockResolvedValue({ id: 'prop_1' }),
      },
      integrationConfig: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      voicePrompt: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };

    mockAuditLogs = { log: vi.fn().mockResolvedValue(undefined) };
    mockIntegrations = {
      getRawConfig: vi.fn().mockResolvedValue(null),
      whatsapp: { send: vi.fn().mockResolvedValue({ success: true, messageId: 'wa_1' }) },
      email: { send: vi.fn().mockResolvedValue({ success: true, messageId: 'em_1' }) },
      sms: { send: vi.fn().mockResolvedValue({ success: true, messageId: 'sms_1' }) },
    };
    mockPaymentsServiceForDoc = {
      createPaymentLink: vi.fn().mockResolvedValue({ shortUrl: 'https://rzp.io/test' }),
    };
    mockNotificationsForIntel = {
      dispatch: vi.fn().mockResolvedValue({ id: 'notif_1' }),
    };

    appController = new AppController(mockPrisma);
    customersService = new CustomersService(mockPrisma, mockAuditLogs);
    invoicesService = new InvoicesService(mockPrisma, mockAuditLogs);
    paymentsService = new PaymentsService(mockPrisma, mockAuditLogs, mockIntegrations);
    reportsService = new ReportsService(mockPrisma);
    notificationsService = new NotificationsService(mockPrisma, mockAuditLogs, mockIntegrations);
    voiceService = new VoiceService(
      {
        get: (k: string) =>
          k === 'LIVEKIT_URL'
            ? 'wss://lk.test'
            : k === 'LIVEKIT_API_KEY'
            ? 'lk_key'
            : k === 'LIVEKIT_API_SECRET'
            ? 'lk_secret_1234567890123456789012'
            : undefined,
      } as any,
      mockPrisma,
    );
    callsService = new CallsService(mockPrisma, undefined, mockAuditLogs, mockIntegrations);
    documentDeliveryService = new DocumentDeliveryService(
      mockPrisma,
      mockPaymentsServiceForDoc,
      mockIntegrations,
      mockAuditLogs,
    );
    intelligenceService = new IntelligenceService(
      mockPrisma,
      mockAuditLogs,
      mockNotificationsForIntel,
    );
    chotuService = new ChotuService(mockPrisma);
  });

  it('grants AGENT access across all consumers while FollowUpTask is done: false and CollectionCase is OPEN/IN_PROGRESS', async () => {
    expect((await customersService.findAll(agent1, {} as any)).data.map((c: any) => c.id)).toEqual([
      custTaskId,
      custCaseId,
    ]);
    expect((await invoicesService.findAll(agent1, {} as any)).data.map((i: any) => i.customerId)).toEqual([
      custTaskId,
      custCaseId,
    ]);
    expect((await paymentsService.findAll(agent1, {} as any)).data.map((p: any) => p.customerId)).toEqual([
      custTaskId,
      custCaseId,
    ]);
    expect((await reportsService.getLedger(agent1, { customerId: custTaskId })).data.length).toBeGreaterThan(0);
    expect((await appController.dashboard(agent1)).totalReceivables).toBe(40000);
    expect((await voiceService.getInitialGreeting(agent1, { customerId: custCaseId })).customerName).toBe(
      'Case Client Pvt Ltd',
    );
    expect(
      (
        await callsService.findAll(agent1, {})
      ).data.length,
    ).toBe(2);
    expect(
      (
        await intelligenceService.executeTool(agent1, {
          toolName: 'get_customer_balance',
          parameters: { customerId: custTaskId },
        })
      ).status,
    ).toBe('SUCCESS');
    const chotuReply = await chotuService.processChat(agent1, { message: 'Show collections status' });
    expect(chotuReply.reply).toContain('Active Collection Cases:');
  });

  it('immediately revokes access across all consumers when FollowUpTask is marked done: true (no DB writes or external calls)', async () => {
    tasksState[0].done = true;

    expect((await customersService.findAll(agent1, {} as any)).data.map((c: any) => c.id)).toEqual([
      custCaseId,
    ]);
    await expect(customersService.findOne(custTaskId, agent1)).rejects.toThrow(ForbiddenException);
    await expect(invoicesService.findOne('inv_task', agent1)).rejects.toThrow(ForbiddenException);
    expect((await paymentsService.findAll(agent1, {} as any)).data.map((p: any) => p.customerId)).toEqual([
      custCaseId,
    ]);
    await expect(reportsService.getLedger(agent1, { customerId: custTaskId })).rejects.toThrow(
      ForbiddenException,
    );
    expect((await appController.dashboard(agent1)).totalReceivables).toBe(25000);

    await expect(
      notificationsService.dispatch(agent1, {
        customerId: custTaskId,
        channel: 'EMAIL' as any,
        template: 'CUSTOM',
        message: 'Reminder',
      }),
    ).rejects.toThrow(ForbiddenException);

    await expect(voiceService.getInitialGreeting(agent1, { customerId: custTaskId })).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      voiceService.generateToken(agent1, { customerId: custTaskId }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      callsService.create(agent1, { customerId: custTaskId }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      callsService.initiateOutboundCall(agent1, { customerId: custTaskId }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      documentDeliveryService.requestDelivery(agent1, { customerId: custTaskId, invoiceId: 'inv_task' }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      intelligenceService.executeTool(agent1, {
        toolName: 'record_cease_contact',
        parameters: { customerId: custTaskId },
      }),
    ).rejects.toThrow(ForbiddenException);

    expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    expect(mockPrisma.callSession.create).not.toHaveBeenCalled();
    expect(mockPrisma.documentDeliveryRequest.create).not.toHaveBeenCalled();
    expect(mockPrisma.actionProposal.create).not.toHaveBeenCalled();
    expect(mockPrisma.customer.update).not.toHaveBeenCalled();
    expect(mockPaymentsServiceForDoc.createPaymentLink).not.toHaveBeenCalled();
    expect(mockIntegrations.email.send).not.toHaveBeenCalled();
    expect(mockIntegrations.whatsapp.send).not.toHaveBeenCalled();
  });

  it('immediately revokes access across all consumers when CollectionCase transitions to RESOLVED or CLOSED', async () => {
    casesState[0].status = 'IN_PROGRESS';
    await expect(customersService.findOne(custCaseId, agent1)).resolves.toMatchObject({ id: custCaseId });

    for (const closedStatus of ['RESOLVED', 'CLOSED']) {
      casesState[0].status = closedStatus;

      await expect(customersService.findOne(custCaseId, agent1)).rejects.toThrow(ForbiddenException);
      await expect(invoicesService.findOne('inv_case', agent1)).rejects.toThrow(ForbiddenException);
      expect((await paymentsService.findAll(agent1, {} as any)).data.map((p: any) => p.customerId)).toEqual([
        custTaskId,
      ]);
      await expect(reportsService.getLedger(agent1, { customerId: custCaseId })).rejects.toThrow(
        ForbiddenException,
      );
      expect((await appController.dashboard(agent1)).totalReceivables).toBe(15000);

      await expect(
        notificationsService.dispatch(agent1, {
          customerId: custCaseId,
          channel: 'EMAIL' as any,
          template: 'CUSTOM',
          message: 'Reminder',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.generateToken(agent1, { customerId: custCaseId, collectionCaseId: 'case_active_1' }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        voiceService.processTurn(agent1, {
          customerId: custCaseId,
          userSpeech: 'Do not call again',
          currentStage: 'GREETING_AND_VERIFICATION',
        }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        callsService.findOne('sess_case_cust', agent1),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        documentDeliveryService.requestDelivery(agent1, { customerId: custCaseId }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        intelligenceService.executeTool(agent1, {
          toolName: 'get_customer_balance',
          parameters: { customerId: custCaseId },
        }),
      ).rejects.toThrow(ForbiddenException);
    }

    expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    expect(mockPrisma.callSession.create).not.toHaveBeenCalled();
    expect(mockPrisma.documentDeliveryRequest.create).not.toHaveBeenCalled();
    expect(mockPrisma.customer.update).not.toHaveBeenCalled();
  });

  it('revokes access on reassignment to another AGENT or assignment deletion and blocks explicit closed collectionCaseId even with another active task', async () => {
    // Reassign OPEN case to agent_2
    casesState[0].assignedTo = 'agent_2';
    await expect(customersService.findOne(custCaseId, agent1)).rejects.toThrow(ForbiddenException);
    await expect(customersService.findOne(custCaseId, agent2)).resolves.toMatchObject({ id: custCaseId });

    // Even if agent_1 still has an active task for custCaseId, passing RESOLVED case_active_1 must reject
    casesState[0].assignedTo = 'agent_1';
    casesState[0].status = 'RESOLVED';
    tasksState.push({
      id: 'task_fallback_for_case_cust',
      tenantId,
      customerId: custCaseId,
      assignedTo: 'agent_1',
      done: false,
    });
    await expect(
      callsService.create(agent1, { customerId: custCaseId, collectionCaseId: 'case_active_1' }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      voiceService.generateToken(agent1, { customerId: custCaseId, collectionCaseId: 'case_active_1' }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      intelligenceService.executeTool(agent1, {
        toolName: 'create_follow_up_task',
        parameters: {
          customerId: custCaseId,
          collectionCaseId: 'case_active_1',
          title: 'Test',
          dueDate: '2026-12-15',
        },
      }),
    ).rejects.toThrow(ForbiddenException);

    // Delete remaining assignments -> empty fail-closed across services + Chotu skips callSession scan
    casesState.length = 0;
    tasksState.length = 0;
    mockPrisma.callSession.findMany.mockClear();

    expect((await customersService.findAll(agent1, {} as any)).data).toEqual([]);
    expect((await invoicesService.findAll(agent1, {} as any)).data).toEqual([]);
    expect((await paymentsService.findAll(agent1, {} as any)).data).toEqual([]);
    expect((await appController.dashboard(agent1)).totalReceivables).toBe(0);
    await chotuService.processChat(agent1, { message: 'Show collections status' });
    expect(mockPrisma.callSession.findMany).not.toHaveBeenCalled();
  });

  it('preserves ADMIN and SUPER_ADMIN access when no active assignments exist', async () => {
    casesState[0].status = 'CLOSED';
    tasksState[0].done = true;

    for (const privileged of [adminUser, superAdminUser]) {
      expect((await customersService.findAll(privileged, {} as any)).data).toHaveLength(2);
      await expect(customersService.findOne(custCaseId, privileged)).resolves.toMatchObject({ id: custCaseId });
      await expect(invoicesService.findOne('inv_case', privileged)).resolves.toMatchObject({ id: 'inv_case' });
      expect((await paymentsService.findAll(privileged, {} as any)).data).toHaveLength(2);
      expect((await appController.dashboard(privileged)).totalReceivables).toBe(40000);
      await expect(voiceService.getInitialGreeting(privileged, { customerId: custCaseId })).resolves.toMatchObject({
        customerName: 'Case Client Pvt Ltd',
      });
      await expect(
        intelligenceService.executeTool(privileged, {
          toolName: 'get_customer_balance',
          parameters: { customerId: custCaseId },
        }),
      ).resolves.toMatchObject({ status: 'SUCCESS', result: { customerId: custCaseId } });
    }
  });
});
