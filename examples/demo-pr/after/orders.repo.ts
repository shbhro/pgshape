// PR branch: keeps indexed org lookup AND introduces an unindexed lookup on orders.order_number
declare const prisma: any;

export async function listRecentOrgOrders(orgId: number) {
  return prisma.order.findMany({
    where: { orgId },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });
}

export async function findOrderByNumber(orderNumber: string) {
  return prisma.order.findFirst({
    where: { orderNumber },
  });
}
