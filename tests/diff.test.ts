import { describe, expect, it } from 'vitest';
import {
  classifyQueryDelta,
  diffPrAgainstMain,
  matchPrQueriesToBase,
} from '../src/diff';
import type { ExtractedQuery } from '../src/extractor';
import type { ExplainPlanSummary } from '../src/explainer';
import type { PgQueryClient } from '../src/collector';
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
      ],
    },
  ],
};

function makePlan(
  scan: 'SEQ_SCAN' | 'INDEX_SCAN' | 'INDEX_ONLY_SCAN',
  totalCost: number
): ExplainPlanSummary {
  return {
    primaryScanClass: scan,
    scanClasses: [scan],
    primaryJoinClass: null,
    totalCost,
    startupCost: 0,
    planRows: 100,
    nodeTypes: [scan],
    rawPlan: [],
  };
}

describe('Week-2 Module 3: main-vs-PR Plan Regression Diff Engine (diff.ts)', () => {
  it('1. classifyQueryDelta flags INDEX_SCAN -> SEQ_SCAN and new large-table SEQ_SCAN as CRITICAL', () => {
    const reg = classifyQueryDelta({
      basePlan: makePlan('INDEX_SCAN', 4.5),
      prPlan: makePlan('SEQ_SCAN', 31889.6),
      confidence: 'HIGH',
      hotTenantFlip: false,
      pass2ScanClass: null,
      tableReltuples: 1500000,
    });
    expect(reg.status).toBe('REGRESSION');
    expect(reg.severity).toBe('CRITICAL');
    expect(reg.costMultiplier).toBeGreaterThan(7000);

    const newSeq = classifyQueryDelta({
      basePlan: null,
      prPlan: makePlan('SEQ_SCAN', 31889.6),
      confidence: 'HIGH',
      hotTenantFlip: false,
      pass2ScanClass: null,
      tableReltuples: 1500000,
    });
    expect(newSeq.status).toBe('NEW_SEQ_SCAN');
    expect(newSeq.severity).toBe('CRITICAL');

    // Tiny table (< 10,000 rows) Seq Scan is normal -> OK
    const tinySeq = classifyQueryDelta({
      basePlan: null,
      prPlan: makePlan('SEQ_SCAN', 15),
      confidence: 'HIGH',
      hotTenantFlip: false,
      pass2ScanClass: null,
      tableReltuples: 500,
    });
    expect(tinySeq.status).toBe('UNCHANGED');
    expect(tinySeq.severity).toBe('OK');

    // Hot-tenant flip on indexed typical query -> WARNING
    const skew = classifyQueryDelta({
      basePlan: null,
      prPlan: makePlan('INDEX_SCAN', 120),
      confidence: 'HIGH',
      hotTenantFlip: true,
      pass2ScanClass: 'SEQ_SCAN',
      tableReltuples: 1500000,
    });
    expect(skew.status).toBe('HOT_TENANT_FLIP');
    expect(skew.severity).toBe('WARNING');
  });

  it('2. diffPrAgainstMain detects new unindexed PR query, attaches HypoPG fix, and preserves UNRESOLVABLE queries', async () => {
    let hypoActive = false;

    const mockClient: PgQueryClient = {
      async query<T = Record<string, unknown>>(text: string): Promise<{ rows: T[] }> {
        if (text.includes('hypopg_create_index')) {
          hypoActive = true;
          return {
            rows: [{ indexrelid: 18001, indexname: '<18001>btree_orders_order_number' }] as unknown as T[],
          };
        }
        if (text.includes('hypopg_relation_size')) {
          return { rows: [{ size_bytes: '58785792' }] as unknown as T[] };
        }
        if (text.includes('hypopg_reset')) {
          hypoActive = false;
          return { rows: [] as unknown as T[] };
        }
        if (text.startsWith('EXPLAIN')) {
          const plan = hypoActive
            ? {
                'Node Type': 'Index Scan',
                'Index Name': '<18001>btree_orders_order_number',
                'Startup Cost': 0.43,
                'Total Cost': 2.27,
                'Plan Rows': 1,
              }
            : {
                'Node Type': 'Seq Scan',
                'Relation Name': 'orders',
                'Startup Cost': 0,
                'Total Cost': 31889.6,
                'Plan Rows': 1,
              };
          return { rows: [{ 'QUERY PLAN': [{ Plan: plan }] }] as unknown as T[] };
        }
        return { rows: [] as unknown as T[] };
      },
    };

    const prQueries: ExtractedQuery[] = [
      {
        id: 'prisma:abc123',
        file: 'src/orders.repo.ts',
        line: 14,
        sourceKind: 'prisma',
        sql: "SELECT * FROM orders WHERE order_number = 'ORD-999' LIMIT 1",
        rawSnippet: 'prisma.order.findFirst({ where: { orderNumber } })',
        resolvable: true,
      },
      {
        id: 'prisma:dyn999',
        file: 'src/search.ts',
        line: 8,
        sourceKind: 'prisma',
        sql: '',
        rawSnippet: 'prisma.order.findMany({ where: dynamicFilter })',
        resolvable: false,
        unresolvableReason: 'UNRESOLVABLE_DYNAMIC',
      },
    ];

    const report = await diffPrAgainstMain(mockClient, FIXTURE_SHAPE, [], prQueries);

    expect(report.totalQueries).toBe(2);
    expect(report.newSeqScans).toBe(1);
    expect(report.unresolvable).toBe(1);
    expect(report.shouldFailCheck).toBe(true);

    const crit = report.findings.find((f) => f.id === 'prisma:abc123')!;
    expect(crit.status).toBe('NEW_SEQ_SCAN');
    expect(crit.severity).toBe('CRITICAL');
    expect(crit.tableStats?.reltuples).toBe(1500000);
    expect(crit.tableStats?.heapMb).toBeGreaterThan(240);
    expect(crit.verifiedFix).not.toBeNull();
    expect(crit.verifiedFix!.candidate.ddl).toContain('CREATE INDEX CONCURRENTLY');
    expect(crit.verifiedFix!.candidate.ddl).toContain('(order_number)');
    expect(crit.verifiedFix!.result.costReductionPct).toBeGreaterThan(99);

    const dyn = report.findings.find((f) => f.id === 'prisma:dyn999')!;
    expect(dyn.status).toBe('UNRESOLVABLE');
    expect(dyn.severity).toBe('INFO');
  });

  it('3. matchPrQueriesToBase uses 4-tier matching (Tier-2 enclosingSymbol, Tier-3 unnamed proximity, non-matching rename)', () => {
    const baseQueries: ExtractedQuery[] = [
      {
        id: 'prisma:base-list',
        file: 'src/orders.repo.ts',
        line: 10,
        sourceKind: 'prisma',
        sql: 'SELECT * FROM orders WHERE org_id = 1000001',
        rawSnippet: 'prisma.order.findMany({ where: { orgId } })',
        resolvable: true,
        enclosingSymbol: 'listOrders',
        primaryTable: 'orders',
        occurrenceIndex: 0,
      },
      {
        id: 'raw:base-unnamed',
        file: 'queries/report.sql',
        line: 5,
        sourceKind: 'raw_sql',
        sql: 'SELECT id FROM orders WHERE org_id = 1000001',
        rawSnippet: 'SELECT id FROM orders WHERE org_id = 1000001',
        resolvable: true,
        enclosingSymbol: null,
        primaryTable: 'orders',
        occurrenceIndex: 0,
      },
    ];

    const prQueries: ExtractedQuery[] = [
      {
        // Same enclosingSymbol 'listOrders', modified WHERE -> Tier 2 match
        id: 'prisma:pr-list-modified',
        file: 'src/orders.repo.ts',
        line: 11,
        sourceKind: 'prisma',
        sql: "SELECT * FROM orders WHERE order_number = 'ORD-1'",
        rawSnippet: 'prisma.order.findMany({ where: { orderNumber } })',
        resolvable: true,
        enclosingSymbol: 'listOrders',
        primaryTable: 'orders',
        occurrenceIndex: 0,
      },
      {
        // Renamed function -> must NOT match base listOrders (Tier 4 unmatched)
        id: 'prisma:pr-renamed',
        file: 'src/orders.repo.ts',
        line: 25,
        sourceKind: 'prisma',
        sql: "SELECT * FROM orders WHERE order_number = 'ORD-2'",
        rawSnippet: 'prisma.order.findFirst({ where: { orderNumber } })',
        resolvable: true,
        enclosingSymbol: 'findOrderByNumber',
        primaryTable: 'orders',
        occurrenceIndex: 0,
      },
      {
        // Unnamed raw SQL in same file, same table, within 25 lines -> Tier 3 match
        id: 'raw:pr-unnamed-modified',
        file: 'queries/report.sql',
        line: 12,
        sourceKind: 'raw_sql',
        sql: "SELECT id FROM orders WHERE order_number = 'ORD-3'",
        rawSnippet: "SELECT id FROM orders WHERE order_number = 'ORD-3'",
        resolvable: true,
        enclosingSymbol: null,
        primaryTable: 'orders',
        occurrenceIndex: 0,
      },
    ];

    const matched = matchPrQueriesToBase(baseQueries, prQueries);
    expect(matched.get('prisma:pr-list-modified')?.id).toBe('prisma:base-list');
    expect(matched.has('prisma:pr-renamed')).toBe(false);
    expect(matched.get('raw:pr-unnamed-modified')?.id).toBe('raw:base-unnamed');
  });

  it('4. diffPrAgainstMain replays PR migrations between Phase 1 (base) and Phase 3 (PR) and isolates per-query EXPLAIN errors', async () => {
    let migrationApplied = false;

    const mockClient: PgQueryClient = {
      async query<T = Record<string, unknown>>(text: string): Promise<{ rows: T[] }> {
        if (text.startsWith('CREATE INDEX')) {
          migrationApplied = true;
          return { rows: [] as unknown as T[] };
        }
        if (text.includes('pg_catalog.pg_index')) {
          if (!migrationApplied) {
            return { rows: [] as unknown as T[] };
          }
          return {
            rows: [
              {
                schemaname: 'public',
                tablename: 'orders',
                indexname: 'idx_orders_order_number',
                indisunique: false,
                indisprimary: false,
                indexdef: 'CREATE INDEX idx_orders_order_number ON public.orders USING btree (order_number)',
              },
            ] as unknown as T[],
          };
        }
        if (text.startsWith('EXPLAIN')) {
          if (text.includes('nonexistent_col')) {
            throw new Error('column "nonexistent_col" does not exist');
          }
          const plan = migrationApplied
            ? {
                'Node Type': 'Index Scan',
                'Index Name': 'idx_orders_order_number',
                'Startup Cost': 0.43,
                'Total Cost': 4.1,
                'Plan Rows': 1,
              }
            : {
                'Node Type': 'Seq Scan',
                'Relation Name': 'orders',
                'Startup Cost': 0,
                'Total Cost': 31889.6,
                'Plan Rows': 1,
              };
          return { rows: [{ 'QUERY PLAN': [{ Plan: plan }] }] as unknown as T[] };
        }
        return { rows: [] as unknown as T[] };
      },
    };

    const baseQueries: ExtractedQuery[] = [
      {
        id: 'prisma:q1',
        file: 'src/orders.repo.ts',
        line: 10,
        sourceKind: 'prisma',
        sql: "SELECT * FROM orders WHERE order_number = 'ORD-1' LIMIT 1",
        rawSnippet: 'prisma.order.findFirst({ where: { orderNumber } })',
        resolvable: true,
        enclosingSymbol: 'getOrder',
        primaryTable: 'orders',
        occurrenceIndex: 0,
      },
    ];

    const prQueries: ExtractedQuery[] = [
      ...baseQueries,
      {
        id: 'raw:bad-sql',
        file: 'src/orders.repo.ts',
        line: 40,
        sourceKind: 'raw_sql',
        sql: 'SELECT nonexistent_col FROM orders',
        rawSnippet: 'SELECT nonexistent_col FROM orders',
        resolvable: true,
        enclosingSymbol: 'brokenQuery',
        primaryTable: 'orders',
        occurrenceIndex: 0,
      },
    ];

    const report = await diffPrAgainstMain(mockClient, FIXTURE_SHAPE, baseQueries, prQueries, {
      migrationFiles: [
        {
          path: 'prisma/migrations/20261210_fix/migration.sql',
          sql: 'CREATE INDEX CONCURRENTLY idx_orders_order_number ON public.orders (order_number);',
        },
      ],
    });

    expect(report.shouldFailCheck).toBe(false);
    expect(report.newSeqScans).toBe(0);
    expect(report.regressions).toBe(0);
    expect(report.unresolvable).toBe(1);
    expect(report.migrations?.addedIndexes).toHaveLength(1);
    expect(report.migrations?.addedIndexes[0].indexName).toBe('idx_orders_order_number');
    expect(report.migrations?.addedIndexes[0].estimatedPages).toBeGreaterThan(100);

    const improved = report.findings.find((f) => f.id === 'prisma:q1')!;
    expect(improved.status).toBe('IMPROVED');
    expect(improved.basePlan?.primaryScanClass).toBe('SEQ_SCAN');
    expect(improved.prPlan?.primaryScanClass).toBe('INDEX_SCAN');

    const failedExplain = report.findings.find((f) => f.id === 'raw:bad-sql')!;
    expect(failedExplain.status).toBe('UNRESOLVABLE');
    expect(failedExplain.unresolvableReason).toContain('EXPLAIN_ERROR');
  });
});
