import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PassportModule } from '@nestjs/passport';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import { ProposalStatus, UserRole, InvoiceStatus, NotificationChannel } from '@prisma/client';
import { IntelligenceController } from './intelligence.controller.js';
import { IntelligenceService } from './intelligence.service.js';
import { AppController } from '../app.controller.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditLogsService } from '../audit-logs/audit-logs.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { JwtStrategy } from '../auth/jwt.strategy.js';
import type { AuthUser } from '../auth/current-user.decorator.js';

describe('C-2 Security Remediation: AI Tool Execution, Role Authorization & Proposal Lifecycle', () => {
  const jwtSecret = 'test_c2_jwt_secret_1234567890123456';
  const tenantId = 'tenant_c2_1';
  const otherTenantId = 'tenant_c2_2';

  const agentUser: AuthUser = { userId: 'agent_c2_1', tenantId, role: UserRole.AGENT };
  const managerUser: AuthUser = { userId: 'manager_c2_1', tenantId, role: UserRole.MANAGER };
  const adminUser: AuthUser = { userId: 'admin_c2_1', tenantId, role: UserRole.ADMIN };
  const superAdminUser: AuthUser = { userId: 'super_c2_1', tenantId, role: UserRole.SUPER_ADMIN };
  const foreignAdmin: AuthUser = { userId: 'admin_c2_other', tenantId: otherTenantId, role: UserRole.ADMIN };

  let proposals: any[];
  let customers: any[];
  let invoices: any[];
  let cases: any[];
  let followUpTasks: any[];
  let integrationConfigs: any[];
  let paymentPromises: any[];
  let notificationCalls: any[];
  let currentAuthRecord: any;

  let mockPrisma: any;
  let mockAuditLogs: any;
  let mockNotifications: any;
  let service: IntelligenceService;
  let appController: AppController;
  let app: INestApplication;
  let jwtService: JwtService;

  beforeEach(async () => {
    proposals = [
      {
        id: 'prop_foreign_tenant',
        tenantId: otherTenantId,
        actionType: 'create_customer',
        toolName: 'create_customer',
        parameters: { name: 'Secret Co', phone: '+919900001111' },
        summary: 'Secret tenant proposal',
        status: ProposalStatus.PENDING,
        proposedBy: 'admin_c2_other',
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: new Date(),
      },
    ];
    customers = [
      {
        id: 'cust_c2_assigned',
        tenantId,
        name: 'Assigned C2 Corp',
        phone: '+919876543210',
        email: 'ap@assignedc2.in',
        outstandingBalance: 40000,
        currency: 'INR',
        status: 'ACTIVE',
        notes: '',
      },
    ];
    invoices = [
      {
        id: 'inv_c2_1',
        tenantId,
        customerId: 'cust_c2_assigned',
        number: 'INV-C2-001',
        amount: 40000,
        outstanding: 40000,
        currency: 'INR',
        status: InvoiceStatus.OVERDUE,
        dueDate: new Date('2026-10-15'),
      },
    ];
    cases = [
      {
        id: 'case_c2_1',
        tenantId,
        customerId: 'cust_c2_assigned',
        invoiceId: 'inv_c2_1',
        assignedTo: 'agent_c2_1',
        status: 'OPEN',
        notes: '',
      },
    ];
    followUpTasks = [];
    integrationConfigs = [];
    paymentPromises = [];
    notificationCalls = [];
    currentAuthRecord = {
      id: agentUser.userId,
      tenantId,
      role: UserRole.AGENT,
      isActive: true,
      tokensValidAfter: null,
    };

    mockPrisma = {
      user: {
        findUnique: vi.fn().mockImplementation(async () => currentAuthRecord),
      },
      customer: {
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          customers.find((c) => {
            if (where?.id && c.id !== where.id) return false;
            if (where?.tenantId && c.tenantId !== where.tenantId) return false;
            if (where?.OR) {
              return where.OR.some(
                (cond: any) =>
                  (cond.phone && c.phone === cond.phone) ||
                  (cond.email && c.email === cond.email),
              );
            }
            return true;
          }) ?? null,
        ),
        findMany: vi.fn().mockImplementation(async ({ where }) =>
          customers.filter((c) => !where?.tenantId || c.tenantId === where.tenantId),
        ),
        create: vi.fn().mockImplementation(async ({ data }) => {
          const rec = { id: `cust_created_${customers.length + 1}`, ...data };
          customers.push(rec);
          return rec;
        }),
        update: vi.fn().mockResolvedValue({}),
        count: vi.fn().mockResolvedValue(1),
      },
      invoice: {
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          invoices.find(
            (i) => (!where?.id || i.id === where.id) && (!where?.tenantId || i.tenantId === where.tenantId),
          ) ?? null,
        ),
        findMany: vi.fn().mockResolvedValue([]),
        aggregate: vi.fn().mockResolvedValue({ _sum: { amount: 0, outstanding: 0 }, _count: 0 }),
        count: vi.fn().mockResolvedValue(0),
      },
      collectionCase: {
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          cases.find(
            (c) =>
              (!where?.id || c.id === where.id) &&
              (!where?.tenantId || c.tenantId === where.tenantId) &&
              (!where?.invoiceId || c.invoiceId === where.invoiceId),
          ) ?? null,
        ),
        findMany: vi.fn().mockImplementation(async ({ where }) =>
          cases.filter(
            (c) =>
              (!where?.tenantId || c.tenantId === where.tenantId) &&
              (!where?.assignedTo || c.assignedTo === where.assignedTo) &&
              (!where?.status?.in || where.status.in.includes(c.status)),
          ),
        ),
        create: vi.fn().mockImplementation(async ({ data }) => {
          const rec = { id: `case_new_${cases.length + 1}`, status: 'OPEN', ...data };
          cases.push(rec);
          return rec;
        }),
        update: vi.fn().mockImplementation(async ({ where, data }) => {
          const found = cases.find((c) => c.id === where.id);
          if (found) Object.assign(found, data);
          return found;
        }),
        count: vi.fn().mockResolvedValue(0),
      },
      followUpTask: {
        findMany: vi.fn().mockResolvedValue([]),
        create: vi.fn().mockImplementation(async ({ data }) => {
          const rec = { id: `task_new_${followUpTasks.length + 1}`, done: false, ...data };
          followUpTasks.push(rec);
          return rec;
        }),
      },
      paymentPromise: {
        findMany: vi.fn().mockResolvedValue([]),
        create: vi.fn().mockImplementation(async ({ data }) => {
          const rec = { id: `ptp_new_${paymentPromises.length + 1}`, ...data };
          paymentPromises.push(rec);
          return rec;
        }),
        count: vi.fn().mockResolvedValue(0),
      },
      payment: {
        findMany: vi.fn().mockResolvedValue([]),
        aggregate: vi.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
      callSession: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      notification: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      integrationConfig: {
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          integrationConfigs.find(
            (cfg) => cfg.tenantId === where.tenantId && cfg.provider === where.provider,
          ) ?? null,
        ),
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockImplementation(async ({ data }) => {
          const rec = { id: `cfg_${integrationConfigs.length + 1}`, ...data };
          integrationConfigs.push(rec);
          return rec;
        }),
        update: vi.fn().mockImplementation(async ({ where, data }) => {
          const found = integrationConfigs.find((cfg) => cfg.id === where.id);
          if (found) Object.assign(found, data);
          return found;
        }),
        upsert: vi.fn().mockResolvedValue({ id: 'cfg_upsert_1' }),
      },
      actionProposal: {
        create: vi.fn().mockImplementation(async ({ data }) => {
          const rec = { id: `prop_${proposals.length + 1}`, createdAt: new Date(), ...data };
          proposals.push(rec);
          return rec;
        }),
        findFirst: vi.fn().mockImplementation(async ({ where }) =>
          proposals.find(
            (p) => (!where?.id || p.id === where.id) && (!where?.tenantId || p.tenantId === where.tenantId),
          ) ?? null,
        ),
        findMany: vi.fn().mockImplementation(async ({ where } = {}) =>
          proposals.filter((p) => {
            if (where?.tenantId && p.tenantId !== where.tenantId) return false;
            if (where?.status && p.status !== where.status) return false;
            if (Array.isArray(where?.OR)) {
              const orMatch = where.OR.some((cond: any) => {
                if (cond.leaseExpiresAt?.lte) {
                  return (
                    p.leaseExpiresAt != null &&
                    new Date(p.leaseExpiresAt).getTime() <=
                      new Date(cond.leaseExpiresAt.lte).getTime()
                  );
                }
                if ('leaseExpiresAt' in cond && cond.leaseExpiresAt === null) {
                  if (p.leaseExpiresAt != null) return false;
                  if (cond.updatedAt?.lte) {
                    const updated = p.updatedAt ?? p.createdAt ?? new Date(0);
                    return (
                      new Date(updated).getTime() <=
                      new Date(cond.updatedAt.lte).getTime()
                    );
                  }
                  return true;
                }
                return false;
              });
              if (!orMatch) return false;
            }
            return true;
          }),
        ),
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
            Object.assign(p, data);
            count++;
          }
          return { count };
        }),
      },
    };

    mockAuditLogs = { log: vi.fn().mockResolvedValue({ id: 'audit_1' }) };
    mockNotifications = {
      dispatch: vi.fn().mockImplementation(async (_u, payload) => {
        // Simulate NotificationsService idempotency check
        const existing = notificationCalls.find(
          (n) =>
            n.payload?.idempotencyKey &&
            payload?.payload?.idempotencyKey &&
            n.payload.idempotencyKey === payload.payload.idempotencyKey,
        );
        if (existing) return existing;
        const notif = {
          id: `notif_${notificationCalls.length + 1}`,
          status: 'SENT',
          channel: payload.channel,
          payload: payload.payload,
        };
        notificationCalls.push(notif);
        return notif;
      }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        JwtModule.register({ secret: jwtSecret, signOptions: { expiresIn: '1h' } }),
      ],
      controllers: [IntelligenceController, AppController],
      providers: [
        IntelligenceService,
        JwtStrategy,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: AuditLogsService, useValue: mockAuditLogs },
        { provide: NotificationsService, useValue: mockNotifications },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => (key === 'JWT_ACCESS_SECRET' ? jwtSecret : 'test'),
          },
        },
      ],
    }).compile();

    service = moduleRef.get(IntelligenceService);
    appController = moduleRef.get(AppController);
    jwtService = moduleRef.get(JwtService);
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const signFor = (user: AuthUser) => {
    currentAuthRecord = {
      id: user.userId,
      tenantId: user.tenantId,
      role: user.role,
      isActive: true,
      tokensValidAfter: null,
    };
    return jwtService.sign({ sub: user.userId, tenantId: user.tenantId, role: user.role, type: 'ACCESS' });
  };

  describe('1. C2-1: Consequential Execution Bypass Prevention', () => {
    it('rejects confirmed=true without valid server-side approval across ALL four consequential tools with zero side effects', async () => {
      const token = signFor(adminUser);
      const calls: Array<{ toolName: string; parameters: Record<string, any> }> = [
        {
          toolName: 'record_payment_promise',
          parameters: {
            customerId: 'cust_c2_assigned',
            invoiceId: 'inv_c2_1',
            promisedAmount: 15000,
            promisedDate: '2026-12-20T00:00:00Z',
          },
        },
        {
          toolName: 'dispute_invoice',
          parameters: {
            customerId: 'cust_c2_assigned',
            invoiceId: 'inv_c2_1',
            reason: 'Quantity mismatch',
          },
        },
        {
          toolName: 'dispatch_reminder',
          parameters: {
            customerId: 'cust_c2_assigned',
            channel: NotificationChannel.EMAIL,
            template: 'PAYMENT_REMINDER_OVERDUE',
          },
        },
        {
          toolName: 'create_customer',
          parameters: { name: 'Bypass Corp', phone: '+919800001234' },
        },
      ];

      for (const payload of calls) {
        const res = await request(app.getHttpServer())
          .post('/intelligence/tools/execute')
          .set('Authorization', `Bearer ${token}`)
          .send({ ...payload, confirmed: true });
        expect(res.status).toBe(403);

        await expect(
          service.executeTool(adminUser, { ...payload, confirmed: true }),
        ).rejects.toThrow(ForbiddenException);
      }

      expect(mockPrisma.actionProposal.create).not.toHaveBeenCalled();
      expect(mockPrisma.paymentPromise.create).not.toHaveBeenCalled();
      expect(mockPrisma.followUpTask.create).not.toHaveBeenCalled();
      expect(mockPrisma.customer.create).not.toHaveBeenCalled();
      expect(mockNotifications.dispatch).not.toHaveBeenCalled();
    });

    it('rejects unknown, PENDING, mismatched toolName, and tampered parameters when proposalId is supplied directly to executeTool', async () => {
      const created = await service.executeTool(agentUser, {
        toolName: 'dispatch_reminder',
        parameters: {
          customerId: 'cust_c2_assigned',
          channel: NotificationChannel.EMAIL,
          template: 'PAYMENT_REMINDER_OVERDUE',
        },
        confirmed: false,
      });
      const propId = created.proposal.id;

      // PENDING proposal cannot execute via proposalId
      await expect(
        service.executeTool(adminUser, {
          toolName: 'dispatch_reminder',
          parameters: created.proposal.parameters,
          proposalId: propId,
        }),
      ).rejects.toThrow(ForbiddenException);

      // Unknown proposal
      await expect(
        service.executeTool(adminUser, {
          toolName: 'dispatch_reminder',
          parameters: created.proposal.parameters,
          proposalId: 'prop_does_not_exist',
        }),
      ).rejects.toThrow(NotFoundException);

      // Simulate server APPROVED state to test parameter/tool substitution guards
      proposals.find((p) => p.id === propId).status = ProposalStatus.APPROVED;
      proposals.find((p) => p.id === propId).reviewedBy = managerUser.userId;

      // Altered toolName
      await expect(
        service.executeTool(adminUser, {
          toolName: 'record_payment_promise',
          parameters: created.proposal.parameters,
          proposalId: propId,
        }),
      ).rejects.toThrow(ForbiddenException);

      // Altered parameters
      await expect(
        service.executeTool(adminUser, {
          toolName: 'dispatch_reminder',
          parameters: {
            customerId: 'cust_c2_assigned',
            channel: NotificationChannel.WHATSAPP,
            template: 'CUSTOM',
          },
          proposalId: propId,
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(mockNotifications.dispatch).not.toHaveBeenCalled();
    });
  });

  describe('2. C2-2, C2-3, C2-4 & C2-6: HTTP & Direct Service Role Enforcement', () => {
    it('returns 401 when unauthenticated across intelligence routes and PUT /dashboard/preferences', async () => {
      expect((await request(app.getHttpServer()).get('/intelligence/actions')).status).toBe(401);
      expect((await request(app.getHttpServer()).get('/intelligence/actions/pending')).status).toBe(401);
      expect((await request(app.getHttpServer()).post('/intelligence/tools/execute').send({})).status).toBe(401);
      expect((await request(app.getHttpServer()).post('/intelligence/chat').send({})).status).toBe(401);
      expect((await request(app.getHttpServer()).put('/dashboard/preferences').send({})).status).toBe(401);
    });

    it('forbids AGENT across HTTP and direct service calls for create_customer, customize_dashboard, proposal listing/approval/rejection, and PUT /dashboard/preferences', async () => {
      const agentToken = signFor(agentUser);

      expect(
        (
          await request(app.getHttpServer())
            .get('/intelligence/actions/pending')
            .set('Authorization', `Bearer ${agentToken}`)
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app.getHttpServer())
            .get('/intelligence/actions')
            .set('Authorization', `Bearer ${agentToken}`)
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app.getHttpServer())
            .post('/intelligence/actions/prop_1/approve')
            .set('Authorization', `Bearer ${agentToken}`)
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app.getHttpServer())
            .post('/intelligence/actions/prop_1/reject')
            .set('Authorization', `Bearer ${agentToken}`)
            .send({ reason: 'nope' })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app.getHttpServer())
            .put('/dashboard/preferences')
            .set('Authorization', `Bearer ${agentToken}`)
            .send({ dateRange: '30d' })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app.getHttpServer())
            .post('/intelligence/tools/execute')
            .set('Authorization', `Bearer ${agentToken}`)
            .send({
              toolName: 'create_customer',
              parameters: { name: 'Blocked Co', phone: '+919988112233' },
              confirmed: false,
            })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app.getHttpServer())
            .post('/intelligence/tools/execute')
            .set('Authorization', `Bearer ${agentToken}`)
            .send({
              toolName: 'customize_dashboard',
              parameters: { dateRange: '30d' },
            })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app.getHttpServer())
            .post('/intelligence/chat')
            .set('Authorization', `Bearer ${agentToken}`)
            .send({ message: 'Add customer Bad Co with phone +919988112233' })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app.getHttpServer())
            .post('/intelligence/chat')
            .set('Authorization', `Bearer ${agentToken}`)
            .send({ message: 'Filter dashboard for 30 days' })
        ).status,
      ).toBe(403);

      // Direct service calls bypassing HTTP RolesGuard
      await expect(service.getPendingProposals(agentUser)).rejects.toThrow(ForbiddenException);
      await expect(service.getAllProposals(agentUser)).rejects.toThrow(ForbiddenException);
      await expect(service.approveProposal('prop_1', agentUser)).rejects.toThrow(ForbiddenException);
      await expect(service.rejectProposal('prop_1', agentUser, {})).rejects.toThrow(ForbiddenException);
      await expect((service as any).toolCreateCustomer(agentUser, { name: 'X', phone: '123' })).rejects.toThrow(
        ForbiddenException,
      );
      await expect((service as any).toolCustomizeDashboard(agentUser, { dateRange: '30d' })).rejects.toThrow(
        ForbiddenException,
      );
      await expect(appController.saveDashboardPreferences(agentUser, { dateRange: '30d' })).rejects.toThrow(
        ForbiddenException,
      );

      expect(mockPrisma.customer.create).not.toHaveBeenCalled();
      expect(mockPrisma.integrationConfig.create).not.toHaveBeenCalled();
      expect(mockPrisma.integrationConfig.upsert).not.toHaveBeenCalled();
      expect(mockPrisma.actionProposal.create).not.toHaveBeenCalled();
    });

    it('preserves ADMIN, MANAGER, and SUPER_ADMIN access to proposals, customer creation, and dashboard customization', async () => {
      for (const privileged of [managerUser, adminUser, superAdminUser]) {
        const token = signFor(privileged);
        const listRes = await request(app.getHttpServer())
          .get('/intelligence/actions')
          .set('Authorization', `Bearer ${token}`);
        expect(listRes.status).toBe(200);
        expect(listRes.body.some((p: any) => p.tenantId === otherTenantId)).toBe(false);

        const prefRes = await request(app.getHttpServer())
          .put('/dashboard/preferences')
          .set('Authorization', `Bearer ${token}`)
          .send({ dateRange: '30d' });
        expect(prefRes.status).toBe(200);

        const toolDash = await service.executeTool(privileged, {
          toolName: 'customize_dashboard',
          parameters: { agingThreshold: 45 },
        });
        expect(toolDash.status).toBe('SUCCESS');
      }

      // create_customer proposed by manager, approved by admin -> succeeds and excludes invalid customerReference Prisma field
      const proposed = await service.executeTool(managerUser, {
        toolName: 'create_customer',
        parameters: {
          name: 'Valid Client Co',
          phone: '+919911223344',
          customerReference: 'REF-C2',
        },
        confirmed: false,
      });
      expect(proposed.proposal.proposedBy).toBe(managerUser.userId);

      const approved = await service.approveProposal(proposed.proposal.id, adminUser);
      expect(approved.proposal.status).toBe(ProposalStatus.EXECUTED);
      expect(mockPrisma.customer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            name: 'Valid Client Co',
            notes: '[Ref: REF-C2]',
            email: '',
          }),
        }),
      );
      const createCallData = mockPrisma.customer.create.mock.calls[0][0].data;
      expect('customerReference' in createCallData).toBe(false);
    });
  });

  describe('3. C2-5: Proposal Lifecycle, Separation of Duties, Concurrency & Failure Recovery', () => {
    it('records real proposedBy userId, enforces separation of duties, rejects expired/cross-tenant proposals, and prevents sequential replay', async () => {
      const propRes = await service.executeTool(managerUser, {
        toolName: 'dispatch_reminder',
        parameters: {
          customerId: 'cust_c2_assigned',
          channel: NotificationChannel.EMAIL,
          template: 'PAYMENT_REMINDER_OVERDUE',
        },
        confirmed: false,
      });
      const propId = propRes.proposal.id;
      expect(propRes.proposal.proposedBy).toBe(managerUser.userId);

      // Proposer cannot self-approve
      await expect(service.approveProposal(propId, managerUser)).rejects.toThrow(ForbiddenException);

      // Cross-tenant admin cannot view, approve, or reject
      await expect(service.approveProposal(propId, foreignAdmin)).rejects.toThrow(NotFoundException);
      await expect(service.rejectProposal(propId, foreignAdmin, {})).rejects.toThrow(NotFoundException);

      // Expired proposal cannot be approved
      proposals.find((p) => p.id === propId).expiresAt = new Date(Date.now() - 1000);
      await expect(service.approveProposal(propId, adminUser)).rejects.toThrow(BadRequestException);

      // Restore expiry, approve cleanly -> EXECUTED
      proposals.find((p) => p.id === propId).expiresAt = new Date(Date.now() + 3600_000);
      const execRes = await service.approveProposal(propId, adminUser);
      expect(execRes.proposal.status).toBe(ProposalStatus.EXECUTED);

      // Replay after EXECUTED or REJECTED -> ConflictException (zero second execution)
      await expect(service.approveProposal(propId, adminUser)).rejects.toThrow(ConflictException);
      await expect(service.rejectProposal(propId, adminUser, {})).rejects.toThrow(ConflictException);
      expect(mockNotifications.dispatch).toHaveBeenCalledTimes(1);
    });

    it('ensures two simultaneous approveProposal calls execute external side effect at most once via atomic CAS claim', async () => {
      const propRes = await service.executeTool(agentUser, {
        toolName: 'dispatch_reminder',
        parameters: {
          customerId: 'cust_c2_assigned',
          channel: NotificationChannel.WHATSAPP,
          template: 'PAYMENT_REMINDER_OVERDUE',
        },
        confirmed: false,
      });

      const results = await Promise.allSettled([
        service.approveProposal(propRes.proposal.id, managerUser),
        service.approveProposal(propRes.proposal.id, adminUser),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(ConflictException);
      expect(mockNotifications.dispatch).toHaveBeenCalledTimes(1);
      expect(notificationCalls).toHaveLength(1);
    });

    it('transitions proposal to FAILED on pre-send rejection and UNCERTAIN on ambiguous external error without allowing blind retry', async () => {
      // Pre-send validation failure (duplicate customer / bad invoice) -> FAILED
      const custProp = await service.executeTool(managerUser, {
        toolName: 'create_customer',
        parameters: { name: 'Dup Corp', phone: '+919876543210' }, // matches existing phone
        confirmed: false,
      });
      await expect(service.approveProposal(custProp.proposal.id, adminUser)).rejects.toThrow(
        BadRequestException,
      );
      expect(proposals.find((p) => p.id === custProp.proposal.id).status).toBe(ProposalStatus.FAILED);
      await expect(service.approveProposal(custProp.proposal.id, adminUser)).rejects.toThrow(
        ConflictException,
      );

      // Ambiguous external network error on dispatch_reminder -> UNCERTAIN (cannot replay)
      const remProp = await service.executeTool(agentUser, {
        toolName: 'dispatch_reminder',
        parameters: {
          customerId: 'cust_c2_assigned',
          channel: NotificationChannel.EMAIL,
          template: 'PAYMENT_REMINDER_OVERDUE',
        },
        confirmed: false,
      });
      mockNotifications.dispatch.mockRejectedValueOnce(new Error('ETIMEDOUT contacting Resend'));
      await expect(service.approveProposal(remProp.proposal.id, adminUser)).rejects.toThrow(
        /ETIMEDOUT/,
      );
      const updatedRem = proposals.find((p) => p.id === remProp.proposal.id);
      expect(updatedRem.status).toBe(ProposalStatus.UNCERTAIN);
      await expect(service.approveProposal(remProp.proposal.id, managerUser)).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('4. C2 Follow-up: Legacy CHOTU_AI Rejection, Stale EXECUTING Recovery & Reconciliation', () => {
    it('rejects approving, executing, or reconciling legacy CHOTU_AI, null, and empty-string proposer proposals', async () => {
      for (const badProposer of ['CHOTU_AI', null, '', '   ']) {
        const legacyId = `prop_legacy_${proposals.length + 1}`;
        proposals.push({
          id: legacyId,
          tenantId,
          actionType: 'create_customer',
          toolName: 'create_customer',
          parameters: { name: 'Legacy Co', phone: '+919900009999' },
          summary: 'Legacy proposal',
          status: ProposalStatus.PENDING,
          proposedBy: badProposer,
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: new Date(),
        });

        await expect(service.approveProposal(legacyId, adminUser)).rejects.toThrow(
          ForbiddenException,
        );
        await expect(service.approveProposal(legacyId, superAdminUser)).rejects.toThrow(
          ForbiddenException,
        );

        // Even if marked APPROVED or UNCERTAIN, executeTool and reconcileProposal reject it
        const row = proposals.find((p) => p.id === legacyId);
        row.status = ProposalStatus.APPROVED;
        await expect(
          service.executeTool(adminUser, {
            toolName: 'create_customer',
            parameters: row.parameters,
            proposalId: legacyId,
          }),
        ).rejects.toThrow(ForbiddenException);

        row.status = ProposalStatus.UNCERTAIN;
        await expect(
          service.reconcileProposal(legacyId, adminUser, {
            decision: 'CONFIRMED_SENT',
            notes: 'Trying to reconcile unattributed legacy row',
          }),
        ).rejects.toThrow(ForbiddenException);
      }

      expect(mockPrisma.customer.create).not.toHaveBeenCalled();
    });

    it('recovers stale EXECUTING proposals to UNCERTAIN without reclaiming live execution leases and enforces RBAC on reconciliation', async () => {
      const staleId = 'prop_stale_exec_1';
      const liveId = 'prop_live_exec_1';
      proposals.push(
        {
          id: staleId,
          tenantId,
          actionType: 'dispatch_reminder',
          toolName: 'dispatch_reminder',
          parameters: {
            customerId: 'cust_c2_assigned',
            channel: NotificationChannel.EMAIL,
            template: 'PAYMENT_REMINDER_OVERDUE',
          },
          summary: 'Stale executing reminder',
          status: ProposalStatus.EXECUTING,
          proposedBy: agentUser.userId,
          reviewedBy: managerUser.userId,
          executingStartedAt: new Date(Date.now() - 120_000),
          leaseExpiresAt: new Date(Date.now() - 60_000),
          claimedBy: 'exec_crashed_worker_1',
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: new Date(),
        },
        {
          id: liveId,
          tenantId,
          actionType: 'dispatch_reminder',
          toolName: 'dispatch_reminder',
          parameters: {
            customerId: 'cust_c2_assigned',
            channel: NotificationChannel.EMAIL,
            template: 'PAYMENT_REMINDER_OVERDUE',
          },
          summary: 'Live executing reminder',
          status: ProposalStatus.EXECUTING,
          proposedBy: agentUser.userId,
          reviewedBy: managerUser.userId,
          executingStartedAt: new Date(),
          leaseExpiresAt: new Date(Date.now() + 60_000),
          claimedBy: 'exec_live_worker_2',
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: new Date(),
        },
      );

      // Live lease cannot be reconciled or declared stale
      await expect(
        service.reconcileProposal(liveId, adminUser, {
          decision: 'CONFIRMED_NOT_SENT',
          notes: 'Attempting premature reconciliation of live worker',
        }),
      ).rejects.toThrow(ConflictException);

      // Recover stale endpoint moves ONLY expired lease to UNCERTAIN (never auto-reruns)
      const adminToken = signFor(adminUser);
      const recoverRes = await request(app.getHttpServer())
        .post('/intelligence/actions/recover-stale')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(recoverRes.status).toBe(200);
      expect(recoverRes.body.recoveredIds).toEqual([staleId]);
      expect(proposals.find((p) => p.id === staleId).status).toBe(ProposalStatus.UNCERTAIN);
      expect(proposals.find((p) => p.id === liveId).status).toBe(ProposalStatus.EXECUTING);
      expect(mockNotifications.dispatch).not.toHaveBeenCalled();

      // Unauthorized AGENT & cross-tenant & proposer reconciliation must fail
      const agentToken = signFor(agentUser);
      expect(
        (
          await request(app.getHttpServer())
            .post(`/intelligence/actions/${staleId}/reconcile`)
            .set('Authorization', `Bearer ${agentToken}`)
            .send({ decision: 'CONFIRMED_SENT', notes: 'Agent unauthorized reconcile attempt' })
        ).status,
      ).toBe(403);
      await expect(
        service.reconcileProposal(staleId, foreignAdmin, {
          decision: 'CONFIRMED_SENT',
          notes: 'Cross-tenant reconcile attempt',
        }),
      ).rejects.toThrow(NotFoundException);

      // Proposer separation of duties on reconciliation
      const managerProposedId = 'prop_mgr_uncertain_1';
      proposals.push({
        id: managerProposedId,
        tenantId,
        actionType: 'create_customer',
        toolName: 'create_customer',
        parameters: { name: 'Wait Corp', phone: '+919900001234' },
        summary: 'Uncertain manager proposal',
        status: ProposalStatus.UNCERTAIN,
        proposedBy: managerUser.userId,
        createdAt: new Date(),
      });
      await expect(
        service.reconcileProposal(managerProposedId, managerUser, {
          decision: 'CONFIRMED_SENT',
          notes: 'Proposer trying to self-reconcile',
        }),
      ).rejects.toThrow(ForbiddenException);

      // Authorized admin reconciles staleId as CONFIRMED_SENT with audit trail
      const refreshedAdminToken = signFor(adminUser);
      const recRes = await request(app.getHttpServer())
        .post(`/intelligence/actions/${staleId}/reconcile`)
        .set('Authorization', `Bearer ${refreshedAdminToken}`)
        .send({
          decision: 'CONFIRMED_SENT',
          providerMessageId: 're_verified_in_dashboard_123',
          notes: 'Verified sent in Resend delivery dashboard',
        });
      expect(recRes.status).toBe(200);
      expect(recRes.body.proposal.status).toBe(ProposalStatus.EXECUTED);
      expect(recRes.body.proposal.reconciledBy).toBe(adminUser.userId);
      expect(recRes.body.proposal.reconciliationDecision).toBe('CONFIRMED_SENT');
      expect(mockAuditLogs.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ai.action_reconciled',
          entityId: staleId,
          metadata: expect.objectContaining({
            decision: 'CONFIRMED_SENT',
            reconciledBy: adminUser.userId,
          }),
        }),
      );
    });
  });
});
