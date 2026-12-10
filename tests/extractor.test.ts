import { describe, expect, it } from 'vitest';
import {
  extractChangedFilesFromGitDiff,
  extractFromDrizzle,
  extractFromPrisma,
  extractFromRawSql,
  extractQueriesFromSource,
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
