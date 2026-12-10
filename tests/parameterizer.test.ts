import { describe, expect, it } from 'vitest';
import {
  computeConfidence,
  parameterizeQuery,
} from '../src/parameterizer';
import {
  explainDualPass,
  extractPlanSummary,
  verifyHypoPgFix,
} from '../src/explainer';
import { PLANNER_GUC_KEYS, type PgShapeV1, type PlannerGucs } from '../src/schema';
import type { PgQueryClient } from '../src/collector';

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

function makeFixtureShape(): PgShapeV1 {
  return {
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
        relpages: 50000,
        reltuples: 2000000,
        relallvisible: 48000,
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
            most_common_vals: ['1000001', '1000002'],
            most_common_freqs: [0.35, 0.05],
            histogram_bounds: ['2000001', '2000002', '2000003'],
            correlation: 0.4,
            mcv_token_map_hint: {
              hot_top1: '1000001',
              cold_synthetic: '9000001',
              top1_freq: 0.35,
            },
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
            mcv_token_map_hint: {
              hot_top1: 'delivered',
              cold_synthetic: null,
              top1_freq: 0.95,
            },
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
            histogram_bounds: ['200001', '200002', '200003'],
            correlation: 0.05,
            mcv_token_map_hint: {
              hot_top1: null,
              cold_synthetic: '900001',
              top1_freq: 0,
            },
          },
          {
            attname: 'metadata',
            data_type: 'jsonb',
            udt_name: 'jsonb',
            typtype: 'b',
            atttypmod: -1,
            scrub_tier: 'tier3_dropped',
            null_frac: 0,
            avg_width: 120,
            n_distinct: -0.9,
            most_common_vals: null,
            most_common_freqs: null,
            histogram_bounds: null,
            correlation: null,
            mcv_token_map_hint: { hot_top1: null, cold_synthetic: null, top1_freq: 0 },
          },
        ],
      },
      {
        schemaname: 'public',
        relname: 'users',
        relpages: 15000,
        reltuples: 500000,
        relallvisible: 14000,
        rls_enabled: false,
        rls_blocked_stats: false,
        extended_stats_present: ['users_org_role_stats'],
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
            correlation: 0.3,
            mcv_token_map_hint: {
              hot_top1: '1000001',
              cold_synthetic: '9000001',
              top1_freq: 0.35,
            },
          },
          {
            attname: 'role',
            data_type: 'user_role',
            udt_name: 'user_role',
            typtype: 'e',
            atttypmod: -1,
            scrub_tier: 'tier1_exact',
            null_frac: 0,
            avg_width: 4,
            n_distinct: 4,
            most_common_vals: ['member', 'admin'],
            most_common_freqs: [0.85, 0.1],
            histogram_bounds: null,
            correlation: 0.1,
            mcv_token_map_hint: { hot_top1: 'member', cold_synthetic: null, top1_freq: 0.85 },
          },
          {
            attname: 'external_id',
            data_type: 'uuid',
            udt_name: 'uuid',
            typtype: 'b',
            atttypmod: -1,
            scrub_tier: 'tier2_synthetic',
            null_frac: 0,
            avg_width: 16,
            n_distinct: -1,
            most_common_vals: ['00000000-0000-0000-0000-000000000001'],
            most_common_freqs: [0.08],
            histogram_bounds: [
              '10000000-0000-0000-0000-000000000001',
              '10000000-0000-0000-0000-000000000002',
            ],
            correlation: 0.01,
            mcv_token_map_hint: {
              hot_top1: '00000000-0000-0000-0000-000000000001',
              cold_synthetic: '20000000-0000-0000-0000-000000000001',
              top1_freq: 0.08,
            },
          },
        ],
      },
      {
        schemaname: 'public',
        relname: 'rls_secrets',
        relpages: 100,
        reltuples: 5000,
        relallvisible: 100,
        rls_enabled: true,
        rls_blocked_stats: true,
        extended_stats_present: [],
        indexes: [],
        attributes: [],
      },
    ],
  };
}

