import { describe, expect, it } from 'vitest';
import {
  extractChangedFilesFromGitDiff,
  extractFromDrizzle,
  extractFromPrisma,
  extractFromRawSql,
  extractQueriesFromSource,
  formatSqlIdent,
} from '../src/extractor';
import type { PgShapeV1, PlannerGucs } from '../src/schema';

const SAMPLE_GUCS: PlannerGucs = {
  random_page_cost: '1.1',
  seq_page_cost: '1',
  effective_cache_size: '4GB',
  work_mem: '16MB',
  cpu_tuple_cost: '0.01',
  cpu_index_tuple_cost: '0.005',
  cpu_operator_cost: '0.0025',
  max_parallel_workers_per_gather: '2',
  parallel_tuple_cost: '0.1',
  parallel_setup_cost: '1000',
  default_statistics_target: '100',
  jit: 'off',
};

const FIXTURE_SHAPE: PgShapeV1 = {
  version: '1.0',
  captured_at: '2026-12-10T00:00:00Z',
  pg_major_version: 18,
  pg_server_version: '18.1',
  planner_gucs: SAMPLE_GUCS,
  warnings: [],
  relations: [
    {
      schemaname: 'public',
      relname: 'orders',
      relpages: 31889,
      reltuples: 1500000,
      relallvisible: 31889,
      rls_enabled: false,
      rls_blocked_stats: false,
      extended_stats_present: [],
      indexes: [],
      attributes: [
        {
          attname: 'org_id',
          data_type: 'bigint',
          udt_name: 'int8',
          typtype: 'b',
          atttypmod: -1,
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 8,
          n_distinct: 500,
          most_common_vals: ['1000001'],
          most_common_freqs: [0.35],
          histogram_bounds: ['2000001', '2000002'],
          correlation: 0.4,
          mcv_token_map_hint: { hot_top1: '1000001', cold_synthetic: '9000001', top1_freq: 0.35 },
        },
        {
          attname: 'order_number',
          data_type: 'character varying(32)',
          udt_name: 'varchar',
          typtype: 'b',
          atttypmod: 36,
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 16,
          n_distinct: -1,
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: ['__pgshape_hb_0001', '__pgshape_hb_0002'],
          correlation: 0.01,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: '__pgshape_cold_0001', top1_freq: 0 },
        },
        {
          attname: 'status',
          data_type: 'order_status',
          udt_name: 'order_status',
          typtype: 'e',
          atttypmod: -1,
          scrub_tier: 'tier1_exact',
          null_frac: 0,
          avg_width: 4,
          n_distinct: 6,
          most_common_vals: ['delivered', 'pending'],
          most_common_freqs: [0.95, 0.005],
          histogram_bounds: null,
          correlation: 0.2,
          mcv_token_map_hint: { hot_top1: 'delivered', cold_synthetic: null, top1_freq: 0.95 },
        },
        {
          attname: 'total_cents',
          data_type: 'integer',
          udt_name: 'int4',
          typtype: 'b',
          atttypmod: -1,
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 4,
          n_distinct: 50000,
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: ['200001', '200002'],
          correlation: 0.05,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: '900001', top1_freq: 0 },
        },
        {
          attname: 'created_at',
          data_type: 'timestamp with time zone',
          udt_name: 'timestamptz',
          typtype: 'b',
          atttypmod: -1,
          scrub_tier: 'tier1_coarsened',
          null_frac: 0,
          avg_width: 8,
          n_distinct: 8200,
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: ['2026-01-01T00:00:00Z', '2026-12-01T00:00:00Z'],
          correlation: 0.01,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: null, top1_freq: 0 },
        },
      ],
    },
    {
      schemaname: 'public',
      relname: 'users',
      relpages: 5445,
      reltuples: 200000,
      relallvisible: 5445,
      rls_enabled: false,
      rls_blocked_stats: false,
      extended_stats_present: [],
      indexes: [],
      attributes: [
        {
          attname: 'email',
          data_type: 'text',
          udt_name: 'text',
          typtype: 'b',
          atttypmod: -1,
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 28,
          n_distinct: -1,
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: ['__pgshape_hb_0001', '__pgshape_hb_0002'],
          correlation: 0.01,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: '__pgshape_cold_0001', top1_freq: 0 },
        },
      ],
    },
  ],
};

