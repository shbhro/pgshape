import { describe, expect, it } from 'vitest';
import { formatPrCommentMarkdown } from '../src/reporter';
import { handleMcpRequest } from '../src/mcp';
import type { PrDiffReport } from '../src/diff';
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
      ],
    },
  ],
};

describe('Week-2 Module 4: PR Comment Reporter (reporter.ts)', () => {
  it('1. formats sticky PR comment with physical facts and HypoPG-verified DDL (zero fake dollar estimates)', () => {
    const report: PrDiffReport = {
      generatedAt: '2026-12-10T10:00:00Z',
      totalQueries: 1,
      regressions: 0,
      newSeqScans: 1,
      hotTenantFlips: 0,
      unresolvable: 0,
      shouldFailCheck: true,
      findings: [
        {
          id: 'prisma:abc123',
          file: 'src/orders.repo.ts',
          line: 14,
          sourceKind: 'prisma',
          sql: "SELECT * FROM orders WHERE order_number = 'ORD-999' LIMIT 1",
          status: 'NEW_SEQ_SCAN',
          severity: 'CRITICAL',
          confidence: 'HIGH',
          confidenceReasons: [],
          basePlan: null,
          prPlan: {
            primaryScanClass: 'SEQ_SCAN',
            scanClasses: ['SEQ_SCAN'],
            primaryJoinClass: null,
            totalCost: 31889.6,
            startupCost: 0,
            planRows: 1,
            nodeTypes: ['Seq Scan'],
            rawPlan: [],
          },
          costMultiplier: null,
          tableStats: {
            table: 'public.orders',
            reltuples: 1500000,
            relpages: 31889,
            heapMb: 249.13,
          },
          hotTenantFlip: false,
          pass2ScanClass: null,
          verifiedFix: {
            candidate: {
              schema: 'public',
              table: 'orders',
              columns: ['order_number'],
              ddl: 'CREATE INDEX CONCURRENTLY idx_pgshape_orders_order_number ON public.orders (order_number)',
              hypopgDdl: 'CREATE INDEX ON public.orders (order_number)',
              rationale: 'Single-column equality filter on orders.order_number',
            },
            result: {
              candidateDdl: 'CREATE INDEX ON public.orders (order_number)',
              before: {
                primaryScanClass: 'SEQ_SCAN',
                scanClasses: ['SEQ_SCAN'],
                primaryJoinClass: null,
                totalCost: 31889.6,
                startupCost: 0,
                planRows: 1,
                nodeTypes: ['Seq Scan'],
                rawPlan: [],
              },
              after: {
                primaryScanClass: 'INDEX_SCAN',
                scanClasses: ['INDEX_SCAN'],
                primaryJoinClass: null,
                totalCost: 2.27,
                startupCost: 0.43,
                planRows: 1,
                nodeTypes: ['Index Scan'],
                rawPlan: [],
              },
              indexUsed: true,
              costReductionPct: 99.9928,
              hypopgIndexName: '<18001>btree_orders_order_number',
              hypopgSizeBytes: 58785792,
            },
          },
        },
      ],
    };

    const md = formatPrCommentMarkdown(report);
    expect(md).toContain('<!-- pgshape-pr-comment -->');
    expect(md).toContain('src/orders.repo.ts:14');
    expect(md).toContain('1,500,000');
    expect(md).toContain('249.13 MB');
    expect(md).toContain('CREATE INDEX CONCURRENTLY idx_pgshape_orders_order_number');
    expect(md).toContain('99.99%');
    expect(md).toContain('56.06 MB');
    // Zero fake AWS dollar estimates
    expect(md).not.toMatch(/\$[\d,]+/);
    expect(md).not.toMatch(/\/mo\b/i);
  });

  it('1b. renders PR Migrations Replayed summary and Improved Plans section when migrations resolve a Seq Scan', () => {
    const report: PrDiffReport = {
      generatedAt: '2026-12-10T10:00:00Z',
      totalQueries: 1,
      regressions: 0,
      newSeqScans: 0,
      hotTenantFlips: 0,
      unresolvable: 0,
      shouldFailCheck: false,
      migrations: {
        replayedFiles: ['prisma/migrations/20261210_fix/migration.sql'],
        addedIndexes: [
          {
            schema: 'public',
            table: 'orders',
            indexName: 'idx_orders_order_number',
            estimatedPages: 6511,
            indexDef: 'CREATE INDEX idx_orders_order_number ON public.orders USING btree (order_number)',
          },
        ],
        droppedIndexes: [],
        impactedTables: ['orders'],
        warnings: [],
      },
      findings: [
        {
          id: 'prisma:abc123',
          file: 'src/orders.repo.ts',
          line: 14,
          sourceKind: 'prisma',
          sql: "SELECT * FROM orders WHERE order_number = 'ORD-999' LIMIT 1",
          status: 'IMPROVED',
          severity: 'OK',
          confidence: 'HIGH',
          confidenceReasons: [],
          basePlan: {
            primaryScanClass: 'SEQ_SCAN',
            scanClasses: ['SEQ_SCAN'],
            primaryJoinClass: null,
            totalCost: 31889.6,
            startupCost: 0,
            planRows: 1,
            nodeTypes: ['Seq Scan'],
            rawPlan: [],
          },
          prPlan: {
            primaryScanClass: 'INDEX_SCAN',
            scanClasses: ['INDEX_SCAN'],
            primaryJoinClass: null,
            totalCost: 2.27,
            startupCost: 0.43,
            planRows: 1,
            nodeTypes: ['Index Scan'],
            rawPlan: [],
          },
          costMultiplier: 0.00007,
          tableStats: {
            table: 'public.orders',
            reltuples: 1500000,
            relpages: 31889,
            heapMb: 249.13,
          },
          hotTenantFlip: false,
          pass2ScanClass: null,
          verifiedFix: null,
        },
      ],
    };

    const md = formatPrCommentMarkdown(report);
    expect(md).toContain('PR Migrations Replayed');
    expect(md).toContain('+1 index(es)');
    expect(md).toContain('prisma/migrations/20261210_fix/migration.sql');
    expect(md).toContain('Improved Plans');
    expect(md).toContain('SEQ_SCAN');
    expect(md).toContain('INDEX_SCAN');
  });
});

