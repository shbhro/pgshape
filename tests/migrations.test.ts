import { describe, expect, it } from 'vitest';
import {
  isMigrationFile,
  replayPrMigrationsOnShadow,
  resolveDroppedIndexTables,
  sanitizeMigrationSqlForShadow,
} from '../src/migrations';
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

const BASE_SHAPE: PgShapeV1 = {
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
      relkind: 'r',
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
    {
      schemaname: 'public',
      relname: 'events_part',
      relkind: 'p',
      relpages: 0,
      reltuples: 0,
      relallvisible: 0,
      rls_enabled: false,
      rls_blocked_stats: false,
      extended_stats_present: [],
      indexes: [],
      attributes: [],
    },
  ],
};

describe('Week-4 Task 4: PR Migration Sanitizer & Post-DDL Stat Re-hydrator', () => {
  it('1. isMigrationFile matches Prisma/Drizzle/Supabase/generic migrations and rejects down/seed/query files', () => {
    expect(isMigrationFile('prisma/migrations/20261210_add_idx/migration.sql')).toBe(true);
    expect(isMigrationFile('apps/web/prisma/migrations/001_init/migration.sql')).toBe(true);
    expect(isMigrationFile('drizzle/0004_orders_idx.sql')).toBe(true);
    expect(isMigrationFile('supabase/migrations/20261210120000_idx.sql')).toBe(true);
    expect(isMigrationFile('db/migrations/002_add_index.sql')).toBe(true);

    expect(isMigrationFile('db/migrations/002_add_index.down.sql')).toBe(false);
    expect(isMigrationFile('prisma/migrations/001/down.sql')).toBe(false);
    expect(isMigrationFile('bench/seed.sql')).toBe(false);
    expect(isMigrationFile('queries/report.sql')).toBe(false);
    expect(isMigrationFile('custom_sql/005_idx.sql', 'custom_sql')).toBe(true);
  });

  it('2. sanitizeMigrationSqlForShadow strips CONCURRENTLY, extracts dropped indexes, and skips DML/tx/ANALYZE', () => {
    const raw = `
      BEGIN;
      SET lock_timeout = '5s';
      CREATE INDEX CONCURRENTLY idx_orders_order_number ON public.orders (order_number);
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "idx_u_orders" ON public.orders (order_number);
      DROP INDEX CONCURRENTLY IF EXISTS public.idx_orders_org_created, "idx_legacy" CASCADE;
      UPDATE orders SET status = 'delivered' WHERE id = 1;
      INSERT INTO orders (id) VALUES (999);
      ANALYZE orders;
      DO $$ BEGIN RAISE NOTICE 'hello; world'; END $$;
      COMMIT;
    `;

    const res = sanitizeMigrationSqlForShadow(raw);
    expect(res.ddlStatements).toHaveLength(3);
    expect(res.ddlStatements[0]).toBe(
      'CREATE INDEX idx_orders_order_number ON public.orders (order_number)'
    );
    expect(res.ddlStatements[1]).toBe(
      'CREATE UNIQUE INDEX IF NOT EXISTS "idx_u_orders" ON public.orders (order_number)'
    );
    expect(res.ddlStatements[2]).toBe(
      'DROP INDEX IF EXISTS public.idx_orders_org_created, "idx_legacy" CASCADE'
    );
    expect(res.droppedIndexNames).toEqual(['idx_orders_org_created', 'idx_legacy']);
    expect(res.skippedStatements.length).toBeGreaterThanOrEqual(6);

    const droppedTables = resolveDroppedIndexTables(res.droppedIndexNames, BASE_SHAPE);
    expect(droppedTables).toEqual(['orders']);
  });

  it('3. replayPrMigrationsOnShadow re-hydrates parent heap + estimates new index pages + updates prShape + skips relkind=p', async () => {
    const executed: Array<{ text: string; values?: unknown[] }> = [];
    let afterDdl = false;

    const mockClient: PgQueryClient = {
      async query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }> {
        executed.push({ text: text.trim(), values });

        if (text.startsWith('CREATE INDEX')) {
          afterDdl = true;
          return { rows: [] as unknown as T[] };
        }
        if (text.startsWith('DROP INDEX')) {
          afterDdl = true;
          return { rows: [] as unknown as T[] };
        }
        if (text.includes('pg_catalog.pg_index')) {
          if (!afterDdl) {
            return {
              rows: [
                {
                  schemaname: 'public',
                  tablename: 'orders',
                  indexname: 'idx_orders_org_created',
                  indisunique: false,
                  indisprimary: false,
                  indexdef:
                    'CREATE INDEX idx_orders_org_created ON public.orders USING btree (org_id, created_at DESC)',
                },
              ] as unknown as T[],
            };
          }
          return {
            rows: [
              {
                schemaname: 'public',
                tablename: 'orders',
                indexname: 'idx_orders_order_number',
                indisunique: false,
                indisprimary: false,
                indexdef:
                  'CREATE INDEX idx_orders_order_number ON public.orders USING btree (order_number)',
              },
            ] as unknown as T[],
          };
        }
        return { rows: [] as unknown as T[] };
      },
    };

    const result = await replayPrMigrationsOnShadow(
      mockClient,
      [
        {
          path: 'prisma/migrations/20261210_swap_idx/migration.sql',
          sql: `
            CREATE INDEX CONCURRENTLY idx_orders_order_number ON public.orders (order_number);
            DROP INDEX CONCURRENTLY IF EXISTS idx_orders_org_created;
          `,
        },
      ],
      BASE_SHAPE
    );

    expect(result.summary.replayedFiles).toEqual([
      'prisma/migrations/20261210_swap_idx/migration.sql',
    ]);
    expect(result.summary.addedIndexes).toHaveLength(1);
    expect(result.summary.addedIndexes[0].indexName).toBe('idx_orders_order_number');
    expect(result.summary.addedIndexes[0].estimatedPages).toBeGreaterThan(1000);
    expect(result.summary.droppedIndexes).toEqual([
      { schema: 'public', table: 'orders', indexName: 'idx_orders_org_created' },
    ]);
    expect(result.summary.impactedTables).toEqual(['orders']);

    // Verify search_path reset ran after DDL
    expect(executed.some((q) => q.text.includes('SET search_path TO public'))).toBe(true);

    // Verify heap stats for orders were re-restored AFTER CREATE INDEX, and relkind='p' was skipped
    const restoreCalls = executed.filter((q) => q.text.includes('pg_restore_relation_stats'));
    expect(restoreCalls.some((c) => c.values?.[1] === 'orders' && c.values?.[3] === 1500000)).toBe(true);
    expect(
      restoreCalls.some((c) => c.values?.[1] === 'idx_orders_order_number' && Number(c.values?.[2]) > 1000)
    ).toBe(true);
    expect(restoreCalls.some((c) => c.values?.[1] === 'events_part')).toBe(false);

    // Verify prShape updated cleanly (does not mutate BASE_SHAPE)
    const prOrders = result.prShape.relations.find((r) => r.relname === 'orders')!;
    expect(prOrders.indexes.map((i) => i.indexname)).toEqual(['idx_orders_order_number']);
    expect(BASE_SHAPE.relations[0].indexes.map((i) => i.indexname)).toEqual(['idx_orders_org_created']);
  });
});
