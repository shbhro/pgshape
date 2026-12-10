import { describe, expect, it } from 'vitest';
import {
  CATALOG_QUERIES,
  PLANNER_GUC_NAMES,
  collectPgShape,
  parsePgArrayLiteral,
  type PgQueryClient,
} from '../src/collector';
import {
  buildRestoreAttributeStatsSql,
  buildRestoreRelationStatsSql,
  formatPgArrayLiteral,
  hydrateShadow,
  stripUnsupportedExtensions,
  type PgNoticeClient,
} from '../src/hydrator';
import {
  PLANNER_GUC_KEYS,
  validatePgShape,
  type AttributeStats,
  type PgShapeV1,
  type PlannerGucs,
  type RelationStats,
} from '../src/schema';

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

describe('Task 3: Catalog Collector (collector.ts)', () => {
  it('1. CATALOG_QUERIES reads ONLY pg_catalog views and NEVER queries pg_statistic or user tables', () => {
    const allowedCatalogs = new Set([
      'pg_class',
      'pg_index',
      'pg_stats',
      'pg_attribute',
      'pg_type',
      'pg_enum',
      'pg_settings',
      'pg_statistic_ext',
      'pg_namespace',
      'pg_constraint',
    ]);
    const forbiddenTables = [
      'organizations',
      'users',
      'orders',
      'order_items',
      'events',
      'audit_logs',
      'rls_secrets',
    ];

    const allQueries = Object.values(CATALOG_QUERIES);
    expect(allQueries.length).toBeGreaterThanOrEqual(5);

    for (const sql of allQueries) {
      // Must NEVER query raw pg_statistic (requires superuser, breaks on RDS/Supabase)
      expect(sql).not.toMatch(/\bpg_statistic\b(?!_ext)/i);

      // Must NEVER touch any user table
      for (const userTable of forbiddenTables) {
        expect(sql).not.toMatch(new RegExp(`\\b(?:from|join)\\s+(?:public\\.)?${userTable}\\b`, 'i'));
      }

      // Every FROM/JOIN target must be a pg_catalog.* relation in the allowlist
      const matches = [...sql.matchAll(/\b(?:from|join)\s+([a-z0-9_."]+)/gi)];
      for (const m of matches) {
        const target = m[1].replace(/"/g, '').toLowerCase();
        expect(target.startsWith('pg_catalog.')).toBe(true);
        const relName = target.slice('pg_catalog.'.length);
        expect(allowedCatalogs.has(relName)).toBe(true);
      }
    }

    expect(PLANNER_GUC_NAMES).toEqual(PLANNER_GUC_KEYS);
  });

  it('2. collectPgShape emits RLS & extended-stats warnings, captures all 12 GUCs, and scrubs PII', async () => {
    const executedQueries: string[] = [];

    const mockClient: PgQueryClient = {
      async query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }> {
        executedQueries.push(text);

        if (
          text === 'BEGIN TRANSACTION READ ONLY' ||
          text.startsWith('SET LOCAL ') ||
          text === 'ROLLBACK'
        ) {
          return { rows: [] as unknown as T[] };
        }

        if (text.includes('server_version_num')) {
          return {
            rows: [
              {
                server_version: '18.1 (Debian 18.1-1.pgdg120+1)',
                server_version_num: 180001,
              },
            ] as unknown as T[],
          };
        }

        if (text.includes('pg_catalog.pg_settings')) {
          expect(values?.[0]).toEqual([...PLANNER_GUC_KEYS]);
          return {
            rows: PLANNER_GUC_KEYS.map((name) => ({
              name,
              setting: SAMPLE_GUCS[name],
            })) as unknown as T[],
          };
        }

        if (text.includes('row_security_active')) {
          return {
            rows: [
              {
                schemaname: 'public',
                relname: 'users',
                relpages: 15000,
                reltuples: 500000,
                relallvisible: 14500,
                rls_enabled: false,
                rls_active: false,
              },
              {
                schemaname: 'public',
                relname: 'rls_secrets',
                relpages: 500,
                reltuples: 10000,
                relallvisible: 500,
                rls_enabled: true,
                rls_active: true,
              },
            ] as unknown as T[],
          };
        }

        if (text.includes('pg_catalog.pg_index')) {
          return {
            rows: [
              {
                schemaname: 'public',
                tablename: 'users',
                indexname: 'idx_users_org_id',
                relpages: 1370,
                reltuples: 500000,
                relallvisible: 0,
                indisunique: false,
                indisprimary: false,
                indexdef: 'CREATE INDEX idx_users_org_id ON public.users USING btree (org_id)',
              },
            ] as unknown as T[],
          };
        }

        if (text.includes('pg_catalog.pg_statistic_ext')) {
          return {
            rows: [
              {
                schemaname: 'public',
                tablename: 'users',
                stxname: 'users_org_role_ndistinct',
              },
            ] as unknown as T[],
          };
        }

        if (text.includes('pg_catalog.pg_stats')) {
          // Notice: rls_secrets returns 0 rows from pg_stats because rls_active = true for NOBYPASSRLS role
          return {
            rows: [
              {
                schemaname: 'public',
                tablename: 'users',
                attname: 'email',
                data_type: 'text',
                udt_name: 'text',
                typtype: 'b',
                atttypmod: -1,
                enum_labels: null,
                null_frac: 0,
                avg_width: 28,
                n_distinct: -1,
                most_common_vals: '{"alice@secret.com","bob@secret.com"}',
                most_common_freqs: [0.02, 0.01],
                histogram_bounds: '{"a@secret.com","m@secret.com","z@secret.com"}',
                correlation: 0.12,
              },
            ] as unknown as T[],
          };
        }

        throw new Error(`Unexpected query: ${text}`);
      },
    };

    const shape = await collectPgShape(mockClient, ['public']);

    expect(shape.version).toBe('1.0');
    expect(shape.pg_major_version).toBe(18);
    expect(shape.planner_gucs).toEqual(SAMPLE_GUCS);
    expect(validatePgShape(shape)).toEqual([]);

    const usersRel = shape.relations.find((r) => r.relname === 'users')!;
    const rlsRel = shape.relations.find((r) => r.relname === 'rls_secrets')!;

    expect(usersRel.extended_stats_present).toEqual(['users_org_role_ndistinct']);
    expect(usersRel.indexes).toHaveLength(1);
    expect(usersRel.attributes).toHaveLength(1);
    expect(usersRel.attributes[0].scrub_tier).toBe('tier2_synthetic');
    expect(JSON.stringify(shape)).not.toContain('secret.com');

    expect(rlsRel.rls_enabled).toBe(true);
    expect(rlsRel.rls_blocked_stats).toBe(true);
    expect(rlsRel.attributes).toHaveLength(0);

    expect(shape.warnings.some((w) => w.code === 'MISSING_STATS_DUE_TO_RLS' && w.table === 'rls_secrets')).toBe(true);
    expect(
      shape.warnings.some((w) => w.code === 'EXTENDED_STATS_UNSUPPORTED_IN_PG18' && w.table === 'users')
    ).toBe(true);
    expect(executedQueries[0]).toBe('BEGIN TRANSACTION READ ONLY');
    expect(executedQueries.some((q) => q.includes("SET LOCAL statement_timeout = '30s'"))).toBe(true);
    expect(executedQueries.some((q) => q.includes("SET LOCAL lock_timeout = '2s'"))).toBe(true);
    expect(executedQueries.some((q) => q.includes("SET LOCAL DateStyle = 'ISO, MDY'"))).toBe(true);
    expect(executedQueries.some((q) => q.includes("SET LOCAL TimeZone = 'UTC'"))).toBe(true);
    expect(executedQueries[executedQueries.length - 1]).toBe('ROLLBACK');
    expect(executedQueries.length).toBeGreaterThanOrEqual(10);
  });

  it('2b. collectPgShape supports schemas=["auto"], partitioned parent stats (relkind="p", inherited=true), expression index stats, and UNSUPPORTED_TYPE_DROPPED warnings', async () => {
    const executedQueries: Array<{ text: string; values?: unknown[] }> = [];

    const mockClient: PgQueryClient = {
      async query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }> {
        executedQueries.push({ text, values });

        if (
          text === 'BEGIN TRANSACTION READ ONLY' ||
          text.startsWith('SET LOCAL ') ||
          text === 'ROLLBACK'
        ) {
          return { rows: [] as unknown as T[] };
        }

        if (text.includes("nspname NOT LIKE 'pg_%'")) {
          return {
            rows: [{ nspname: 'app' }, { nspname: 'public' }] as unknown as T[],
          };
        }

        if (text.includes('server_version_num')) {
          return {
            rows: [
              {
                server_version: '18.1',
                server_version_num: 180001,
              },
            ] as unknown as T[],
          };
        }

        if (text.includes('pg_catalog.pg_settings')) {
          return {
            rows: PLANNER_GUC_KEYS.map((name) => ({
              name,
              setting: SAMPLE_GUCS[name],
            })) as unknown as T[],
          };
        }

        if (text.includes('row_security_active')) {
          expect(values?.[0]).toEqual(['app', 'public']);
          return {
            rows: [
              {
                schemaname: 'app',
                relname: 'events',
                relkind: 'p',
                relpages: 0,
                reltuples: 1000000,
                relallvisible: 0,
                rls_enabled: false,
                rls_active: false,
              },
              {
                schemaname: 'public',
                relname: 'users',
                relkind: 'r',
                relpages: 500,
                reltuples: 50000,
                relallvisible: 450,
                rls_enabled: false,
                rls_active: false,
              },
            ] as unknown as T[],
          };
        }

        if (text.includes('pg_catalog.pg_index')) {
          return {
            rows: [
              {
                schemaname: 'public',
                tablename: 'users',
                indexname: 'idx_users_lower_email',
                relpages: 120,
                reltuples: 50000,
                relallvisible: 0,
                indisunique: false,
                indisprimary: false,
                indexdef: 'CREATE INDEX idx_users_lower_email ON public.users USING btree (lower(email))',
              },
            ] as unknown as T[],
          };
        }

        if (text.includes('pg_catalog.pg_statistic_ext')) {
          return { rows: [] as unknown as T[] };
        }

        if (text.includes('pg_catalog.pg_stats')) {
          return {
            rows: [
              {
                schemaname: 'app',
                tablename: 'events',
                relkind: 'p',
                inherited: true,
                attnum: 1,
                attgenerated: '',
                attname: 'event_type',
                data_type: 'text',
                udt_name: 'text',
                typtype: 'b',
                type_schema: 'pg_catalog',
                base_udt_name: null,
                base_typtype: null,
                domain_typmod: -1,
                domain_has_check: false,
                atttypmod: -1,
                enum_labels: null,
                null_frac: 0,
                avg_width: 12,
                n_distinct: 15,
                most_common_vals: '{"click","view"}',
                most_common_freqs: [0.6, 0.3],
                histogram_bounds: '{"a","z"}',
                correlation: 0.1,
              },
              {
                schemaname: 'public',
                tablename: 'users',
                relkind: 'r',
                inherited: false,
                attnum: 2,
                attgenerated: '',
                attname: 'geo_point',
                data_type: 'geometry',
                udt_name: 'geometry',
                typtype: 'b',
                type_schema: 'public',
                base_udt_name: null,
                base_typtype: null,
                domain_typmod: -1,
                domain_has_check: false,
                atttypmod: -1,
                enum_labels: null,
                null_frac: 0.05,
                avg_width: 32,
                n_distinct: 1000,
                most_common_vals: '{"0101000000"}',
                most_common_freqs: [0.01],
                histogram_bounds: null,
                correlation: 0,
              },
              {
                schemaname: 'public',
                tablename: 'idx_users_lower_email',
                relkind: 'i',
                inherited: false,
                attnum: 1,
                attgenerated: '',
                attname: 'lower',
                data_type: 'text',
                udt_name: 'text',
                typtype: 'b',
                type_schema: 'pg_catalog',
                base_udt_name: null,
                base_typtype: null,
                domain_typmod: -1,
                domain_has_check: false,
                atttypmod: -1,
                enum_labels: null,
                null_frac: 0,
                avg_width: 24,
                n_distinct: -1,
                most_common_vals: '{"alice@secret.com"}',
                most_common_freqs: [0.02],
                histogram_bounds: '{"a@secret.com","z@secret.com"}',
                correlation: 0.05,
              },
            ] as unknown as T[],
          };
        }

        throw new Error(`Unexpected query: ${text}`);
      },
    };

    const shape = await collectPgShape(mockClient, ['auto']);
    expect(validatePgShape(shape)).toEqual([]);

    const eventsRel = shape.relations.find((r) => r.schemaname === 'app' && r.relname === 'events')!;
    expect(eventsRel.relkind).toBe('p');
    expect(eventsRel.attributes).toHaveLength(1);
    expect(eventsRel.attributes[0].inherited).toBe(true);

    const usersRel = shape.relations.find((r) => r.schemaname === 'public' && r.relname === 'users')!;
    expect(usersRel.relkind).toBe('r');
    expect(usersRel.attributes[0].scrub_tier).toBe('tier3_dropped');
    expect(
      shape.warnings.some((w) => w.code === 'UNSUPPORTED_TYPE_DROPPED' && w.table === 'users')
    ).toBe(true);

    const exprIdx = usersRel.indexes.find((i) => i.indexname === 'idx_users_lower_email')!;
    expect(exprIdx.expression_attributes).toHaveLength(1);
    expect(exprIdx.expression_attributes![0].attname).toBe('lower');
    expect(exprIdx.expression_attributes![0].attnum).toBe(1);
    expect(exprIdx.expression_attributes![0].scrub_tier).toBe('tier2_synthetic');
    expect(JSON.stringify(shape)).not.toContain('secret.com');
  });

  it('parses PostgreSQL array literal strings with quotes, escapes, and commas accurately', () => {
    expect(parsePgArrayLiteral('{a,b,c}')).toEqual(['a', 'b', 'c']);
    expect(parsePgArrayLiteral('{"hello, world","a\\"b","c\\\\d"}')).toEqual([
      'hello, world',
      'a"b',
      'c\\d',
    ]);
    expect(parsePgArrayLiteral(null)).toBeNull();
    expect(formatPgArrayLiteral(['plain', 'with, comma', 'quote"here', 'NULL'])).toBe(
      '{plain,"with, comma","quote\\"here","NULL"}'
    );
  });
});

describe('Task 3: Shadow Hydrator (hydrator.ts)', () => {
  it('3. buildRestoreRelationStatsSql and buildRestoreAttributeStatsSql emit valid PG16-18 SQL and omit nulls', () => {
    const rel: RelationStats = {
      schemaname: 'public',
      relname: 'orders',
      relpages: 84000,
      reltuples: 2000000,
      relallvisible: 82000,
      rls_enabled: false,
      rls_blocked_stats: false,
      extended_stats_present: [],
      indexes: [],
      attributes: [],
    };

    const relSql = buildRestoreRelationStatsSql(rel);
    expect(relSql.text).toContain('pg_restore_relation_stats');
    expect(relSql.text).not.toContain('pg_catalog.pg_restore_relation_stats');
    expect(relSql.text).toContain("'schemaname'");
    expect(relSql.text).toContain("'relname'");
    expect(relSql.text).toContain("'relpages'");
    expect(relSql.text).toContain("'reltuples'");
    expect(relSql.text).toContain("'relallvisible'");
    expect(relSql.values).toContain('public');
    expect(relSql.values).toContain('orders');
    expect(relSql.values).toContain(84000);
    expect(relSql.values).toContain(2000000);

    const idxSql = buildRestoreRelationStatsSql({
      schemaname: 'public',
      relname: 'idx_orders_org_created',
      relpages: 6000,
      reltuples: 2000000,
      relallvisible: 0,
      isIndex: true,
    });
    expect(idxSql.text).toContain('pg_restore_relation_stats');
    expect(idxSql.text).not.toContain("'relallvisible'");

    const attrWithNulls: AttributeStats = {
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
    };

    const nullAttrSql = buildRestoreAttributeStatsSql('public', 'orders', attrWithNulls);
    expect(nullAttrSql.text).toContain('pg_restore_attribute_stats');
    expect(nullAttrSql.text).not.toContain('pg_catalog.pg_restore_attribute_stats');
    expect(nullAttrSql.text).toContain("'inherited'");
    expect(nullAttrSql.text).not.toContain('most_common_vals');
    expect(nullAttrSql.text).not.toContain('most_common_freqs');
    expect(nullAttrSql.text).not.toContain('histogram_bounds');
    expect(nullAttrSql.text).not.toContain('correlation');

    const attrFull: AttributeStats = {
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
      correlation: 0.45,
      mcv_token_map_hint: { hot_top1: '1000001', cold_synthetic: '9000001', top1_freq: 0.35 },
    };

    const fullAttrSql = buildRestoreAttributeStatsSql('public', 'orders', attrFull);
    expect(fullAttrSql.text).toContain("'most_common_vals'");
    expect(fullAttrSql.text).toContain("'most_common_freqs'");
    expect(fullAttrSql.text).toContain("'histogram_bounds'");
    expect(fullAttrSql.text).toContain("'correlation'");
    expect(fullAttrSql.values).toContain('{1000001,1000002}');
    expect(fullAttrSql.values).toContain('{2000001,2000002,2000003}');
  });

  it('4. stripUnsupportedExtensions removes cloud/proprietary extensions while preserving supported ones', () => {
    const ddl = `
      CREATE EXTENSION IF NOT EXISTS "timescaledb" CASCADE;
      CREATE EXTENSION IF NOT EXISTS supabase_vault WITH SCHEMA vault;
      CREATE EXTENSION IF NOT EXISTS pg_cron;
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE EXTENSION IF NOT EXISTS pg_trgm;
      CREATE EXTENSION IF NOT EXISTS citext;
      CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
      CREATE TABLE public.orders (id bigint PRIMARY KEY);
    `;

    const { cleanedSql, stripped } = stripUnsupportedExtensions(ddl);

    expect(stripped).toEqual(['timescaledb', 'supabase_vault', 'pg_cron']);
    expect(cleanedSql).not.toContain('timescaledb');
    expect(cleanedSql).not.toContain('supabase_vault');
    expect(cleanedSql).not.toContain('pg_cron');
    expect(cleanedSql).toContain('CREATE EXTENSION IF NOT EXISTS vector;');
    expect(cleanedSql).toContain('CREATE EXTENSION IF NOT EXISTS pg_trgm;');
    expect(cleanedSql).toContain('CREATE EXTENSION IF NOT EXISTS citext;');
    expect(cleanedSql).toContain('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";');
    expect(cleanedSql).toContain('CREATE TABLE public.orders');
  });

  it('5. hydrateShadow installs extensions, replays DDL, restores stats, captures WARNING notices, and verifies hook order > 1MB', async () => {
    const noticesListeners: Array<(msg: { severity?: string; message?: string }) => void> = [];
    const queries: string[] = [];

    const mockClient: PgNoticeClient = {
      on(event, listener) {
        if (event === 'notice') {
          noticesListeners.push(listener);
        }
      },
      off(event, listener) {
        if (event === 'notice') {
          const idx = noticesListeners.indexOf(listener);
          if (idx >= 0) noticesListeners.splice(idx, 1);
        }
      },
      async query<T = Record<string, unknown>>(text: string): Promise<{ rows: T[] }> {
        queries.push(text);

        if (text.includes('pg_restore_attribute_stats')) {
          for (const fn of noticesListeners) {
            fn({ severity: 'WARNING', message: 'simulated warning on attribute' });
          }
          return { rows: [{ pg_restore_attribute_stats: true }] as unknown as T[] };
        }

        if (text.includes('hypopg_create_index')) {
          return { rows: [{ indexrelid: 16401, indexname: '<16401>btree_orders_org_id' }] as unknown as T[] };
        }

        if (text.includes('hypopg_relation_size')) {
          return { rows: [{ size_bytes: '44957696' }] as unknown as T[] };
        }

        return { rows: [] as unknown as T[] };
      },
    };

    const shape: PgShapeV1 = {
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
          indexes: [
            {
              indexname: 'idx_orders_org_created',
              relpages: 6000,
              reltuples: 2000000,
              relallvisible: 0,
              indisunique: false,
              indisprimary: false,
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
          ],
        },
      ],
    };

    const report = await hydrateShadow(
      mockClient,
      'CREATE EXTENSION IF NOT EXISTS timescaledb; CREATE TABLE public.orders (org_id bigint);',
      shape,
      { verifyHookOrder: true }
    );

    expect(queries.some((q) => q.includes('CREATE EXTENSION IF NOT EXISTS pg_regresql'))).toBe(true);
    expect(queries.some((q) => q.includes('CREATE EXTENSION IF NOT EXISTS hypopg'))).toBe(true);
    expect(queries.some((q) => q.includes('hypopg_reset'))).toBe(true);

    expect(report.relationsRestored).toBe(1);
    expect(report.indexesRestored).toBe(1);
    expect(report.attributesRestored).toBe(1);
    expect(report.strippedExtensions).toEqual(['timescaledb']);
    expect(report.warnings).toEqual(['WARNING: simulated warning on attribute']);
    expect(report.hypopgHookSizeBytes).toBe(44957696);
    expect(report.hookOrderVerified).toBe(true);
    expect(noticesListeners).toHaveLength(0);
  });
});
