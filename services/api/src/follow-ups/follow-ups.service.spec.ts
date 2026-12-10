import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FollowUpsService } from './follow-ups.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthUser } from '../auth/current-user.decorator.js';
import { CasePriority } from '@prisma/client';
import { NotFoundException, ForbiddenException, BadRequestException } from '@nestjs/common';

describe('FollowUpsService', () => {
  let service: FollowUpsService;
  let prisma: any;

  const mockUser: AuthUser = {
    userId: 'user_123',
    tenantId: 'tenant_123',
    role: 'ADMIN',
  };

  const mockAgentUser: AuthUser = {
    userId: 'agent_user_01',
    tenantId: 'tenant_123',
    role: 'AGENT',
  };

  beforeEach(() => {
    prisma = {
      followUpTask: {
        findMany: vi.fn().mockResolvedValue([
          { id: 't1', title: 'Call client', done: false, tenantId: 'tenant_123' },
        ]),
        count: vi.fn().mockResolvedValue(1),
        findFirst: vi.fn().mockResolvedValue({ id: 't1', title: 'Call client', tenantId: 'tenant_123', assignedTo: 'user_123' }),
        create: vi.fn().mockResolvedValue({ id: 't2', title: 'New task', tenantId: 'tenant_123' }),
        update: vi.fn().mockResolvedValue({ id: 't1', title: 'Call client', done: true }),
        delete: vi.fn().mockResolvedValue({ id: 't1' }),
      },
      customer: {
        findFirst: vi.fn().mockImplementation(async ({ where }) => {
          if (where.tenantId === 'tenant_123' && where.id === 'cust_123') {
            return { id: 'cust_123', name: 'Valid Customer', tenantId: 'tenant_123' };
          }
          return null;
        }),
      },
      collectionCase: {
        findFirst: vi.fn().mockImplementation(async ({ where }) => {
          if (where.tenantId === 'tenant_123' && where.id === 'case_123') {
            return {
              id: 'case_123',
              customerId: 'cust_123',
              tenantId: 'tenant_123',
              assignedTo: 'agent_user_01',
            };
          }
          return null;
        }),
      },
      user: {
        findFirst: vi.fn().mockImplementation(async ({ where }) => {
          if (where.tenantId === 'tenant_123' && where.id === 'user_target_01' && where.isActive) {
            return { id: 'user_target_01', tenantId: 'tenant_123', isActive: true };
          }
          return null;
        }),
      },
    };

    service = new FollowUpsService(prisma as PrismaService);
  });

  it('should list follow up tasks with summary', async () => {
    const result = await service.findAll(mockUser, { page: 1, limit: 10 });
    expect(result.data).toHaveLength(1);
    expect(result.total).toBe(1);
  });

  it('should create a task scoped to tenant', async () => {
    const res = await service.create(mockUser, {
      title: 'New task',
      dueDate: '2026-10-20T10:00:00Z',
      priority: CasePriority.HIGH,
    });
    expect(res.id).toBe('t2');
    expect(prisma.followUpTask.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: 'tenant_123',
          assignedTo: 'user_123',
        }),
      }),
    );
  });

  describe('Tenant Isolation & Referential Integrity Remediation (SEC-TENANT-002)', () => {
    it('Scenario 6: Follow-up creation succeeds when collection case and customer belong to tenant and each other', async () => {
      prisma.collectionCase.findFirst.mockResolvedValue({
        id: 'case_valid',
        customerId: 'cust_valid',
        tenantId: 'tenant_123',
      });
      prisma.customer.findFirst.mockResolvedValue({
        id: 'cust_valid',
        tenantId: 'tenant_123',
      });
      prisma.followUpTask.create.mockResolvedValue({
        id: 'task_created_01',
        title: 'Valid Follow Up',
        customerId: 'cust_valid',
        collectionCaseId: 'case_valid',
        tenantId: 'tenant_123',
      });

      const res = await service.create(mockUser, {
        title: 'Valid Follow Up',
        dueDate: '2026-11-20T10:00:00Z',
        collectionCaseId: 'case_valid',
        customerId: 'cust_valid',
      });

      expect(res.id).toBe('task_created_01');
      expect(prisma.followUpTask.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: 'tenant_123',
            customerId: 'cust_valid',
            collectionCaseId: 'case_valid',
            assignedTo: 'user_123',
          }),
        }),
      );
    });

    it('Scenario 7: Follow-up creation fails when collection case belongs to another tenant', async () => {
      // collectionCase query in current tenant returns null because ID belongs to foreign tenant
      prisma.collectionCase.findFirst.mockResolvedValue(null);

      await expect(
        service.create(mockUser, {
          title: 'Exploit Task',
          dueDate: '2026-11-20T10:00:00Z',
          collectionCaseId: 'case_foreign_tenant',
        }),
      ).rejects.toThrow(NotFoundException);

      expect(prisma.followUpTask.create).not.toHaveBeenCalled();
    });

    it('Scenario 8: Follow-up creation fails when collection case belongs to another customer', async () => {
      prisma.collectionCase.findFirst.mockResolvedValue({
        id: 'case_cust_A',
        customerId: 'cust_A',
        tenantId: 'tenant_123',
      });
      prisma.customer.findFirst.mockResolvedValue({
        id: 'cust_B',
        tenantId: 'tenant_123',
      });

      await expect(
        service.create(mockUser, {
          title: 'Mismatched Task',
          dueDate: '2026-11-20T10:00:00Z',
          collectionCaseId: 'case_cust_A',
          customerId: 'cust_B',
        }),
      ).rejects.toThrow(BadRequestException);

      expect(prisma.followUpTask.create).not.toHaveBeenCalled();
    });

    it('Scenario 9: Follow-up creation fails when assigned user belongs to another tenant or is inactive', async () => {
      prisma.customer.findFirst.mockResolvedValue({
        id: 'cust_valid',
        tenantId: 'tenant_123',
      });
      // User findFirst returns null for assignee belonging to foreign tenant
      prisma.user.findFirst.mockResolvedValue(null);

      await expect(
        service.create(mockUser, {
          title: 'Cross Tenant Assignee Task',
          dueDate: '2026-11-20T10:00:00Z',
          customerId: 'cust_valid',
          assignedTo: 'user_from_foreign_tenant',
        }),
      ).rejects.toThrow(BadRequestException);

      expect(prisma.followUpTask.create).not.toHaveBeenCalled();
    });

    it('Scenario 10a: Follow-up findOne strips cross-tenant eager-loaded collectionCase data', async () => {
      prisma.followUpTask.findFirst.mockResolvedValue({
        id: 't_leak_test',
        title: 'Leaked Case Task',
        tenantId: 'tenant_123',
        assignedTo: 'user_123',
        collectionCaseId: 'case_foreign_tenant',
        collectionCase: {
          id: 'case_foreign_tenant',
          tenantId: 'victim_tenant_999',
          customer: { name: 'Victim Customer', email: 'secret@victim.com' },
          invoice: { number: 'INV-SECRET-01' },
        },
      });

      const res = await service.findOne('t_leak_test', mockUser);
      expect(res.collectionCase).toBeNull();
      expect(res.collectionCaseId).toBeNull();
    });

    it('Scenario 10b: Follow-up findAll sanitizes cross-tenant eager-loaded collectionCase data', async () => {
      prisma.followUpTask.findMany.mockResolvedValue([
        {
          id: 't_safe',
          title: 'Safe Task',
          tenantId: 'tenant_123',
          collectionCaseId: 'case_safe',
          collectionCase: {
            id: 'case_safe',
            tenantId: 'tenant_123',
            customer: { name: 'Safe Customer' },
          },
        },
        {
          id: 't_foreign',
          title: 'Foreign Case Task',
          tenantId: 'tenant_123',
          collectionCaseId: 'case_foreign',
          collectionCase: {
            id: 'case_foreign',
            tenantId: 'other_tenant_456',
            customer: { name: 'Leaked Other Customer' },
          },
        },
      ]);
      prisma.followUpTask.count.mockResolvedValue(2);

      const res = await service.findAll(mockUser, { page: 1, limit: 10 });
      expect(res.data).toHaveLength(2);
      expect(res.data[0].collectionCase).toBeDefined();
      expect(res.data[0].collectionCase?.customer?.name).toBe('Safe Customer');
      // Foreign case must be sanitized to null
      expect(res.data[1].collectionCase).toBeNull();
      expect(res.data[1].collectionCaseId).toBeNull();
    });

    it('Scenario 11: Agent cannot create task for collection case assigned to another agent', async () => {
      prisma.collectionCase.findFirst.mockResolvedValue({
        id: 'case_other_agent',
        customerId: 'cust_123',
        tenantId: 'tenant_123',
        assignedTo: 'agent_user_02', // assigned to different agent
      });

      await expect(
        service.create(mockAgentUser, {
          title: 'Unauthorized Agent Task',
          dueDate: '2026-11-20T10:00:00Z',
          collectionCaseId: 'case_other_agent',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(prisma.followUpTask.create).not.toHaveBeenCalled();
    });

    it('Scenario 12: Agent cannot reassign task to another user via update', async () => {
      prisma.followUpTask.findFirst.mockResolvedValue({
        id: 'task_agent_01',
        title: 'Agent Task',
        tenantId: 'tenant_123',
        assignedTo: 'agent_user_01',
      });

      await expect(
        service.update('task_agent_01', mockAgentUser, {
          assignedTo: 'agent_user_02',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(prisma.followUpTask.update).not.toHaveBeenCalled();
    });

    it('Scenario 13 (H-1): prevents AGENT self-assignment via FollowUps while preserving legitimate assigned AGENT, ADMIN, and MANAGER workflows', async () => {
      const cases = [
        {
          id: 'case_assigned',
          tenantId: 'tenant_123',
          customerId: 'cust_assigned',
          assignedTo: 'agent_user_01',
          status: 'OPEN',
        },
        {
          id: 'case_unassigned_null',
          tenantId: 'tenant_123',
          customerId: 'cust_unassigned',
          assignedTo: null,
          status: 'OPEN',
        },
        {
          id: 'case_closed_mine',
          tenantId: 'tenant_123',
          customerId: 'cust_closed_case',
          assignedTo: 'agent_user_01',
          status: 'RESOLVED',
        },
      ];
      const tasks: any[] = [];
      const customers = [
        { id: 'cust_assigned', tenantId: 'tenant_123', name: 'Assigned Co', phone: '+911111111111', company: 'Assigned' },
        { id: 'cust_unassigned', tenantId: 'tenant_123', name: 'Unassigned Co', phone: '+912222222222', company: 'Unassigned' },
        { id: 'cust_closed_case', tenantId: 'tenant_123', name: 'Closed Co', phone: '+913333333333', company: 'Closed' },
        { id: 'cust_foreign', tenantId: 'tenant_other', name: 'Foreign Co', phone: '+914444444444', company: 'Foreign' },
      ];

      const statefulPrisma: any = {
        collectionCase: {
          findFirst: vi.fn(async ({ where }: any) => {
            return cases.find((c) => c.id === where.id && c.tenantId === where.tenantId) ?? null;
          }),
          findMany: vi.fn(async ({ where }: any) => {
            return cases
              .filter(
                (c) =>
                  c.tenantId === where.tenantId &&
                  c.assignedTo === where.assignedTo &&
                  where.status.in.includes(c.status),
              )
              .map((c) => ({ customerId: c.customerId }));
          }),
        },
        followUpTask: {
          findMany: vi.fn(async ({ where }: any) => {
            return tasks
              .filter(
                (t) =>
                  t.tenantId === where.tenantId &&
                  t.assignedTo === where.assignedTo &&
                  t.done === where.done &&
                  t.customerId !== null,
              )
              .map((t) => ({ customerId: t.customerId }));
          }),
          findFirst: vi.fn(async ({ where, include }: any) => {
            const found = tasks.find((t) => t.id === where.id && t.tenantId === where.tenantId);
            if (!found) return null;
            const collectionCase =
              include?.collectionCase && found.collectionCaseId
                ? cases.find((c) => c.id === found.collectionCaseId && c.tenantId === where.tenantId) ?? null
                : undefined;
            return {
              ...found,
              ...(collectionCase !== undefined ? { collectionCase } : {}),
            };
          }),
          create: vi.fn(async ({ data }: any) => {
            const rec = { id: `task_${tasks.length + 1}`, done: false, ...data };
            tasks.push(rec);
            return rec;
          }),
          update: vi.fn(async ({ where, data }: any) => {
            const idx = tasks.findIndex((t) => t.id === where.id);
            if (idx === -1) throw new Error('Task not found');
            const next = { ...tasks[idx], ...data };
            tasks[idx] = next;
            return { ...next };
          }),
        },
        customer: {
          findFirst: vi.fn(async ({ where }: any) => {
            return customers.find((c) => c.id === where.id && c.tenantId === where.tenantId) ?? null;
          }),
        },
        user: {
          findFirst: vi.fn(async ({ where }: any) => {
            if (where.id === 'agent_user_01' && where.tenantId === 'tenant_123' && where.isActive) {
              return { id: 'agent_user_01', tenantId: 'tenant_123', isActive: true };
            }
            return null;
          }),
        },
      };

      const statefulService = new FollowUpsService(statefulPrisma as PrismaService);
      const managerUser: AuthUser = { userId: 'mgr_01', tenantId: 'tenant_123', role: 'MANAGER' };
      const { getAgentAssignedCustomerIds } = await import('../common/agent-assignment.util.js');

      // 1. AGENT cannot create follow-up for unassigned customer (collectionCaseId omitted)
      await expect(
        statefulService.create(mockAgentUser, {
          title: 'Self-assign attempt',
          dueDate: '2026-12-20T10:00:00Z',
          customerId: 'cust_unassigned',
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(tasks).toHaveLength(0);

      // 2. AGENT cannot create follow-up for an unassigned CollectionCase (assignedTo: null) or RESOLVED case
      await expect(
        statefulService.create(mockAgentUser, {
          title: 'Unassigned case attempt',
          dueDate: '2026-12-20T10:00:00Z',
          collectionCaseId: 'case_unassigned_null',
        }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        statefulService.create(mockAgentUser, {
          title: 'Closed case attempt',
          dueDate: '2026-12-20T10:00:00Z',
          collectionCaseId: 'case_closed_mine',
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(tasks).toHaveLength(0);

      // 3. Subsequent assignment lookup still strictly excludes cust_unassigned & cust_closed_case
      expect(await getAgentAssignedCustomerIds(statefulPrisma, 'tenant_123', 'agent_user_01')).toEqual([
        'cust_assigned',
      ]);

      // 4. Cross-tenant customerId is rejected with NotFoundException
      await expect(
        statefulService.create(mockAgentUser, {
          title: 'Foreign customer attempt',
          dueDate: '2026-12-20T10:00:00Z',
          customerId: 'cust_foreign',
        }),
      ).rejects.toThrow(NotFoundException);

      // 5. AGENT CAN create follow-up for legitimately assigned customer (without or with collectionCaseId)
      const legitTask = await statefulService.create(mockAgentUser, {
        title: 'Call assigned client',
        dueDate: '2026-12-20T10:00:00Z',
        customerId: 'cust_assigned',
      });
      expect(legitTask.customerId).toBe('cust_assigned');

      // 6. ADMIN and MANAGER retain full tenant workflow to create & assign tasks for any tenant customer
      const adminTask = await statefulService.create(mockUser, {
        title: 'Admin assigned follow-up',
        dueDate: '2026-12-21T10:00:00Z',
        customerId: 'cust_unassigned',
      });
      expect(adminTask.customerId).toBe('cust_unassigned');

      const managerTask = await statefulService.create(managerUser, {
        title: 'Manager assigned follow-up',
        dueDate: '2026-12-22T10:00:00Z',
        customerId: 'cust_closed_case',
        assignedTo: 'agent_user_01',
      });
      expect(managerTask.assignedTo).toBe('agent_user_01');
    });

    it('Scenario 14 (H-1 Hardening): enforces reopen authorization, validates identifiers & mismatched links, and blocks AGENT overrides', async () => {
      const cases = [
        {
          id: 'case_active_mine',
          tenantId: 'tenant_123',
          customerId: 'cust_active',
          assignedTo: 'agent_user_01',
          status: 'OPEN',
        },
        {
          id: 'case_unassigned_other',
          tenantId: 'tenant_123',
          customerId: 'cust_other',
          assignedTo: 'agent_user_02',
          status: 'OPEN',
        },
        {
          id: 'case_resolved',
          tenantId: 'tenant_123',
          customerId: 'cust_resolved',
          assignedTo: 'agent_user_01',
          status: 'RESOLVED',
        },
      ];
      const customers = [
        { id: 'cust_active', tenantId: 'tenant_123', name: 'Active Co', phone: '+9111', company: 'Active' },
        { id: 'cust_other', tenantId: 'tenant_123', name: 'Other Co', phone: '+9122', company: 'Other' },
        { id: 'cust_revoked', tenantId: 'tenant_123', name: 'Revoked Co', phone: '+9133', company: 'Revoked' },
        { id: 'cust_resolved', tenantId: 'tenant_123', name: 'Resolved Co', phone: '+9144', company: 'Resolved' },
      ];
      const tasks: any[] = [
        {
          id: 'task_done_revoked',
          tenantId: 'tenant_123',
          customerId: 'cust_revoked',
          collectionCaseId: null,
          assignedTo: 'agent_user_01',
          done: true,
          title: 'Completed standalone task',
        },
        {
          id: 'task_done_valid_case',
          tenantId: 'tenant_123',
          customerId: 'cust_active',
          collectionCaseId: 'case_active_mine',
          assignedTo: 'agent_user_01',
          done: true,
          title: 'Completed active-case task',
        },
        {
          id: 'task_done_resolved_case',
          tenantId: 'tenant_123',
          customerId: 'cust_resolved',
          collectionCaseId: 'case_resolved',
          assignedTo: 'agent_user_01',
          done: true,
          title: 'Completed resolved-case task',
        },
      ];

      const statefulPrisma: any = {
        collectionCase: {
          findFirst: vi.fn(async ({ where }: any) => {
            return cases.find((c) => c.id === where.id && c.tenantId === where.tenantId) ?? null;
          }),
          findMany: vi.fn(async ({ where }: any) => {
            return cases
              .filter(
                (c) =>
                  c.tenantId === where.tenantId &&
                  c.assignedTo === where.assignedTo &&
                  where.status.in.includes(c.status),
              )
              .map((c) => ({ customerId: c.customerId }));
          }),
        },
        followUpTask: {
          findMany: vi.fn(async ({ where }: any) => {
            return tasks
              .filter(
                (t) =>
                  t.tenantId === where.tenantId &&
                  t.assignedTo === where.assignedTo &&
                  t.done === where.done &&
                  t.customerId !== null,
              )
              .map((t) => ({ customerId: t.customerId }));
          }),
          findFirst: vi.fn(async ({ where, include }: any) => {
            const found = tasks.find((t) => t.id === where.id && t.tenantId === where.tenantId);
            if (!found) return null;
            const colCase =
              include?.collectionCase && found.collectionCaseId
                ? cases.find((c) => c.id === found.collectionCaseId && c.tenantId === where.tenantId) ?? null
                : undefined;
            return { ...found, ...(colCase !== undefined ? { collectionCase: colCase } : {}) };
          }),
          create: vi.fn(async ({ data }: any) => {
            const rec = { id: `task_${tasks.length + 1}`, done: false, ...data };
            tasks.push(rec);
            return rec;
          }),
          update: vi.fn(async ({ where, data }: any) => {
            const idx = tasks.findIndex((t) => t.id === where.id);
            if (idx === -1) throw new Error('Task not found');
            const next = { ...tasks[idx], ...data };
            tasks[idx] = next;
            return { ...next };
          }),
        },
        customer: {
          findFirst: vi.fn(async ({ where }: any) => {
            return customers.find((c) => c.id === where.id && c.tenantId === where.tenantId) ?? null;
          }),
        },
        user: {
          findFirst: vi.fn(async ({ where }: any) => {
            if (where.id === 'agent_user_02' && where.tenantId === 'tenant_123' && where.isActive) {
              return { id: 'agent_user_02', tenantId: 'tenant_123', isActive: true };
            }
            return null;
          }),
        },
      };

      const svc = new FollowUpsService(statefulPrisma as PrismaService);
      const managerUser: AuthUser = { userId: 'mgr_01', tenantId: 'tenant_123', role: 'MANAGER' };

      // 1. AGENT cannot reopen a completed task when underlying customer assignment is no longer valid
      await expect(svc.update('task_done_revoked', mockAgentUser, { done: false })).rejects.toThrow(
        ForbiddenException,
      );
      expect(tasks.find((t) => t.id === 'task_done_revoked')!.done).toBe(true);

      // 2. AGENT cannot reopen a completed task whose CollectionCase is RESOLVED or reassigned
      await expect(svc.update('task_done_resolved_case', mockAgentUser, { done: false })).rejects.toThrow(
        ForbiddenException,
      );
      cases[0].assignedTo = 'agent_user_02'; // revoke case assignment dynamically
      await expect(svc.update('task_done_valid_case', mockAgentUser, { done: false })).rejects.toThrow(
        ForbiddenException,
      );

      // Restore valid active assignment -> AGENT CAN reopen completed task when assignment is valid
      cases[0].assignedTo = 'agent_user_01';
      const reopenedByAgent = await svc.update('task_done_valid_case', mockAgentUser, { done: false });
      expect(reopenedByAgent.done).toBe(false);

      // 3. AGENT cannot modify assigned user or customer/collectionCase links on update
      await expect(
        svc.update('task_done_valid_case', mockAgentUser, { assignedTo: 'agent_user_02' }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        svc.update('task_done_valid_case', mockAgentUser, { assignedTo: '   ' }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        svc.update('task_done_valid_case', mockAgentUser, { customerId: 'cust_other' } as any),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        svc.update('task_done_valid_case', mockAgentUser, { collectionCaseId: 'case_unassigned_other' } as any),
      ).rejects.toThrow(ForbiddenException);

      // 4. AGENT submitting mismatched customerId & collectionCaseId, whitespace IDs, or assignedTo override on create
      await expect(
        svc.create(mockAgentUser, {
          title: 'Mismatched customer and case',
          dueDate: '2026-12-20T10:00:00Z',
          customerId: 'cust_active',
          collectionCaseId: 'case_unassigned_other',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        svc.create(mockAgentUser, {
          title: 'Whitespace customer',
          dueDate: '2026-12-20T10:00:00Z',
          customerId: '   ',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        svc.create(mockAgentUser, {
          title: 'Whitespace case',
          dueDate: '2026-12-20T10:00:00Z',
          collectionCaseId: '   ',
        }),
      ).rejects.toThrow(BadRequestException);

      const overrideAttempt = await svc.create(mockAgentUser, {
        title: 'Override assignedTo attempt',
        dueDate: '2026-12-20T10:00:00Z',
        customerId: 'cust_active',
        assignedTo: 'agent_user_02',
      });
      expect(overrideAttempt.assignedTo).toBe('agent_user_01');

      // 5. ADMIN and MANAGER retain full ability to reopen & reassign any tenant task
      const reopenedByAdmin = await svc.update('task_done_revoked', mockUser, { done: false });
      expect(reopenedByAdmin.done).toBe(false);

      const reassignedByManager = await svc.update('task_done_resolved_case', managerUser, {
        done: false,
        assignedTo: 'agent_user_02',
      });
      expect(reassignedByManager.done).toBe(false);
      expect(reassignedByManager.assignedTo).toBe('agent_user_02');
    });
  });
});
