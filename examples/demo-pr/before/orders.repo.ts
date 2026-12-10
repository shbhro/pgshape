// Base branch (main): uses existing composite index idx_orders_org_created (org_id, created_at DESC)
declare const prisma: any;

export async function listRecentOrgOrders(orgId: number) {
  return prisma.order.findMany({
    where: { orgId },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });
}