describe('Week-2 Module 4: Local MCP Server (mcp.ts)', () => {
  const makeMockClient = (): PgQueryClient => {
    let hypoActive = false;
    return {
      async query<T = Record<string, unknown>>(text: string): Promise<{ rows: T[] }> {
        if (text.includes('hypopg_create_index')) {
          hypoActive = true;
          return {
            rows: [{ indexrelid: 19001, indexname: '<19001>btree_orders_order_number' }] as unknown as T[],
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
                'Index Name': '<19001>btree_orders_order_number',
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
  };

  it('2. handles initialize, tools/list, explain_query, suggest_verified_index, and unknown methods cleanly', async () => {
    const client = makeMockClient();

    const initRes = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'initialize' },
      { client, shape: FIXTURE_SHAPE }
    );
    expect(initRes?.error).toBeUndefined();
    expect((initRes?.result as { serverInfo: { name: string } }).serverInfo.name).toBe('pgshape');

    const listRes = await handleMcpRequest(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { client, shape: FIXTURE_SHAPE }
    );
    const tools = (listRes?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual(['explain_query', 'suggest_verified_index']);

    const expRes = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'explain_query',
          arguments: { sql: "SELECT id FROM orders WHERE order_number = 'ORD-999'" },
        },
      },
      { client, shape: FIXTURE_SHAPE }
    );
    const expText = (expRes?.result as { content: Array<{ text: string }> }).content[0].text;
    const expJson = JSON.parse(expText);
    expect(expJson.pass1.primaryScanClass).toBe('SEQ_SCAN');
    expect(expJson.pass1.totalCost).toBe(31889.6);

    const fixRes = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'suggest_verified_index',
          arguments: { sql: "SELECT id FROM orders WHERE order_number = 'ORD-999'" },
        },
      },
      { client, shape: FIXTURE_SHAPE }
    );
    const fixText = (fixRes?.result as { content: Array<{ text: string }> }).content[0].text;
    const fixJson = JSON.parse(fixText);
    expect(fixJson.verified).toBe(true);
    expect(fixJson.ddl).toContain('CREATE INDEX CONCURRENTLY');
    expect(fixJson.costReductionPct).toBeGreaterThan(99);

    const unknownRes = await handleMcpRequest(
      { jsonrpc: '2.0', id: 5, method: 'unknown/method' },
      { client, shape: FIXTURE_SHAPE }
    );
    expect(unknownRes?.error?.code).toBe(-32601);
  });
});