describe('Task 4: 4-Rule AST Parameterizer (parameterizer.ts)', () => {
  const shape = makeFixtureShape();

  it('1. preserves Tier-1 enum literal verbatim while rewriting Tier-2 bigint to $1::bigint + hot MCV Pass 2 binding', () => {
    const sql = "SELECT id, total_cents FROM orders WHERE org_id = 42 AND status = 'pending'";
    const res = parameterizeQuery(sql, shape);

    expect(res.pass1Sql).toContain('org_id = $1::bigint');
    expect(res.pass1Sql).toContain("status = 'pending'");
    expect(res.pass1Sql).not.toContain('42');
    expect(res.bindings).toHaveLength(1);
    expect(res.bindings[0].pgType).toBe('bigint');
    expect(res.pass2Required).toBe(true);
    expect(res.pass2ParamTypes).toEqual(['bigint']);
    expect(res.pass2Bindings).toEqual(['1000001']);
  });

  it('2. NEVER rewrites LIMIT, OFFSET, or ORDER BY ordinal constants', () => {
    const sql =
      "SELECT id, created_at FROM orders WHERE org_id = 42 AND status = 'pending' ORDER BY 1 DESC LIMIT 25 OFFSET 100";
    const res = parameterizeQuery(sql, shape);

    expect(res.pass1Sql).toContain('org_id = $1::bigint');
    expect(res.pass1Sql).toContain('ORDER BY 1 DESC');
    expect(res.pass1Sql).toContain('LIMIT 25');
    expect(res.pass1Sql).toContain('OFFSET 100');
    expect(res.bindings).toHaveLength(1);
  });

  it('3. rewrites UUID literal on Tier-2 column to $1::uuid with synthetic UUID Pass 2 binding', () => {
    const sql =
      "SELECT id, email FROM users WHERE external_id = '550e8400-e29b-41d4-a716-446655440000'::uuid";
    const res = parameterizeQuery(sql, shape);

    expect(res.pass1Sql).toContain('external_id = $1::uuid');
    expect(res.pass1Sql).not.toContain('550e8400');
    expect(res.pass2Required).toBe(true);
    expect(res.pass2ParamTypes).toEqual(['uuid']);
    expect(res.pass2Bindings).toEqual(['00000000-0000-0000-0000-000000000001']);
  });

  it('4. computes HIGH, MEDIUM, and LOW confidence badges accurately', () => {
    // HIGH: clean equality on non-RLS, non-extended-stats table
    const high = computeConfidence(
      "SELECT id FROM orders WHERE org_id = 42 AND status = 'pending'",
      ['orders'],
      shape
    );
    expect(high.badge).toBe('HIGH');

    // MEDIUM: extended_stats_present covers >= 2 predicate columns
    const medExt = computeConfidence(
      "SELECT id FROM users WHERE org_id = 42 AND role = 'admin'",
      ['users'],
      shape
    );
    expect(medExt.badge).toBe('MEDIUM');
    expect(medExt.reasons.some((r) => r.toLowerCase().includes('extended'))).toBe(true);

    // MEDIUM: range predicate on Tier-2 synthetic column
    const medRange = computeConfidence(
      'SELECT id FROM orders WHERE total_cents > 50000',
      ['orders'],
      shape
    );
    expect(medRange.badge).toBe('MEDIUM');
    expect(medRange.reasons.some((r) => r.toLowerCase().includes('range'))).toBe(true);

    // LOW: RLS blocks pg_stats
    const lowRls = computeConfidence(
      'SELECT id FROM rls_secrets WHERE org_id = 1',
      ['rls_secrets'],
      shape
    );
    expect(lowRls.badge).toBe('LOW');
    expect(lowRls.reasons.some((r) => r.toLowerCase().includes('rls'))).toBe(true);

    // LOW: jsonb @> predicate
    const lowJsonb = computeConfidence(
      `SELECT id FROM orders WHERE metadata @> '{"vip": true}'::jsonb`,
      ['orders'],
      shape
    );
    expect(lowJsonb.badge).toBe('LOW');
    expect(lowJsonb.reasons.some((r) => r.toLowerCase().includes('jsonb'))).toBe(true);
  });
});

