export const ACTIVE_COLLECTION_CASE_STATUSES = ['OPEN', 'IN_PROGRESS'] as const;

export function isCollectionCaseActiveStatus(status: unknown): boolean {
  return (
    typeof status === 'string' &&
    (ACTIVE_COLLECTION_CASE_STATUSES as readonly string[]).includes(status)
  );
}

/**
 * Resolves customer IDs with an active AGENT assignment in the given tenant:
 * - CollectionCase assigned to the user with status in OPEN or IN_PROGRESS
 * - FollowUpTask assigned to the user with done === false and non-null customerId
 * Fails closed to [] on missing inputs or query failure.
 */
export async function getAgentAssignedCustomerIds(
  prisma: any,
  tenantId: string,
  userId: string,
): Promise<string[]> {
  if (!prisma || typeof tenantId !== 'string' || !tenantId.trim() || typeof userId !== 'string' || !userId.trim()) {
    return [];
  }

  try {
    const [assignedCases, assignedTasks] = await Promise.all([
      typeof prisma?.collectionCase?.findMany === 'function'
        ? prisma.collectionCase.findMany({
            where: {
              tenantId,
              assignedTo: userId,
              status: { in: [...ACTIVE_COLLECTION_CASE_STATUSES] },
            },
            select: { customerId: true },
          })
        : [],
      typeof prisma?.followUpTask?.findMany === 'function'
        ? prisma.followUpTask.findMany({
            where: {
              tenantId,
              assignedTo: userId,
              done: false,
              customerId: { not: null },
            },
            select: { customerId: true },
          })
        : [],
    ]);
    const allowed = new Set<string>();
    (assignedCases || []).forEach((c: any) => {
      if (typeof c?.customerId !== 'string' || !c.customerId.trim()) return;
      if (c.tenantId !== undefined && c.tenantId !== tenantId) return;
      if (c.assignedTo !== undefined && c.assignedTo !== userId) return;
      if (c.status !== undefined && !isCollectionCaseActiveStatus(c.status)) return;
      allowed.add(c.customerId);
    });
    (assignedTasks || []).forEach((t: any) => {
      if (typeof t?.customerId !== 'string' || !t.customerId.trim()) return;
      if (t.tenantId !== undefined && t.tenantId !== tenantId) return;
      if (t.assignedTo !== undefined && t.assignedTo !== userId) return;
      if (t.done !== undefined && t.done !== false) return;
      allowed.add(t.customerId);
    });
    return Array.from(allowed);
  } catch {
    return [];
  }
}

export async function isCustomerAssignedToAgent(
  prisma: any,
  tenantId: string,
  userId: string,
  customerId?: string | null,
): Promise<boolean> {
  if (typeof customerId !== 'string' || !customerId.trim()) return false;
  const allowedIds = await getAgentAssignedCustomerIds(prisma, tenantId, userId);
  return allowedIds.includes(customerId);
}