describe('Week-2 Module 1: PR-Diff SQL + Prisma + Drizzle Extractor', () => {
  it('1. extracts raw SQL statements from .sql files and ignores pure DDL', () => {
    const sqlFile = `
      -- Report query
      SELECT id, org_id, total_cents FROM orders WHERE order_number = 'ORD-123';
      CREATE INDEX idx_tmp ON orders (order_number);
      WITH recent AS (SELECT id FROM orders WHERE org_id = 42 LIMIT 10)
      SELECT * FROM recent;
    `;

    const extracted = extractFromRawSql('queries/report.sql', sqlFile);
    expect(extracted).toHaveLength(2);
    expect(extracted[0].sourceKind).toBe('raw_sql');
    expect(extracted[0].resolvable).toBe(true);
    expect(extracted[0].sql).toContain("WHERE order_number = 'ORD-123'");
    expect(extracted[1].sql).toContain('WITH recent AS');
  });

  it('2. extracts Prisma findMany / findFirst / count calls into executable PG SQL and maps camelCase -> snake_case', () => {
    const tsCode = `
      export async function getRecentPendingOrders(orgId: number) {
        return prisma.order.findMany({
          where: {
            orgId,
            status: 'pending',
            totalCents: { gt: 99500 },
          },
          orderBy: { createdAt: 'desc' },
          take: 25,
          skip: 50,
        });
      }

      export async function findByEmail(email: string) {
        return prisma.user.findFirst({
          where: { email },
        });
      }
    `;

    const extracted = extractFromPrisma('src/orders.repo.ts', tsCode, FIXTURE_SHAPE);
    expect(extracted).toHaveLength(2);

    const q1 = extracted[0];
    expect(q1.sourceKind).toBe('prisma');
    expect(q1.resolvable).toBe(true);
    expect(q1.sql).toContain('FROM orders');
    expect(q1.sql).toContain('org_id =');
    expect(q1.sql).toContain("status = 'pending'");
    expect(q1.sql).toContain('total_cents > 99500');
    expect(q1.sql).toContain('ORDER BY created_at DESC');
    expect(q1.sql).toContain('LIMIT 25');
    expect(q1.sql).toContain('OFFSET 50');

    const q2 = extracted[1];
    expect(q2.resolvable).toBe(true);
    expect(q2.sql).toContain('FROM users');
    expect(q2.sql).toContain('email =');
    expect(q2.sql).toContain('LIMIT 1');
  });

  it('3. marks opaque dynamic Prisma where objects as UNRESOLVABLE_DYNAMIC (never hallucinates)', () => {
    const tsCode = `
      export async function searchOrders(dynamicFilter: any) {
        return prisma.order.findMany({
          where: dynamicFilter,
          take: 20,
        });
      }
    `;

    const extracted = extractFromPrisma('src/search.ts', tsCode, FIXTURE_SHAPE);
    expect(extracted).toHaveLength(1);
    expect(extracted[0].resolvable).toBe(false);
    expect(extracted[0].unresolvableReason).toBe('UNRESOLVABLE_DYNAMIC');
  });

  it('4. extracts Drizzle select/from/where/orderBy/limit chains into executable PG SQL', () => {
    const tsCode = `
      import { and, desc, eq, gt } from 'drizzle-orm';

      export async function listHighValueOrders(orgId: number) {
        return db
          .select({ id: orders.id, totalCents: orders.totalCents })
          .from(orders)
          .where(and(eq(orders.orgId, orgId), gt(orders.totalCents, 99500)))
          .orderBy(desc(orders.createdAt))
          .limit(20)
          .offset(10);
      }
    `;

    const extracted = extractFromDrizzle('src/drizzle-orders.ts', tsCode, FIXTURE_SHAPE);
    expect(extracted).toHaveLength(1);
    expect(extracted[0].sourceKind).toBe('drizzle');
    expect(extracted[0].resolvable).toBe(true);
    expect(extracted[0].sql).toContain('FROM orders');
    expect(extracted[0].sql).toContain('org_id =');
    expect(extracted[0].sql).toContain('total_cents > 99500');
    expect(extracted[0].sql).toContain('ORDER BY created_at DESC');
    expect(extracted[0].sql).toContain('LIMIT 20');
    expect(extracted[0].sql).toContain('OFFSET 10');
  });

  it('5. Layer A triage skips non-DB files cleanly and parses git diff changed file paths', () => {
    const nonDbCode = `
      export function formatCurrency(cents: number): string {
        return '$' + (cents / 100).toFixed(2);
      }
    `;
    expect(extractQueriesFromSource('src/utils/format.ts', nonDbCode, FIXTURE_SHAPE)).toEqual([]);

    const diff = [
      'diff --git a/src/orders.repo.ts b/src/orders.repo.ts',
      '--- a/src/orders.repo.ts',
      '+++ b/src/orders.repo.ts',
      '@@ -1,2 +1,3 @@',
      '+const x = 1;',
      'diff --git a/queries/report.sql b/queries/report.sql',
      '--- /dev/null',
      '+++ b/queries/report.sql',
      '@@ -0,0 +1 @@',
      '+SELECT * FROM orders;',
    ].join('\n');

    expect(extractChangedFilesFromGitDiff(diff)).toEqual([
      'src/orders.repo.ts',
      'queries/report.sql',
    ]);
  });
});