describe('Task 4: Dual-Pass Explainer & HypoPG Verifier (explainer.ts)', () => {
  const shape = makeFixtureShape();

  it('5. extractPlanSummary maps Seq Scan, Index Scan, Bitmap Heap Scan, Index Only Scan, joins, and total cost', () => {
    const seqSummary = extractPlanSummary([
      {
        Plan: {
          'Node Type': 'Seq Scan',
          'Relation Name': 'orders',
          'Startup Cost': 0,
          'Total Cost': 85432.5,
          'Plan Rows': 2000000,
        },
      },
    ]);
    expect(seqSummary.primaryScanClass).toBe('SEQ_SCAN');
    expect(seqSummary.primaryJoinClass).toBeNull();
    expect(seqSummary.totalCost).toBe(85432.5);

    const bitmapJoinSummary = extractPlanSummary([
      {
        Plan: {
          'Node Type': 'Hash Join',
          'Startup Cost': 12.5,
          'Total Cost': 1420.75,
          'Plan Rows': 500,
          Plans: [
            {
              'Node Type': 'Bitmap Heap Scan',
              'Relation Name': 'orders',
              'Startup Cost': 25.0,
              'Total Cost': 1300.0,
              'Plan Rows': 500,
              Plans: [
                {
                  'Node Type': 'Bitmap Index Scan',
                  'Index Name': 'idx_orders_org_created',
                  'Startup Cost': 0,
                  'Total Cost': 20.0,
                  'Plan Rows': 500,
                },
              ],
            },
            {
              'Node Type': 'Hash',
              'Startup Cost': 10.0,
              'Total Cost': 10.0,
              'Plan Rows': 500,
              Plans: [
                {
                  'Node Type': 'Seq Scan',
                  'Relation Name': 'organizations',
                  'Startup Cost': 0,
                  'Total Cost': 10.0,
                  'Plan Rows': 500,
                },
              ],
            },
          ],
        },
      },
    ]);
    expect(bitmapJoinSummary.primaryScanClass).toBe('INDEX_SCAN');
    expect(bitmapJoinSummary.primaryJoinClass).toBe('HASH_JOIN');
    expect(bitmapJoinSummary.totalCost).toBe(1420.75);

    const indexOnlySummary = extractPlanSummary([
      {
        Plan: {
          'Node Type': 'Index Only Scan',
          'Index Name': 'idx_orders_org_status_covering',
          'Startup Cost': 0.43,
          'Total Cost': 42.1,
          'Plan Rows': 100,
        },
      },
    ]);
    expect(indexOnlySummary.primaryScanClass).toBe('INDEX_ONLY_SCAN');
  });

  it('6. explainDualPass applies all 12 SET LOCAL GUCs inside BEGIN..ROLLBACK and degrades Pass 2 cleanly via SAVEPOINT', async () => {
    const executedSql: string[] = [];

    const mockClient: PgQueryClient = {
      async query<T = Record<string, unknown>>(text: string): Promise<{ rows: T[] }> {
        executedSql.push(text.trim());

        if (text.startsWith('EXPLAIN (GENERIC_PLAN, FORMAT JSON)')) {
          return {
            rows: [
              {
                'QUERY PLAN': [
                  {
                    Plan: {
                      'Node Type': 'Index Scan',
                      'Relation Name': 'orders',
                      'Startup Cost': 0.43,
                      'Total Cost': 125.0,
                      'Plan Rows': 4000,
                    },
                  },
                ],
              },
            ] as unknown as T[],
          };
        }

        if (text.startsWith('EXPLAIN (FORMAT JSON) EXECUTE pgshape_p2')) {
          throw new Error('simulated domain constraint violation in Pass 2');
        }

        return { rows: [] as unknown as T[] };
      },
    };

    const result = await explainDualPass(
      mockClient,
      "SELECT id FROM orders WHERE org_id = 42 AND status = 'pending'",
      shape
    );

    expect(executedSql[0]).toBe('BEGIN');
    expect(executedSql[executedSql.length - 1]).toBe('ROLLBACK');

    for (const guc of PLANNER_GUC_KEYS) {
      expect(executedSql.some((s) => s.startsWith(`SET LOCAL ${guc} = `))).toBe(true);
    }

    expect(executedSql.some((s) => s.startsWith('EXPLAIN (GENERIC_PLAN, FORMAT JSON)'))).toBe(true);
    expect(executedSql.some((s) => s === 'SAVEPOINT pgshape_pass2')).toBe(true);
    expect(executedSql.some((s) => s === 'ROLLBACK TO SAVEPOINT pgshape_pass2')).toBe(true);

    expect(result.pass1.primaryScanClass).toBe('INDEX_SCAN');
    expect(result.pass2).toBeNull();
    expect(result.pass2Error).toContain('simulated domain constraint violation');
    expect(result.effective).toEqual(result.pass1);
    expect(result.hotTenantFlip).toBe(false);
  });

  it('verifyHypoPgFix creates virtual index, compares before/after cost, and always calls hypopg_reset', async () => {
    let hypoActive = false;
    let resetCalled = false;

    const mockClient: PgQueryClient = {
      async query<T = Record<string, unknown>>(text: string): Promise<{ rows: T[] }> {
        if (text.includes('hypopg_create_index')) {
          hypoActive = true;
          return {
            rows: [{ indexrelid: 16501, indexname: '<16501>btree_orders_order_number' }] as unknown as T[],
          };
        }
        if (text.includes('hypopg_relation_size')) {
          return { rows: [{ size_bytes: '44957696' }] as unknown as T[] };
        }
        if (text.includes('hypopg_reset')) {
          hypoActive = false;
          resetCalled = true;
          return { rows: [] as unknown as T[] };
        }
        if (text.startsWith('EXPLAIN')) {
          const plan = hypoActive
            ? {
                'Node Type': 'Index Scan',
                'Index Name': '<16501>btree_orders_order_number',
                'Startup Cost': 0.43,
                'Total Cost': 8.45,
                'Plan Rows': 1,
              }
            : {
                'Node Type': 'Seq Scan',
                'Relation Name': 'orders',
                'Startup Cost': 0,
                'Total Cost': 84500.0,
                'Plan Rows': 1,
              };
          return { rows: [{ 'QUERY PLAN': [{ Plan: plan }] }] as unknown as T[] };
        }
        return { rows: [] as unknown as T[] };
      },
    };

    const fix = await verifyHypoPgFix(
      mockClient,
      "SELECT id FROM orders WHERE order_number = 'ORD-999'",
      'CREATE INDEX ON public.orders (order_number)',
      shape
    );

    expect(resetCalled).toBe(true);
    expect(fix.before.primaryScanClass).toBe('SEQ_SCAN');
    expect(fix.after.primaryScanClass).toBe('INDEX_SCAN');
    expect(fix.indexUsed).toBe(true);
    expect(fix.costReductionPct).toBeGreaterThan(99);
    expect(fix.hypopgSizeBytes).toBe(44957696);
  });
});
