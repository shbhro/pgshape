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
  sanitizeDdlForShadow,
  splitSqlStatements,
  stripUnsupportedExtensions,
  type PgNoticeClient,
} from '../src/hydrator';
import { parameterizeQuery } from '../src/parameterizer';
import { verifyHypoPgFix } from '../src/explainer';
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
      'pg_am',
      'unnest',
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
      // Must NEVER query pg_get_indexdef (prevents partial-index WHERE literals from entering .pgshape)
      expect(sql).not.toMatch(/\bpg_get_indexdef\b/i);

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
                index_method: 'btree',
                is_partial: true,
                is_expression: false,
                key_columns: ['org_id'],
                include_columns: ['email'],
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
    expect(usersRel.indexes[0].indexdef).toBeUndefined();
    expect(usersRel.indexes[0].method).toBe('btree');
    expect(usersRel.indexes[0].key_columns).toEqual(['org_id']);
    expect(usersRel.indexes[0].include_columns).toEqual(['email']);
    expect(usersRel.indexes[0].is_partial).toBe(true);
    expect(usersRel.indexes[0].is_expression).toBe(false);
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

  it('6. splitSqlStatements and sanitizeDdlForShadow handle pg_dump meta-commands, cloud DDL, dollar-quoted functions, schemas, CONCURRENTLY, and TABLESPACE', () => {
    const ddl = `
\\restrict AbCdEf123456
SET statement_timeout = 0;
SET transaction_timeout = 0;
SET default_tablespace = '';
SET default_tablespace = 'fast_ssd';
SELECT pg_catalog.set_config('search_path', '', false);

CREATE SCHEMA public;
CREATE SCHEMA "public";
CREATE EXTENSION IF NOT EXISTS plpgsql WITH SCHEMA pg_catalog;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA public;
COMMENT ON EXTENSION pg_stat_statements IS 'track planning and execution statistics';
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS ltree;

CREATE TABLE public.orders (
  id bigint PRIMARY KEY,
  note text DEFAULT 'a;b''c;d'
) TABLESPACE fast_ssd;

ALTER TABLE public.orders OWNER TO rdsadmin;
GRANT SELECT ON TABLE public.orders TO authenticated;
REVOKE ALL ON TABLE public.orders FROM anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO authenticated;
SET SESSION AUTHORIZATION postgres;
SET ROLE supabase_admin;
RESET ROLE;
SECURITY LABEL FOR anon ON COLUMN public.orders.note IS 'MASKED';
CREATE PUBLICATION supabase_realtime FOR ALL TABLES;
ALTER PUBLICATION supabase_realtime ADD TABLE public.orders;
CREATE SUBSCRIPTION sub_orders CONNECTION 'dbname=prod' PUBLICATION pub_orders;
CREATE EVENT TRIGGER trg_ddl ON ddl_command_end EXECUTE FUNCTION public.noop();
CREATE POLICY tenant_isolation ON public.orders USING (true);
ALTER POLICY tenant_isolation ON public.orders USING (false);

CREATE OR REPLACE FUNCTION public.touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$fn$;

CREATE UNIQUE INDEX CONCURRENTLY idx_orders_id ON public.orders (id) TABLESPACE fast_ssd;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_old;
\\unrestrict AbCdEf123456
`;

    // Even if pg_stat_statements appears in pg_available_extensions, PRELOAD_EXCLUDED_EXTENSIONS must strip it
    const available = new Set(['plpgsql', 'uuid-ossp', 'pg_stat_statements', 'ltree', 'vector']);
    const result = sanitizeDdlForShadow(ddl, available);

    expect(result.strippedExtensions).toEqual(['pg_stat_statements', 'timescaledb']);

    const joined = result.statements.join('\n');
    // Psql meta-commands stripped
    expect(joined).not.toContain('\\restrict');
    expect(joined).not.toContain('\\unrestrict');

    // Cloud/role/RLS/pub-sub/event-trigger/PG17 transaction_timeout/non-empty tablespace/orphan extension comment stripped
    expect(joined).not.toContain('OWNER TO rdsadmin');
    expect(joined).not.toContain('GRANT SELECT');
    expect(joined).not.toContain('REVOKE ALL');
    expect(joined).not.toContain('ALTER DEFAULT PRIVILEGES');
    expect(joined).not.toContain('SESSION AUTHORIZATION');
    expect(joined).not.toContain('SET ROLE');
    expect(joined).not.toContain('RESET ROLE');
    expect(joined).not.toContain('SECURITY LABEL');
    expect(joined).not.toContain('PUBLICATION');
    expect(joined).not.toContain('SUBSCRIPTION');
    expect(joined).not.toContain('EVENT TRIGGER');
    expect(joined).not.toContain('POLICY');
    expect(joined).not.toContain('transaction_timeout');
    expect(joined).not.toContain("default_tablespace = 'fast_ssd'");
    expect(joined).not.toContain('COMMENT ON EXTENSION pg_stat_statements');
    expect(joined).not.toContain('timescaledb');

    // Empty default_tablespace preserved
    expect(joined).toContain("SET default_tablespace = ''");

    // CREATE SCHEMA public / "public" rewritten to IF NOT EXISTS
    expect(joined).toContain('CREATE SCHEMA IF NOT EXISTS public;');
    expect(joined).toContain('CREATE SCHEMA IF NOT EXISTS "public";');

    // Non-pg_* extension schema gets CREATE SCHEMA IF NOT EXISTS prepended; pg_catalog does NOT
    const extSchemaIdx = result.statements.findIndex((s) =>
      s.includes('CREATE SCHEMA IF NOT EXISTS extensions')
    );
    const uuidExtIdx = result.statements.findIndex((s) => s.includes('"uuid-ossp"'));
    expect(extSchemaIdx).toBeGreaterThanOrEqual(0);
    expect(uuidExtIdx).toBeGreaterThan(extSchemaIdx);
    expect(joined).not.toContain('CREATE SCHEMA IF NOT EXISTS pg_catalog');

    // Dollar-quoted function body with internal semicolons kept intact as a single statement
    const fnStmts = result.statements.filter((s) => s.includes('CREATE OR REPLACE FUNCTION'));
    expect(fnStmts).toHaveLength(1);
    expect(fnStmts[0]).toContain('NEW.updated_at := now();');
    expect(fnStmts[0]).toContain('RETURN NEW;');
    expect(fnStmts[0]).toContain('$fn$;');

    // CONCURRENTLY and TABLESPACE stripped cleanly
    expect(joined).toContain('CREATE UNIQUE INDEX idx_orders_id ON public.orders (id)');
    expect(joined).toContain('DROP INDEX IF EXISTS public.idx_old');
    expect(joined).not.toContain('CONCURRENTLY');
    expect(joined).not.toContain('TABLESPACE fast_ssd');

    // Lexer splitSqlStatements respects nested block comments and escaped strings
    const split = splitSqlStatements(
      "/* outer /* inner ; */ still comment */ SELECT E'foo\\';bar'; -- line ; comment\nSELECT 2;"
    );
    expect(split).toHaveLength(2);
    expect(split[0]).toContain("E'foo\\';bar'");
    expect(split[1]).toContain('SELECT 2;');
  });

  it('7. buildRestoreRelationStatsSql and buildRestoreAttributeStatsSql clamp relallvisible/correlation, pass inherited, and support attnum::smallint', () => {
    const clampedRel = buildRestoreRelationStatsSql({
      schemaname: 'public',
      relname: 'orders',
      relpages: 100,
      reltuples: 5000,
      relallvisible: 250, // exceeds relpages!
    });
    expect(clampedRel.values).toEqual(['public', 'orders', 100, 5000, 100]);

    const partAttr: AttributeStats = {
      attname: 'event_type',
      data_type: 'text',
      udt_name: 'text',
      typtype: 'b',
      atttypmod: -1,
      inherited: true,
      attnum: 2,
      scrub_tier: 'tier1_exact',
      null_frac: 0,
      avg_width: 10,
      n_distinct: 5,
      most_common_vals: ['click'],
      most_common_freqs: [0.5],
      histogram_bounds: null,
      correlation: 1.45, // out of [-1, 1]
      mcv_token_map_hint: { hot_top1: 'click', cold_synthetic: null, top1_freq: 0.5 },
    };

    const inheritedSql = buildRestoreAttributeStatsSql('app', 'events', partAttr);
    expect(inheritedSql.text).toContain("'attname', $3::text");
    expect(inheritedSql.text).toContain("'inherited', $4::boolean");
    expect(inheritedSql.values[3]).toBe(true);
    expect(inheritedSql.values[inheritedSql.values.length - 1]).toBe(1);

    const exprIdxSql = buildRestoreAttributeStatsSql('public', 'idx_users_lower_email', partAttr, {
      useAttnum: true,
    });
    expect(exprIdxSql.text).toContain("'attnum', $3::smallint");
    expect(exprIdxSql.text).not.toContain("'attname'");
    expect(exprIdxSql.values[2]).toBe(2);
  });

  it('8. hydrateShadow resets search_path, qualifies public.hypopg_*, handles partitions, schema drift, PG18 expr index gating, non-structural DDL warnings, and B-tree-safe verifyHookOrder', async () => {
    const queries: Array<{ text: string; values?: unknown[] }> = [];

    const makeMockClient = (serverVersionNum: number): PgNoticeClient => ({
      async query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }> {
        queries.push({ text, values });

        if (text.includes("current_setting('server_version_num')")) {
          return { rows: [{ server_version_num: serverVersionNum }] as unknown as T[] };
        }
        if (text.includes('pg_catalog.pg_available_extensions')) {
          return { rows: [{ name: 'plpgsql' }, { name: 'vector' }, { name: 'pg_stat_statements' }] as unknown as T[] };
        }
        if (text.includes('CREATE TRIGGER broken_trg')) {
          throw new Error('function missing_fn() does not exist');
        }
        // Introspection: relations & indexes
        if (text.includes('pg_catalog.pg_class') && !text.includes('pg_catalog.pg_attribute')) {
          return {
            rows: [
              { schemaname: 'public', relname: 'events_parent', relkind: 'p' },
              { schemaname: 'public', relname: 'orders', relkind: 'r' },
              { schemaname: 'public', relname: 'idx_orders_lower_code', relkind: 'i' },
            ] as unknown as T[],
          };
        }
        // Introspection: columns (note: dropped_col missing; short_code shrank to varchar(4) atttypmod=8; payload is jsonb; org_id is int8)
        if (text.includes('pg_catalog.pg_attribute')) {
          return {
            rows: [
              { schemaname: 'public', relname: 'events_parent', attname: 'kind', attnum: 1, udt_name: 'text', atttypmod: -1, attgenerated: '' },
              { schemaname: 'public', relname: 'orders', attname: 'payload', attnum: 1, udt_name: 'jsonb', atttypmod: -1, attgenerated: '' },
              { schemaname: 'public', relname: 'orders', attname: 'org_id', attnum: 2, udt_name: 'int8', atttypmod: -1, attgenerated: '' },
              { schemaname: 'public', relname: 'orders', attname: 'short_code', attnum: 3, udt_name: 'varchar', atttypmod: 8, attgenerated: '' },
            ] as unknown as T[],
          };
        }
        if (text.includes('public.hypopg_create_index')) {
          return { rows: [{ indexrelid: 17001 }] as unknown as T[] };
        }
        if (text.includes('public.hypopg_relation_size')) {
          return { rows: [{ size_bytes: '2097152' }] as unknown as T[] };
        }
        return { rows: [] as unknown as T[] };
      },
    });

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
          relname: 'events_parent',
          relkind: 'p',
          relpages: 0,
          reltuples: 5000000,
          relallvisible: 0,
          rls_enabled: false,
          rls_blocked_stats: false,
          extended_stats_present: [],
          indexes: [],
          attributes: [
            {
              attname: 'kind',
              data_type: 'text',
              udt_name: 'text',
              typtype: 'b',
              atttypmod: -1,
              inherited: true,
              scrub_tier: 'tier1_exact',
              null_frac: 0,
              avg_width: 8,
              n_distinct: 4,
              most_common_vals: ['click'],
              most_common_freqs: [0.5],
              histogram_bounds: null,
              correlation: 0.1,
              mcv_token_map_hint: { hot_top1: 'click', cold_synthetic: null, top1_freq: 0.5 },
            },
          ],
        },
        {
          schemaname: 'public',
          relname: 'dropped_table',
          relkind: 'r',
          relpages: 100,
          reltuples: 50000,
          relallvisible: 100,
          rls_enabled: false,
          rls_blocked_stats: false,
          extended_stats_present: [],
          indexes: [],
          attributes: [],
        },
        {
          schemaname: 'public',
          relname: 'orders',
          relkind: 'r',
          relpages: 10000,
          reltuples: 200000,
          relallvisible: 12000, // will be clamped to 10000
          rls_enabled: false,
          rls_blocked_stats: false,
          extended_stats_present: [],
          indexes: [
            {
              indexname: 'idx_orders_lower_code',
              relpages: 500,
              reltuples: 200000,
              relallvisible: 0,
              indisunique: false,
              indisprimary: false,
              expression_attributes: [
                {
                  attname: 'lower',
                  attnum: 1,
                  data_type: 'text',
                  udt_name: 'text',
                  typtype: 'b',
                  atttypmod: -1,
                  scrub_tier: 'tier2_synthetic',
                  null_frac: 0,
                  avg_width: 12,
                  n_distinct: -1,
                  most_common_vals: ['tok_001'],
                  most_common_freqs: [0.05],
                  histogram_bounds: ['hb_001', 'hb_002'],
                  correlation: 0.2,
                  mcv_token_map_hint: { hot_top1: 'tok_001', cold_synthetic: 'cold_001', top1_freq: 0.05 },
                },
              ],
            },
          ],
          attributes: [
            {
              attname: 'payload',
              data_type: 'jsonb',
              udt_name: 'jsonb',
              typtype: 'b',
              atttypmod: -1,
              scrub_tier: 'tier3_dropped',
              null_frac: 0,
              avg_width: 64,
              n_distinct: -0.9,
              most_common_vals: null,
              most_common_freqs: null,
              histogram_bounds: null,
              correlation: null,
              mcv_token_map_hint: { hot_top1: null, cold_synthetic: null, top1_freq: 0 },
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
              most_common_freqs: [0.3],
              histogram_bounds: ['2000001', '2000002'],
              correlation: 0.5,
              mcv_token_map_hint: { hot_top1: '1000001', cold_synthetic: '9000001', top1_freq: 0.3 },
            },
            {
              attname: 'dropped_col',
              data_type: 'text',
              udt_name: 'text',
              typtype: 'b',
              atttypmod: -1,
              scrub_tier: 'tier2_synthetic',
              null_frac: 0,
              avg_width: 12,
              n_distinct: 10,
              most_common_vals: ['abc'],
              most_common_freqs: [0.1],
              histogram_bounds: null,
              correlation: 0,
              mcv_token_map_hint: { hot_top1: 'abc', cold_synthetic: null, top1_freq: 0.1 },
            },
            {
              attname: 'short_code',
              data_type: 'character varying(16)',
              udt_name: 'varchar',
              typtype: 'b',
              atttypmod: 20, // shrank to varchar(4) in shadow!
              scrub_tier: 'tier2_synthetic',
              null_frac: 0,
              avg_width: 10,
              n_distinct: 100,
              most_common_vals: ['toolongtoken'],
              most_common_freqs: [0.2],
              histogram_bounds: ['aaaaaaaaaa', 'zzzzzzzzzz'],
              correlation: 0.1,
              mcv_token_map_hint: { hot_top1: 'toolongtoken', cold_synthetic: null, top1_freq: 0.2 },
            },
          ],
        },
      ],
    };

    const ddl = `
      SELECT pg_catalog.set_config('search_path', '', false);
      CREATE TABLE public.orders (payload jsonb, org_id bigint, short_code varchar(4));
      CREATE TRIGGER broken_trg BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION missing_fn();
    `;

    // Test on PG 18: expression index stats restored via attnum::smallint
    const reportPg18 = await hydrateShadow(makeMockClient(180001), ddl, shape, { verifyHookOrder: true });

    expect(queries.some((q) => q.text === 'SET search_path TO public, "$user";')).toBe(true);
    expect(queries.some((q) => q.text === 'CREATE EXTENSION IF NOT EXISTS pg_regresql;')).toBe(true);
    expect(queries.some((q) => q.text.includes('CREATE EXTENSION IF NOT EXISTS hypopg WITH SCHEMA public;'))).toBe(true);

    // Non-structural trigger error caught into ddlWarnings without aborting hydration
    expect(reportPg18.ddlWarnings.some((w) => w.includes('missing_fn'))).toBe(true);

    // Partitioned parent events_parent skipped pg_restore_relation_stats, only orders restored
    const relStatCalls = queries.filter((q) => q.text.includes('pg_restore_relation_stats'));
    expect(relStatCalls.some((q) => q.values?.[1] === 'events_parent')).toBe(false);
    expect(relStatCalls.some((q) => q.values?.[1] === 'orders' && q.values?.[4] === 10000)).toBe(true);
    expect(reportPg18.relationsRestored).toBe(1);

    // Partitioned parent attribute restored with inherited=true
    const attrCalls = queries.filter((q) => q.text.includes('pg_restore_attribute_stats'));
    expect(attrCalls.some((q) => q.values?.[1] === 'events_parent' && q.values?.[3] === true)).toBe(true);

    // Schema drift skipped dropped_table & dropped_col, degraded short_code to scalar-only (no MCV/histogram)
    expect(reportPg18.skippedDrift.some((s) => s.includes('dropped_table'))).toBe(true);
    expect(reportPg18.skippedDrift.some((s) => s.includes('dropped_col'))).toBe(true);
    expect(reportPg18.skippedDrift.some((s) => s.includes('short_code'))).toBe(true);
    const shortCodeCall = attrCalls.find((q) => q.values?.[2] === 'short_code');
    expect(shortCodeCall).toBeDefined();
    expect(shortCodeCall!.text).not.toContain('most_common_vals');
    expect(shortCodeCall!.text).not.toContain('histogram_bounds');

    // Expression index restored with attnum::smallint on PG 18
    const exprCall18 = attrCalls.find((q) => q.values?.[1] === 'idx_orders_lower_code');
    expect(exprCall18).toBeDefined();
    expect(exprCall18!.text).toContain("'attnum', $3::smallint");

    // Smart verifyHookOrder skipped partitioned parent AND skipped jsonb col 1 (payload) to pick int8 col 2 (org_id)
    const hypoCreateCall = queries.find((q) => q.text.includes('public.hypopg_create_index'));
    expect(hypoCreateCall).toBeDefined();
    expect(String(hypoCreateCall!.values?.[0])).toContain('"orders" ("org_id")');
    expect(queries.some((q) => q.text.includes('public.hypopg_relation_size'))).toBe(true);
    expect(queries.some((q) => q.text.includes('public.hypopg_reset'))).toBe(true);
    expect(reportPg18.hookOrderVerified).toBe(true);

    // Test on PG 17: expression index attnum restoration MUST be skipped
    queries.length = 0;
    await hydrateShadow(makeMockClient(170004), ddl, shape, { verifyHookOrder: false });
    const exprCall17 = queries.find(
      (q) => q.text.includes('pg_restore_attribute_stats') && q.values?.[1] === 'idx_orders_lower_code'
    );
    expect(exprCall17).toBeUndefined();
  });

  it('9. parameterizer resolves domain base_udt_name in cast type and explainer qualifies public.hypopg_*', async () => {
    const domainShape: PgShapeV1 = {
      version: '1.0',
      captured_at: '2026-12-10T00:00:00Z',
      pg_major_version: 18,
      pg_server_version: '18.1',
      planner_gucs: SAMPLE_GUCS,
      warnings: [],
      relations: [
        {
          schemaname: 'public',
          relname: 'accounts',
          relpages: 1000,
          reltuples: 100000,
          relallvisible: 1000,
          rls_enabled: false,
          rls_blocked_stats: false,
          extended_stats_present: [],
          indexes: [],
          attributes: [
            {
              attname: 'email',
              data_type: 'email_domain',
              udt_name: 'email_domain',
              typtype: 'd',
              base_udt_name: 'text',
              base_typtype: 'b',
              atttypmod: -1,
              scrub_tier: 'tier2_synthetic',
              null_frac: 0,
              avg_width: 24,
              n_distinct: -1,
              most_common_vals: ['__pgshape_mcv_001'],
              most_common_freqs: [0.1],
              histogram_bounds: ['__pgshape_hb_001', '__pgshape_hb_002'],
              correlation: 0,
              mcv_token_map_hint: { hot_top1: '__pgshape_mcv_001', cold_synthetic: '__pgshape_cold_001', top1_freq: 0.1 },
            },
            {
              attname: 'age_pos',
              data_type: 'pos_int',
              udt_name: 'pos_int',
              typtype: 'd',
              base_udt_name: 'int4',
              base_typtype: 'b',
              atttypmod: -1,
              scrub_tier: 'tier2_synthetic',
              null_frac: 0,
              avg_width: 4,
              n_distinct: 80,
              most_common_vals: ['100001'],
              most_common_freqs: [0.08],
              histogram_bounds: ['200001', '200002'],
              correlation: 0,
              mcv_token_map_hint: { hot_top1: '100001', cold_synthetic: '900001', top1_freq: 0.08 },
            },
          ],
        },
      ],
    };

    const param = parameterizeQuery(
      "SELECT * FROM accounts WHERE email = 'alice@example.com' AND age_pos = 30",
      domainShape
    );
    expect(param.pass1Sql).toContain('email = $1::text');
    expect(param.pass1Sql).toContain('age_pos = $2::integer');
    expect(param.pass2ParamTypes).toEqual(['text', 'integer']);

    const executed: string[] = [];
    const mockExplainClient: PgQueryClient = {
      async query<T = Record<string, unknown>>(text: string): Promise<{ rows: T[] }> {
        executed.push(text);
        if (text.includes('hypopg_create_index')) {
          return { rows: [{ indexrelid: 19001, indexname: '<19001>btree_accounts_email' }] as unknown as T[] };
        }
        if (text.includes('hypopg_relation_size')) {
          return { rows: [{ size_bytes: '1048576' }] as unknown as T[] };
        }
        if (text.startsWith('EXPLAIN')) {
          return {
            rows: [
              {
                'QUERY PLAN': [
                  {
                    Plan: {
                      'Node Type': 'Seq Scan',
                      'Relation Name': 'accounts',
                      'Startup Cost': 0,
                      'Total Cost': 1500,
                      'Plan Rows': 10,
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

    await verifyHypoPgFix(
      mockExplainClient,
      "SELECT * FROM accounts WHERE email = 'alice@example.com'",
      'CREATE INDEX ON public.accounts (email)',
      domainShape
    );

    expect(executed.some((q) => q.includes('public.hypopg_create_index'))).toBe(true);
    expect(executed.some((q) => q.includes('public.hypopg_relation_size'))).toBe(true);
    expect(executed.some((q) => q.includes('public.hypopg_reset'))).toBe(true);
  });
});
