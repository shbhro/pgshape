import { describe, expect, it } from 'vitest';
import {
  findBestVerifiedIndex,
  synthesizeIndexCandidates,
} from '../src/synthesizer';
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
      indexes: [
        {
          indexname: 'idx_orders_org_created',
          relpages: 5000,
          reltuples: 1500000,
          relallvisible: 0,
          indisunique: false,
          indisprimary: false,
          indexdef: 'CREATE INDEX idx_orders_org_created ON public.orders USING btree (org_id, created_at DESC)',
        },
      ],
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
      relname: 'audit_logs',
      relpages: 9800,
      reltuples: 500000,
      relallvisible: 9800,
      rls_enabled: false,
      rls_blocked_stats: false,
      extended_stats_present: [],
      indexes: [],
      attributes: [
        {
          attname: 'actor_id',
          data_type: 'bigint',
          udt_name: 'int8',
          typtype: 'b',
          atttypmod: -1,
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 8,
          n_distinct: 200000,
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: ['2000001', '2000002'],
          correlation: 0.01,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: '9000001', top1_freq: 0 },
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
  ],
};

describe('Week-2 Module 2: Automatic HypoPG Index Candidate Synthesizer', () => {
  it('1. synthesizes 1-col equality index and skips already-indexed columns', () => {
    const cands = synthesizeIndexCandidates(
      "SELECT id FROM orders WHERE order_number = 'ORD-999'",
      FIXTURE_SHAPE
    );
    expect(cands.length).toBeGreaterThanOrEqual(1);
    expect(cands[0].ddl).toContain('CREATE INDEX CONCURRENTLY');
    expect(cands[0].ddl).toContain('ON public.orders (order_number)');
    expect(cands[0].hypopgDdl).toBe('CREATE INDEX ON public.orders (order_number)');
    expect(cands[0].columns).toEqual(['order_number']);
  });

  it('2. synthesizes 2-col Equality -> Sort composite candidate for equality + ORDER BY DESC', () => {
    const cands = synthesizeIndexCandidates(
      'SELECT id, created_at FROM audit_logs WHERE actor_id = 12345 ORDER BY created_at DESC LIMIT 20',
      FIXTURE_SHAPE
    );

    const composite = cands.find(
      (c) => c.columns.length === 2 && c.columns[0] === 'actor_id' && c.columns[1] === 'created_at DESC'
    );
    expect(composite).toBeDefined();
    expect(composite!.ddl).toContain('ON public.audit_logs (actor_id, created_at DESC)');
  });

  it('3. skips suggesting an index that already exists in pgshape.relations[].indexes', () => {
    const cands = synthesizeIndexCandidates(
      'SELECT id FROM orders WHERE org_id = 42 ORDER BY created_at DESC LIMIT 25',
      FIXTURE_SHAPE
    );
    expect(
      cands.some((c) => c.hypopgDdl === 'CREATE INDEX ON public.orders (org_id, created_at DESC)')
    ).toBe(false);
  });

  it('4. findBestVerifiedIndex tests candidates via HypoPG and returns highest cost-drop winner', async () => {
    let activeDdl: string | null = null;

    const mockClient: PgQueryClient = {
      async query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }> {
        if (text.includes('hypopg_create_index')) {
          activeDdl = String(values?.[0] ?? '');
          return {
            rows: [{ indexrelid: 17001, indexname: '<17001>btree_hypo' }] as unknown as T[],
          };
        }
        if (text.includes('hypopg_relation_size')) {
          return { rows: [{ size_bytes: '22000000' }] as unknown as T[] };
        }
        if (text.includes('hypopg_reset')) {
          activeDdl = null;
          return { rows: [] as unknown as T[] };
        }
        if (text.startsWith('EXPLAIN')) {
          if (!activeDdl) {
            return {
              rows: [
                {
                  'QUERY PLAN': [
                    {
                      Plan: {
                        'Node Type': 'Seq Scan',
                        'Relation Name': 'audit_logs',
                        'Startup Cost': 0,
                        'Total Cost': 9837.44,
                        'Plan Rows': 20,
                      },
                    },
                  ],
                },
              ] as unknown as T[],
            };
          }
          const isComposite = activeDdl.includes('actor_id, created_at DESC');
          return {
            rows: [
              {
                'QUERY PLAN': [
                  {
                    Plan: {
                      'Node Type': 'Index Scan',
                      'Index Name': '<17001>btree_hypo',
                      'Startup Cost': 0.42,
                      'Total Cost': isComposite ? 4.5 : 45.0,
                      'Plan Rows': 20,
                    },
                  },
                ],
              },
            ] as unknown as T[],
          };
        }
        return { rows: [] as unknown as T[] };
      },
    };

    const winner = await findBestVerifiedIndex(
      mockClient,
      'SELECT id, created_at FROM audit_logs WHERE actor_id = 12345 ORDER BY created_at DESC LIMIT 20',
      FIXTURE_SHAPE
    );

    expect(winner).not.toBeNull();
    expect(winner!.candidate.columns).toEqual(['actor_id', 'created_at DESC']);
    expect(winner!.result.indexUsed).toBe(true);
    expect(winner!.result.costReductionPct).toBeGreaterThan(99);
    expect(winner!.result.hypopgSizeBytes).toBe(22000000);
  });
});