const PRISMA_CAMEL_SHAPE: PgShapeV1 = {
  version: '1.0',
  captured_at: '2026-12-10T00:00:00Z',
  pg_major_version: 18,
  pg_server_version: '18.1',
  planner_gucs: SAMPLE_GUCS,
  warnings: [],
  relations: [
    ...FIXTURE_SHAPE.relations,
    {
      schemaname: 'public',
      relname: 'OrderItem',
      relpages: 12000,
      reltuples: 600000,
      relallvisible: 12000,
      rls_enabled: false,
      rls_blocked_stats: false,
      extended_stats_present: [],
      indexes: [],
      attributes: [
        {
          attname: 'computedLabel',
          data_type: 'text',
          udt_name: 'text',
          typtype: 'b',
          atttypmod: -1,
          attgenerated: 's',
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 16,
          n_distinct: -1,
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: null,
          correlation: 0.01,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: null, top1_freq: 0 },
        },
        {
          attname: 'orderNumber',
          data_type: 'character varying(32)',
          udt_name: 'varchar',
          typtype: 'b',
          atttypmod: 36,
          attgenerated: '',
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 16,
          n_distinct: -1,
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: ['__pgshape_hb_0001', '__pgshape_hb_0002'],
          correlation: 0.01,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: '__pgshape_cold_0001', top1_freq: 0 },
        },
        {
          attname: 'orgId',
          data_type: 'bigint',
          udt_name: 'int8',
          typtype: 'b',
          atttypmod: -1,
          attgenerated: '',
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 8,
          n_distinct: 500,
          most_common_vals: ['1000001'],
          most_common_freqs: [0.35],
          histogram_bounds: ['2000001', '2000002'],
          correlation: 0.4,
          mcv_token_map_hint: { hot_top1: '1000001', cold_synthetic: '9000001', top1_freq: 0.35 },
        },
        {
          attname: 'createdAt',
          data_type: 'timestamp with time zone',
          udt_name: 'timestamptz',
          typtype: 'b',
          atttypmod: -1,
          attgenerated: '',
          scrub_tier: 'tier1_coarsened',
          null_frac: 0,
          avg_width: 8,
          n_distinct: 8200,
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: ['2026-01-01T00:00:00Z', '2026-12-01T00:00:00Z'],
          correlation: 0.01,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: null, top1_freq: 0 },
        },
      ],
    },
    {
      schemaname: 'public',
      relname: 'User',
      relpages: 4000,
      reltuples: 150000,
      relallvisible: 4000,
      rls_enabled: false,
      rls_blocked_stats: false,
      extended_stats_present: [],
      indexes: [],
      attributes: [
        {
          attname: 'email',
          data_type: 'text',
          udt_name: 'text',
          typtype: 'b',
          atttypmod: -1,
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 28,
          n_distinct: -1,
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: null,
          correlation: 0.01,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: null, top1_freq: 0 },
        },
        {
          attname: 'user',
          data_type: 'text',
          udt_name: 'text',
          typtype: 'b',
          atttypmod: -1,
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 16,
          n_distinct: -1,
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: null,
          correlation: 0.01,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: null, top1_freq: 0 },
        },
      ],
    },
  ],
};

