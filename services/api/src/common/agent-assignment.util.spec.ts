import { describe, it, expect, vi } from 'vitest';
import {
  ACTIVE_COLLECTION_CASE_STATUSES,
  getAgentAssignedCustomerIds,
  isCollectionCaseActiveStatus,
  isCustomerAssignedToAgent,
} from './agent-assignment.util.js';

describe('agent-assignment.util (Active AGENT Assignments Policy)', () => {
  const createStatefulPrisma = (initialState: {
    cases?: Array<{
      id: string;
      tenantId: string;
      customerId: string;
      assignedTo: string | null;
      status: string;
    }>;
    tasks?: Array<{
      id: string;
      tenantId: string;
      customerId: string | null;
      assignedTo: string | null;
      done: boolean;
    }>;
  }) => {
    const state = {
      cases: [...(initialState.cases ?? [])],
      tasks: [...(initialState.tasks ?? [])],
    };

    const collectionCaseFindMany = vi.fn().mockImplementation(async ({ where, select }) => {
      const allowedStatuses: string[] | undefined = where?.status?.in;
      return state.cases
        .filter((c) => {
          if (where?.tenantId !== undefined && c.tenantId !== where.tenantId) return false;
          if (where?.assignedTo !== undefined && c.assignedTo !== where.assignedTo) return false;
          if (allowedStatuses && !allowedStatuses.includes(c.status)) return false;
          return true;
        })
        .map((c) => (select?.customerId ? { customerId: c.customerId } : { ...c }));
    });

    const followUpTaskFindMany = vi.fn().mockImplementation(async ({ where, select }) => {
      return state.tasks
        .filter((t) => {
          if (where?.tenantId !== undefined && t.tenantId !== where.tenantId) return false;
          if (where?.assignedTo !== undefined && t.assignedTo !== where.assignedTo) return false;
          if (where?.done !== undefined && t.done !== where.done) return false;
          if (where?.customerId?.not === null && t.customerId === null) return false;
          return true;
        })
        .map((t) => (select?.customerId ? { customerId: t.customerId } : { ...t }));
    });

    return {
      state,
      prisma: {
        collectionCase: { findMany: collectionCaseFindMany },
        followUpTask: { findMany: followUpTaskFindMany },
      },
    };
  };

  it('uses CaseStatus.OPEN and CaseStatus.IN_PROGRESS as the exact active statuses', () => {
    expect(ACTIVE_COLLECTION_CASE_STATUSES).toEqual(['OPEN', 'IN_PROGRESS']);
    expect(isCollectionCaseActiveStatus('OPEN')).toBe(true);
    expect(isCollectionCaseActiveStatus('IN_PROGRESS')).toBe(true);
    expect(isCollectionCaseActiveStatus('RESOLVED')).toBe(false);
    expect(isCollectionCaseActiveStatus('CLOSED')).toBe(false);
    expect(isCollectionCaseActiveStatus(undefined)).toBe(false);
    expect(isCollectionCaseActiveStatus(null)).toBe(false);
  });

  it('grants access for active FollowUpTask (done: false) and excludes completed FollowUpTask (done: true)', async () => {
    const { prisma } = createStatefulPrisma({
      tasks: [
        { id: 't_active', tenantId: 't1', customerId: 'cust_active', assignedTo: 'agent_1', done: false },
        { id: 't_done', tenantId: 't1', customerId: 'cust_done', assignedTo: 'agent_1', done: true },
      ],
    });

    const ids = await getAgentAssignedCustomerIds(prisma, 't1', 'agent_1');
    expect(ids).toEqual(['cust_active']);
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', 'cust_active')).toBe(true);
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', 'cust_done')).toBe(false);

    expect(prisma.followUpTask.findMany).toHaveBeenCalledWith({
      where: {
        tenantId: 't1',
        assignedTo: 'agent_1',
        done: false,
        customerId: { not: null },
      },
      select: { customerId: true },
    });
  });

  it('grants access for OPEN and IN_PROGRESS CollectionCases and excludes RESOLVED and CLOSED CollectionCases', async () => {
    const { prisma } = createStatefulPrisma({
      cases: [
        { id: 'c_open', tenantId: 't1', customerId: 'cust_open', assignedTo: 'agent_1', status: 'OPEN' },
        { id: 'c_prog', tenantId: 't1', customerId: 'cust_prog', assignedTo: 'agent_1', status: 'IN_PROGRESS' },
        { id: 'c_res', tenantId: 't1', customerId: 'cust_res', assignedTo: 'agent_1', status: 'RESOLVED' },
        { id: 'c_cls', tenantId: 't1', customerId: 'cust_cls', assignedTo: 'agent_1', status: 'CLOSED' },
      ],
    });

    const ids = await getAgentAssignedCustomerIds(prisma, 't1', 'agent_1');
    expect(ids).toEqual(['cust_open', 'cust_prog']);
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', 'cust_open')).toBe(true);
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', 'cust_prog')).toBe(true);
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', 'cust_res')).toBe(false);
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', 'cust_cls')).toBe(false);

    expect(prisma.collectionCase.findMany).toHaveBeenCalledWith({
      where: {
        tenantId: 't1',
        assignedTo: 'agent_1',
        status: { in: ['OPEN', 'IN_PROGRESS'] },
      },
      select: { customerId: true },
    });
  });

  it('revokes access immediately on task completion, case closure, reassignment, or deletion', async () => {
    const { state, prisma } = createStatefulPrisma({
      cases: [
        { id: 'c1', tenantId: 't1', customerId: 'cust_1', assignedTo: 'agent_1', status: 'IN_PROGRESS' },
        { id: 'c2', tenantId: 't1', customerId: 'cust_2', assignedTo: 'agent_1', status: 'OPEN' },
      ],
      tasks: [
        { id: 't1', tenantId: 't1', customerId: 'cust_3', assignedTo: 'agent_1', done: false },
        { id: 't2', tenantId: 't1', customerId: 'cust_4', assignedTo: 'agent_1', done: false },
      ],
    });

    expect(await getAgentAssignedCustomerIds(prisma, 't1', 'agent_1')).toEqual([
      'cust_1',
      'cust_2',
      'cust_3',
      'cust_4',
    ]);

    // 1. Resolve case c1
    state.cases[0].status = 'RESOLVED';
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', 'cust_1')).toBe(false);

    // 2. Reassign case c2 to agent_2
    state.cases[1].assignedTo = 'agent_2';
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', 'cust_2')).toBe(false);
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_2', 'cust_2')).toBe(true);

    // 3. Mark task t1 done
    state.tasks[0].done = true;
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', 'cust_3')).toBe(false);

    // 4. Delete task t2
    state.tasks.splice(1, 1);
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', 'cust_4')).toBe(false);
    expect(await getAgentAssignedCustomerIds(prisma, 't1', 'agent_1')).toEqual([]);
  });

  it('defense-in-depth post-filtering excludes RESOLVED/CLOSED cases, done tasks, and cross-tenant rows even if mock ignores where filters', async () => {
    const naiveMockPrisma = {
      collectionCase: {
        findMany: vi.fn().mockResolvedValue([
          { customerId: 'cust_ok', status: 'OPEN', tenantId: 't1', assignedTo: 'agent_1' },
          { customerId: 'cust_res', status: 'RESOLVED', tenantId: 't1', assignedTo: 'agent_1' },
          { customerId: 'cust_closed', status: 'CLOSED', tenantId: 't1', assignedTo: 'agent_1' },
          { customerId: 'cust_foreign', status: 'OPEN', tenantId: 't2', assignedTo: 'agent_1' },
          { customerId: 'cust_other_agent', status: 'OPEN', tenantId: 't1', assignedTo: 'agent_2' },
        ]),
      },
      followUpTask: {
        findMany: vi.fn().mockResolvedValue([
          { customerId: 'cust_task_ok', done: false, tenantId: 't1', assignedTo: 'agent_1' },
          { customerId: 'cust_task_done', done: true, tenantId: 't1', assignedTo: 'agent_1' },
          { customerId: null, done: false, tenantId: 't1', assignedTo: 'agent_1' },
        ]),
      },
    };

    const ids = await getAgentAssignedCustomerIds(naiveMockPrisma, 't1', 'agent_1');
    expect(ids).toEqual(['cust_ok', 'cust_task_ok']);
  });

  it('preserves tenant scoping and fails closed on empty/invalid inputs or query errors', async () => {
    const { prisma } = createStatefulPrisma({
      cases: [
        { id: 'c_t2', tenantId: 't2', customerId: 'cust_t2', assignedTo: 'agent_1', status: 'OPEN' },
      ],
    });

    expect(await getAgentAssignedCustomerIds(prisma, 't1', 'agent_1')).toEqual([]);
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', 'cust_t2')).toBe(false);
    expect(await getAgentAssignedCustomerIds(prisma, '', 'agent_1')).toEqual([]);
    expect(await getAgentAssignedCustomerIds(prisma, 't1', '   ')).toEqual([]);
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', null)).toBe(false);
    expect(await isCustomerAssignedToAgent(prisma, 't1', 'agent_1', '  ')).toBe(false);

    const failingPrisma = {
      collectionCase: { findMany: vi.fn().mockRejectedValue(new Error('DB down')) },
      followUpTask: { findMany: vi.fn().mockResolvedValue([]) },
    };
    expect(await getAgentAssignedCustomerIds(failingPrisma, 't1', 'agent_1')).toEqual([]);
    expect(await isCustomerAssignedToAgent(failingPrisma, 't1', 'agent_1', 'cust_1')).toBe(false);
  });
});