const QUOTED_SHAPE: PgShapeV1 = {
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
      relpages: 14000,
      reltuples: 800000,
      relallvisible: 14000,
      rls_enabled: false,
      rls_blocked_stats: false,
      extended_stats_present: [],
      indexes: [
        {
          indexname: 'idx_orderitem_org_created',
          relpages: 3000,
          reltuples: 800000,
          relallvisible: 0,
          indisunique: false,
          indisprimary: false,
          indexdef:
            'CREATE INDEX idx_orderitem_org_created ON public."OrderItem" USING btree ("orgId", "createdAt" DESC)',
        },
      ],
      attributes: [
        {
          attname: 'orderNumber',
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
          histogram_bounds: null,
          correlation: 0.01,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: null, top1_freq: 0 },
        },
        {
          attname: 'orgId',
          data_type: 'bigint',
          udt_name: 'int8',
          typtype: 'b',
          atttypmod: -1,
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 8,
          n_distinct: 500,
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: null,
          correlation: 0.4,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: null, top1_freq: 0 },
        },
        {
          attname: 'createdAt',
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
          histogram_bounds: null,
          correlation: 0.01,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: null, top1_freq: 0 },
        },
      ],
    },
    {
      schemaname: 'public',
      relname: 'User',
      relpages: 5000,
      reltuples: 250000,
      relallvisible: 5000,
      rls_enabled: false,
      rls_blocked_stats: false,
      extended_stats_present: [],
      indexes: [],
      attributes: [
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

describe('Week-4 Task 3: Quoted Identifier Synthesis, Deduplication & UPDATE/DELETE Support', () => {
  it('5. quotes PascalCase/camelCase and reserved identifiers in DDL while keeping idxName lowercase alphanumeric', () => {
    const cands = synthesizeIndexCandidates(
      `SELECT * FROM "OrderItem" WHERE "orderNumber" = 'ORD-1' ORDER BY "createdAt" DESC LIMIT 20`,
      QUOTED_SHAPE
    );

    const composite = cands.find(
      (c) => c.columns.length === 2 && c.columns[0] === 'orderNumber' && c.columns[1] === 'createdAt DESC'
    );
    expect(composite).toBeDefined();
    expect(composite!.ddl).toBe(
      `CREATE INDEX CONCURRENTLY idx_pgshape_orderitem_ordernumber_createdat_desc ON public."OrderItem" ("orderNumber", "createdAt" DESC)`
    );
    expect(composite!.hypopgDdl).toBe(
      `CREATE INDEX ON public."OrderItem" ("orderNumber", "createdAt" DESC)`
    );

    const userCands = synthesizeIndexCandidates(
      `SELECT * FROM "User" WHERE "user" = 'alice'`,
      QUOTED_SHAPE
    );
    expect(userCands).toHaveLength(1);
    expect(userCands[0].ddl).toBe(
      `CREATE INDEX CONCURRENTLY idx_pgshape_user_user ON public."User" ("user")`
    );
  });

  it('6. deduplicates against existing quoted pg_get_indexdef indexes cleanly', () => {
    const cands = synthesizeIndexCandidates(
      `SELECT * FROM "OrderItem" WHERE "orgId" = 42 ORDER BY "createdAt" DESC LIMIT 20`,
      QUOTED_SHAPE
    );

    expect(
      cands.some(
        (c) => c.hypopgDdl === `CREATE INDEX ON public."OrderItem" ("orgId", "createdAt" DESC)`
      )
    ).toBe(false);
    expect(
      cands.some((c) => c.columns.length >= 1 && c.columns[0].toLowerCase() === 'orgid')
    ).toBe(false);
  });

  it('7. synthesizes index candidates for UPDATE and DELETE statements', () => {
    const updCands = synthesizeIndexCandidates(
      `UPDATE "OrderItem" SET "orderNumber" = "orderNumber" WHERE "orderNumber" = 'ORD-1'`,
      QUOTED_SHAPE
    );
    expect(updCands).toHaveLength(1);
    expect(updCands[0].ddl).toBe(
      `CREATE INDEX CONCURRENTLY idx_pgshape_orderitem_ordernumber ON public."OrderItem" ("orderNumber")`
    );
    expect(updCands[0].hypopgDdl).toBe(
      `CREATE INDEX ON public."OrderItem" ("orderNumber")`
    );

    const delCands = synthesizeIndexCandidates(
      `DELETE FROM orders WHERE order_number = 'ORD-1' AND total_cents > 500`,
      QUOTED_SHAPE
    );
    expect(delCands.some((c) => c.hypopgDdl === 'CREATE INDEX ON public.orders (order_number, total_cents)')).toBe(true);
    expect(delCands.some((c) => c.hypopgDdl === 'CREATE INDEX ON public.orders (order_number)')).toBe(true);
  });
});