describe('Week-4 Task 3: Quoted Identifiers, Drizzle Relational, Writes & Structural Metadata', () => {
  it('6. formatSqlIdent quotes PascalCase, camelCase, and PG reserved keywords while leaving normal lowercase identifiers bare', () => {
    expect(formatSqlIdent('orders')).toBe('orders');
    expect(formatSqlIdent('users')).toBe('users');
    expect(formatSqlIdent('status')).toBe('status');
    expect(formatSqlIdent('action')).toBe('action');
    expect(formatSqlIdent('role')).toBe('role');
    expect(formatSqlIdent('id')).toBe('id');
    expect(formatSqlIdent('email')).toBe('email');
    expect(formatSqlIdent('order_number')).toBe('order_number');
    expect(formatSqlIdent('created_at')).toBe('created_at');

    expect(formatSqlIdent('OrderItem')).toBe('"OrderItem"');
    expect(formatSqlIdent('User')).toBe('"User"');
    expect(formatSqlIdent('orderNumber')).toBe('"orderNumber"');
    expect(formatSqlIdent('createdAt')).toBe('"createdAt"');
    expect(formatSqlIdent('user')).toBe('"user"');
    expect(formatSqlIdent('order')).toBe('"order"');
    expect(formatSqlIdent('group')).toBe('"group"');
    expect(formatSqlIdent('select')).toBe('"select"');
    expect(formatSqlIdent('a"b')).toBe('"a""b"');
  });

  it('7. extracts Prisma PascalCase/camelCase models and reserved identifiers with exact quoting and raw primaryTable', () => {
    const tsCode = `
      export async function findOrderItems(orderNumber: string) {
        return prisma.orderItem.findMany({
          select: { orderNumber: true, createdAt: true },
          where: { orderNumber, orgId: 42 },
          orderBy: { createdAt: 'desc' },
          take: 10,
        });
      }

      export async function findReservedUser(handle: string) {
        return prisma.user.findFirst({
          where: { user: handle, email: 'a@example.com' },
        });
      }
    `;

    const extracted = extractFromPrisma('src/items.repo.ts', tsCode, PRISMA_CAMEL_SHAPE);
    expect(extracted).toHaveLength(2);

    expect(extracted[0].sql).toBe(
      `SELECT "orderNumber", "createdAt" FROM "OrderItem" WHERE "orderNumber" = '__placeholder__' AND "orgId" = 42 ORDER BY "createdAt" DESC LIMIT 10`
    );
    expect(extracted[0].primaryTable).toBe('OrderItem');
    expect(extracted[0].enclosingSymbol).toBe('findOrderItems');
    expect(extracted[0].occurrenceIndex).toBe(0);

    expect(extracted[1].sql).toBe(
      `SELECT * FROM "User" WHERE "user" = '__placeholder__' AND email = 'a@example.com' LIMIT 1`
    );
    expect(extracted[1].primaryTable).toBe('User');
    expect(extracted[1].enclosingSymbol).toBe('findReservedUser');
    expect(extracted[1].occurrenceIndex).toBe(0);
  });

  it('8. extracts Drizzle relational queries (db.query.*.findMany|findFirst) with callback destructured/ops params and no Prisma double-extraction', () => {
    const tsCode = `
      export async function listRelationalOrders(input: { orgId: number; orderNumber: string }) {
        const a = await db.query.orders.findMany({
          columns: { orgId: true, orderNumber: true },
          where: (t, { eq, and, gt }) => and(eq(t.orgId, input.orgId), gt(t.totalCents, 100)),
          orderBy: (t, { desc, asc }) => [desc(t.createdAt), asc(t.orderNumber)],
          limit: 25,
          offset: 5,
        });
        const b = await prismaDb.query.orderItem.findFirst({
          where: (t, ops) => {
            return ops.eq(t.orderNumber, input.orderNumber);
          },
        });
        const c = await db.query.orders.findFirst();
        return { a, b, c };
      }
    `;

    const extracted = extractQueriesFromSource('src/drizzle-rel.ts', tsCode, PRISMA_CAMEL_SHAPE);
    expect(extracted).toHaveLength(3);
    expect(extracted.every((q) => q.sourceKind === 'drizzle')).toBe(true);

    expect(extracted[0].sql).toBe(
      `SELECT org_id, order_number FROM orders WHERE org_id = 42 AND total_cents > 100 ORDER BY created_at DESC, order_number ASC LIMIT 25 OFFSET 5`
    );
    expect(extracted[0].enclosingSymbol).toBe('listRelationalOrders');
    expect(extracted[0].primaryTable).toBe('orders');
    expect(extracted[0].occurrenceIndex).toBe(0);

    expect(extracted[1].sql).toBe(
      `SELECT * FROM "OrderItem" WHERE "orderNumber" = '__placeholder__' LIMIT 1`
    );
    expect(extracted[1].primaryTable).toBe('OrderItem');
    expect(extracted[1].occurrenceIndex).toBe(1);

    expect(extracted[2].sql).toBe('SELECT * FROM orders LIMIT 1');
    expect(extracted[2].occurrenceIndex).toBe(2);
  });

  it('9. fixes Drizzle RHS PropertyAccessExpression bug (input.orgId -> typed placeholder, join still column-to-column)', () => {
    const tsCode = `
      export async function getOrdersWithInput(input: { orgId: number }) {
        return db
          .select()
          .from(orders)
          .where(eq(orders.orgId, input.orgId));
      }

      export async function getJoinedOrders(input: { email: string }) {
        return db
          .select()
          .from(orders)
          .innerJoin(users, eq(orders.orgId, users.email))
          .where(eq(users.email, input.email));
      }
    `;

    const extracted = extractFromDrizzle('src/drizzle-rhs.ts', tsCode, FIXTURE_SHAPE);
    expect(extracted).toHaveLength(2);
    expect(extracted[0].sql).toBe('SELECT * FROM orders WHERE org_id = 42');
    expect(extracted[0].sql).not.toContain('input.');

    expect(extracted[1].sql).toContain('INNER JOIN users ON orders.org_id = users.email');
    expect(extracted[1].sql).toContain("WHERE email = '__placeholder__'");
    expect(extracted[1].sql).not.toContain('input.');
  });

  it('10. extracts Prisma and Drizzle write queries (update/updateMany/delete/deleteMany) with dynamic self-assignment skipping generated cols, ignores Map.delete, and extracts $executeRaw', () => {
    const tsCode = `
      export class OrderWriter {
        async archiveItems(payload: any, orderNumber: string) {
          const cache = new Map<string, number>();
          cache.delete(orderNumber);
          const seen = new Set<string>();
          seen.delete('orders');

          await prisma.orderItem.updateMany({
            where: { orderNumber },
            data: payload,
          });

          await prisma.orderItem.deleteMany({
            where: { orgId: 42 },
          });

          await db.update(orderItem).set(payload).where(eq(orderItem.orderNumber, orderNumber));

          await db.delete(orders).where(eq(orders.orderNumber, orderNumber));

          await prisma.$executeRaw\`DELETE FROM "OrderItem" WHERE "orderNumber" = \${orderNumber}\`;
        }
      }
    `;

    const extracted = extractQueriesFromSource('src/writer.ts', tsCode, PRISMA_CAMEL_SHAPE);
    expect(extracted).toHaveLength(5);

    // 1. Prisma updateMany with dynamic payload -> skips attgenerated='s' (computedLabel), picks orderNumber
    expect(extracted[0].sourceKind).toBe('prisma');
    expect(extracted[0].sql).toBe(
      `UPDATE "OrderItem" SET "orderNumber" = "orderNumber" WHERE "orderNumber" = '__placeholder__'`
    );
    expect(extracted[0].enclosingSymbol).toBe('OrderWriter.archiveItems');
    expect(extracted[0].primaryTable).toBe('OrderItem');
    expect(extracted[0].occurrenceIndex).toBe(0);

    // 2. Prisma deleteMany
    expect(extracted[1].sourceKind).toBe('prisma');
    expect(extracted[1].sql).toBe(`DELETE FROM "OrderItem" WHERE "orgId" = 42`);
    expect(extracted[1].occurrenceIndex).toBe(1);

    // 3. Drizzle update with dynamic .set(payload) -> skips computedLabel, picks orderNumber
    expect(extracted[2].sourceKind).toBe('drizzle');
    expect(extracted[2].sql).toBe(
      `UPDATE "OrderItem" SET "orderNumber" = "orderNumber" WHERE "orderNumber" = '__placeholder__'`
    );
    expect(extracted[2].occurrenceIndex).toBe(2);

    // 4. Drizzle delete
    expect(extracted[3].sourceKind).toBe('drizzle');
    expect(extracted[3].sql).toBe(`DELETE FROM orders WHERE order_number = '__placeholder__'`);
    expect(extracted[3].occurrenceIndex).toBe(3);

    // 5. Prisma $executeRaw
    expect(extracted[4].sourceKind).toBe('raw_sql');
    expect(extracted[4].sql).toBe(`DELETE FROM "OrderItem" WHERE "orderNumber" = $1`);
    expect(extracted[4].primaryTable).toBe('OrderItem');
    expect(extracted[4].enclosingSymbol).toBe('OrderWriter.archiveItems');
    expect(extracted[4].occurrenceIndex).toBe(4);
  });

  it('11. extracts structural metadata for .sql files (-- name:, primaryTable, occurrenceIndex) and TS arrow/property/top-level symbols', () => {
    const sqlFile = `
      -- name: GetOrderByNumber
      SELECT id FROM orders WHERE order_number = 'ORD-1';

      -- name: GetOrderByNumber
      SELECT id FROM orders WHERE org_id = 42;

      -- name: PurgeItems
      DELETE FROM public."OrderItem" WHERE "orderNumber" = 'ORD-1';

      UPDATE "User" SET email = 'x@y.z' WHERE "user" = 'alice';
    `;

    const raw = extractFromRawSql('queries/ops.sql', sqlFile);
    expect(raw).toHaveLength(4);
    expect(raw[0].enclosingSymbol).toBe('GetOrderByNumber');
    expect(raw[0].primaryTable).toBe('orders');
    expect(raw[0].occurrenceIndex).toBe(0);

    expect(raw[1].enclosingSymbol).toBe('GetOrderByNumber');
    expect(raw[1].primaryTable).toBe('orders');
    expect(raw[1].occurrenceIndex).toBe(1);

    expect(raw[2].enclosingSymbol).toBe('PurgeItems');
    expect(raw[2].primaryTable).toBe('OrderItem');
    expect(raw[2].occurrenceIndex).toBe(0);

    expect(raw[3].enclosingSymbol).toBeNull();
    expect(raw[3].primaryTable).toBe('User');
    expect(raw[3].occurrenceIndex).toBe(0);

    const tsCode = `
      const fetchViaVar = async () => prisma.order.findMany({ where: { orgId: 1 } });
      const repo = {
        fetchViaProp: async () => prisma.order.findFirst({ where: { orgId: 2 } }),
      };
      prisma.order.count({ where: { orgId: 3 } });
    `;
    const tsExtracted = extractFromPrisma('src/symbols.ts', tsCode, FIXTURE_SHAPE);
    expect(tsExtracted.map((q) => q.enclosingSymbol)).toEqual([
      'fetchViaVar',
      'fetchViaProp',
      null,
    ]);
  });
});
