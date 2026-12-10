import {
  PLANNER_GUC_KEYS,
  validatePgShape,
  type AttributeStats,
  type ExtractionWarning,
  type IndexStats,
  type PgShapeV1,
  type PlannerGucKey,
  type PlannerGucs,
  type RawPgStatRow,
  type RelationStats,
} from './schema.js';
import { scrubAttribute, type ScrubOptions } from './scrubber.js';

export interface PgQueryClient {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
}

export const PLANNER_GUC_NAMES = PLANNER_GUC_KEYS;

/**
 * Strictly read-only system-catalog SQL queries.
 * NEVER queries raw pg_statistic (requires superuser) and NEVER reads user tables.
 */
export const CATALOG_QUERIES = {
  userSchemas: `
    SELECT nspname
    FROM pg_catalog.pg_namespace
    WHERE nspname NOT LIKE 'pg_%'
      AND nspname <> 'information_schema'
    ORDER BY nspname
  `.trim(),

  serverVersion: `
    SELECT
      pg_catalog.current_setting('server_version') AS server_version,
      pg_catalog.current_setting('server_version_num')::int AS server_version_num
  `.trim(),

  plannerGucs: `
    SELECT
      name,
      pg_catalog.current_setting(name) AS setting
    FROM pg_catalog.pg_settings
    WHERE name = ANY($1::text[])
  `.trim(),

  relations: `
    SELECT
      n.nspname AS schemaname,
      c.relname AS relname,
      c.relkind::text AS relkind,
      c.relpages::int AS relpages,
      c.reltuples::double precision AS reltuples,
      c.relallvisible::int AS relallvisible,
      c.relrowsecurity AS rls_enabled,
      pg_catalog.row_security_active(c.oid) AS rls_active
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'm')
      AND n.nspname = ANY($1::text[])
    ORDER BY n.nspname, c.relname
  `.trim(),

  indexes: `
    SELECT
      n.nspname AS schemaname,
      tc.relname AS tablename,
      ic.relname AS indexname,
      ic.relpages::int AS relpages,
      ic.reltuples::double precision AS reltuples,
      ic.relallvisible::int AS relallvisible,
      i.indisunique,
      i.indisprimary,
      am.amname AS index_method,
      (i.indpred IS NOT NULL) AS is_partial,
      (i.indexprs IS NOT NULL) AS is_expression,
      COALESCE(
        (
          SELECT pg_catalog.array_agg(a.attname ORDER BY ord.n)
          FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY AS ord(attnum, n)
          JOIN pg_catalog.pg_attribute a
            ON a.attrelid = i.indrelid AND a.attnum = ord.attnum
          WHERE ord.n <= i.indnkeyatts AND ord.attnum > 0
        ),
        ARRAY[]::text[]
      ) AS key_columns,
      COALESCE(
        (
          SELECT pg_catalog.array_agg(a.attname ORDER BY ord.n)
          FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY AS ord(attnum, n)
          JOIN pg_catalog.pg_attribute a
            ON a.attrelid = i.indrelid AND a.attnum = ord.attnum
          WHERE ord.n > i.indnkeyatts AND ord.attnum > 0
        ),
        ARRAY[]::text[]
      ) AS include_columns
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_catalog.pg_am am ON am.oid = ic.relam
    JOIN pg_catalog.pg_class tc ON tc.oid = i.indrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = tc.relnamespace
    WHERE n.nspname = ANY($1::text[])
      AND i.indisvalid
      AND ic.relkind = 'i'
    ORDER BY n.nspname, tc.relname, ic.relname
  `.trim(),

  extendedStats: `
    SELECT
      n.nspname AS schemaname,
      c.relname AS tablename,
      se.stxname AS stxname
    FROM pg_catalog.pg_statistic_ext se
    JOIN pg_catalog.pg_class c ON c.oid = se.stxrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ANY($1::text[])
    ORDER BY n.nspname, c.relname, se.stxname
  `.trim(),

  attributes: `
    SELECT
      s.schemaname,
      s.tablename,
      c.relkind::text AS relkind,
      s.inherited,
      a.attnum::int AS attnum,
      a.attgenerated::text AS attgenerated,
      s.attname,
      pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
      t.typname AS udt_name,
      t.typtype::text AS typtype,
      tn.nspname AS type_schema,
      bt.typname AS base_udt_name,
      bt.typtype::text AS base_typtype,
      t.typtypmod::int AS domain_typmod,
      EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint con
        WHERE con.contypid = t.oid
      ) AS domain_has_check,
      a.atttypmod::int AS atttypmod,
      (
        SELECT pg_catalog.array_agg(e.enumlabel ORDER BY e.enumsortorder)
        FROM pg_catalog.pg_enum e
        WHERE e.enumtypid = CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE a.atttypid END
      ) AS enum_labels,
      s.null_frac::double precision AS null_frac,
      s.avg_width::int AS avg_width,
      s.n_distinct::double precision AS n_distinct,
      s.most_common_vals::text AS most_common_vals,
      s.most_common_freqs AS most_common_freqs,
      s.histogram_bounds::text AS histogram_bounds,
      s.correlation::double precision AS correlation
    FROM pg_catalog.pg_stats s
    JOIN pg_catalog.pg_namespace n ON n.nspname = s.schemaname
    JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = s.tablename
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = c.oid
      AND a.attname = s.attname
      AND a.attnum > 0
      AND NOT a.attisdropped
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace
    LEFT JOIN pg_catalog.pg_type bt ON t.typtype = 'd' AND bt.oid = t.typbasetype
    WHERE s.schemaname = ANY($1::text[])
      AND ((c.relkind = 'p' AND s.inherited = true) OR (c.relkind <> 'p' AND s.inherited = false))
    ORDER BY s.schemaname, s.tablename, a.attnum
  `.trim(),
} as const;

export function parsePgArrayLiteral(raw: string | string[] | null | undefined): string[] | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v));
  }
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed[0] !== '{' || trimmed[trimmed.length - 1] !== '}') {
    return null;
  }
  const inner = trimmed.slice(1, -1);
  if (inner.length === 0) {
    return [];
  }

  const result: string[] = [];
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === '"') {
      i++;
      let buf = '';
      while (i < inner.length) {
        if (inner[i] === '\\' && i + 1 < inner.length) {
          buf += inner[i + 1];
          i += 2;
        } else if (inner[i] === '"') {
          i++;
          break;
        } else {
          buf += inner[i];
          i++;
        }
      }
      result.push(buf);
      if (i < inner.length && inner[i] === ',') {
        i++;
      }
    } else {
      let start = i;
      while (i < inner.length && inner[i] !== ',') {
        i++;
      }
      const token = inner.slice(start, i);
      if (token.toUpperCase() !== 'NULL') {
        result.push(token);
      }
      if (i < inner.length && inner[i] === ',') {
        i++;
      }
    }
  }
  return result;
}

function parsePgNumberArray(raw: number[] | string | null | undefined): number[] | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (Array.isArray(raw)) {
    return raw.map((v) => Number(v));
  }
  const parsed = parsePgArrayLiteral(raw);
  return parsed ? parsed.map((v) => Number(v)) : null;
}

interface UserSchemaRow {
  nspname: string;
}

interface ServerVersionRow {
  server_version: string;
  server_version_num: number;
}

interface PlannerGucRow {
  name: string;
  setting: string;
}

interface RelationRow {
  schemaname: string;
  relname: string;
  relkind?: string;
  relpages: number;
  reltuples: number;
  relallvisible: number;
  rls_enabled: boolean;
  rls_active: boolean;
}

interface IndexRow {
  schemaname: string;
  tablename: string;
  indexname: string;
  relpages: number;
  reltuples: number;
  relallvisible: number;
  indisunique: boolean;
  indisprimary: boolean;
  index_method?: string;
  is_partial?: boolean;
  is_expression?: boolean;
  key_columns?: string[] | string | null;
  include_columns?: string[] | string | null;
}

interface ExtStatRow {
  schemaname: string;
  tablename: string;
  stxname: string;
}

interface PgStatQueryRow {
  schemaname: string;
  tablename: string;
  relkind?: string;
  inherited?: boolean;
  attnum?: number;
  attgenerated?: string;
  attname: string;
  data_type: string;
  udt_name: string;
  typtype: string;
  type_schema?: string;
  base_udt_name?: string | null;
  base_typtype?: string | null;
  domain_typmod?: number | null;
  domain_has_check?: boolean;
  atttypmod: number;
  enum_labels: string[] | string | null;
  null_frac: number;
  avg_width: number;
  n_distinct: number;
  most_common_vals: string[] | string | null;
  most_common_freqs: number[] | string | null;
  histogram_bounds: string[] | string | null;
  correlation: number | null;
}

const KNOWN_SEMI_STRUCTURED_UDTS = new Set(['json', 'jsonb', 'tsvector', 'vector', 'xml']);

function makeLookupKey(schemaname: string, relname: string): string {
  return JSON.stringify([schemaname, relname]);
}

export type CollectOptions = ScrubOptions;

export async function collectPgShape(
  client: PgQueryClient,
  schemas: string[] = ['public'],
  opts: CollectOptions = {}
): Promise<PgShapeV1> {
  await client.query('BEGIN TRANSACTION READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL DateStyle = 'ISO, MDY'");
    await client.query("SET LOCAL TimeZone = 'UTC'");

    let targetSchemas = schemas;
    if (schemas.length === 1 && schemas[0] === 'auto') {
      const schemaRes = await client.query<UserSchemaRow>(CATALOG_QUERIES.userSchemas);
      targetSchemas = schemaRes.rows.map((r) => r.nspname);
    }

    const versionRes = await client.query<ServerVersionRow>(CATALOG_QUERIES.serverVersion);
    const versionRow = versionRes.rows[0];
    if (!versionRow) {
      throw new Error('Failed to read PostgreSQL server_version from pg_catalog.');
    }

    const versionNum = Number(versionRow.server_version_num);
    const pgMajorVersion = Math.floor(versionNum / 10000);

    const gucsRes = await client.query<PlannerGucRow>(CATALOG_QUERIES.plannerGucs, [
      [...PLANNER_GUC_NAMES],
    ]);
    const gucMap = new Map<string, string>();
    for (const row of gucsRes.rows) {
      gucMap.set(row.name, String(row.setting));
    }

    const plannerGucs = {} as PlannerGucs;
    for (const key of PLANNER_GUC_NAMES) {
      const val = gucMap.get(key);
      if (!val || val.trim().length === 0) {
        throw new Error(`Missing required PostgreSQL planner GUC "${key}" from pg_settings.`);
      }
      plannerGucs[key as PlannerGucKey] = val;
    }

    const relsRes = await client.query<RelationRow>(CATALOG_QUERIES.relations, [targetSchemas]);
    const idxRes = await client.query<IndexRow>(CATALOG_QUERIES.indexes, [targetSchemas]);
    const extRes = await client.query<ExtStatRow>(CATALOG_QUERIES.extendedStats, [targetSchemas]);
    const attrsRes = await client.query<PgStatQueryRow>(CATALOG_QUERIES.attributes, [targetSchemas]);

    const warnings: ExtractionWarning[] = [];
    const attrsByTable = new Map<string, AttributeStats[]>();
    const exprAttrsByIndex = new Map<string, AttributeStats[]>();

    for (const row of attrsRes.rows) {
      const key = makeLookupKey(row.schemaname, row.tablename);
      const rawAttr: RawPgStatRow = {
        schemaname: row.schemaname,
        tablename: row.tablename,
        attname: row.attname,
        data_type: row.data_type,
        udt_name: row.udt_name,
        typtype: row.typtype,
        atttypmod: Number(row.atttypmod),
        ...(row.base_udt_name != null ? { base_udt_name: row.base_udt_name } : {}),
        ...(row.base_typtype != null ? { base_typtype: row.base_typtype } : {}),
        ...(row.domain_typmod !== undefined && row.domain_typmod !== null
          ? { domain_typmod: Number(row.domain_typmod) }
          : {}),
        ...(row.domain_has_check !== undefined
          ? { domain_has_check: Boolean(row.domain_has_check) }
          : {}),
        ...(row.type_schema !== undefined ? { type_schema: row.type_schema } : {}),
        ...(row.inherited !== undefined ? { inherited: Boolean(row.inherited) } : {}),
        ...(row.attgenerated !== undefined ? { attgenerated: row.attgenerated } : {}),
        ...(row.attnum !== undefined && row.attnum !== null ? { attnum: Number(row.attnum) } : {}),
        enum_labels: parsePgArrayLiteral(row.enum_labels) ?? undefined,
        null_frac: Number(row.null_frac),
        avg_width: Number(row.avg_width),
        n_distinct: Number(row.n_distinct),
        most_common_vals: parsePgArrayLiteral(row.most_common_vals),
        most_common_freqs: parsePgNumberArray(row.most_common_freqs),
        histogram_bounds: parsePgArrayLiteral(row.histogram_bounds),
        correlation:
          row.correlation === null || row.correlation === undefined ? null : Number(row.correlation),
      };
      const scrubbed = scrubAttribute(rawAttr, opts);

      const isStandardSemiStructuredOrArray =
        KNOWN_SEMI_STRUCTURED_UDTS.has(rawAttr.udt_name) || rawAttr.udt_name.startsWith('_');
      const isEnumDroppedByStrictDefault =
        rawAttr.typtype === 'e' || rawAttr.base_typtype === 'e';
      if (
        scrubbed.scrub_tier === 'tier3_dropped' &&
        !isStandardSemiStructuredOrArray &&
        !isEnumDroppedByStrictDefault
      ) {
        warnings.push({
          code: 'UNSUPPORTED_TYPE_DROPPED',
          schema: row.schemaname,
          table: row.tablename,
          detail: `Column ${row.schemaname}.${row.tablename}.${row.attname} (${row.data_type}, udt=${row.udt_name}, typtype=${row.typtype}) was downgraded to tier3_dropped (MCV/histogram omitted; null_frac/n_distinct preserved).`,
        });
      }

      if (row.relkind === 'i') {
        const list = exprAttrsByIndex.get(key) ?? [];
        list.push(scrubbed);
        exprAttrsByIndex.set(key, list);
      } else {
        const list = attrsByTable.get(key) ?? [];
        list.push(scrubbed);
        attrsByTable.set(key, list);
      }
    }

    const indexesByTable = new Map<string, IndexStats[]>();
    for (const row of idxRes.rows) {
      const tableKey = makeLookupKey(row.schemaname, row.tablename);
      const indexKey = makeLookupKey(row.schemaname, row.indexname);
      const exprAttrs = exprAttrsByIndex.get(indexKey);
      const list = indexesByTable.get(tableKey) ?? [];
      const keyCols = parsePgArrayLiteral(row.key_columns) ?? [];
      const includeCols = parsePgArrayLiteral(row.include_columns) ?? [];
      list.push({
        indexname: row.indexname,
        relpages: Number(row.relpages),
        reltuples: Number(row.reltuples),
        relallvisible: Number(row.relallvisible),
        indisunique: Boolean(row.indisunique),
        indisprimary: Boolean(row.indisprimary),
        ...(row.index_method ? { method: row.index_method } : {}),
        key_columns: keyCols,
        include_columns: includeCols,
        is_partial: Boolean(row.is_partial),
        is_expression: Boolean(row.is_expression),
        ...(exprAttrs && exprAttrs.length > 0 ? { expression_attributes: exprAttrs } : {}),
      });
      indexesByTable.set(tableKey, list);
    }

    const extStatsByTable = new Map<string, string[]>();
    for (const row of extRes.rows) {
      const key = makeLookupKey(row.schemaname, row.tablename);
      const list = extStatsByTable.get(key) ?? [];
      list.push(row.stxname);
      extStatsByTable.set(key, list);
    }

    const relations: RelationStats[] = [];

    for (const rel of relsRes.rows) {
      const key = makeLookupKey(rel.schemaname, rel.relname);
      const displayName = `${rel.schemaname}.${rel.relname}`;
      const attributes = attrsByTable.get(key) ?? [];
      const indexes = indexesByTable.get(key) ?? [];
      const extendedStatsPresent = extStatsByTable.get(key) ?? [];
      const rlsEnabled = Boolean(rel.rls_enabled);
      const rlsActive = Boolean(rel.rls_active);
      const rlsBlockedStats = rlsActive && attributes.length === 0;
      const reltuples = Number(rel.reltuples);
      const relkind =
        rel.relkind === 'r' || rel.relkind === 'p' || rel.relkind === 'm'
          ? rel.relkind
          : undefined;

      if (rlsBlockedStats) {
        warnings.push({
          code: 'MISSING_STATS_DUE_TO_RLS',
          schema: rel.schemaname,
          table: rel.relname,
          detail: `row_security_active(${displayName}) is true for the collector role and pg_stats returned 0 rows. Grant BYPASSRLS or collect with a privileged read-only role for full column statistics.`,
        });
      }

      if (extendedStatsPresent.length > 0) {
        warnings.push({
          code: 'EXTENDED_STATS_UNSUPPORTED_IN_PG18',
          schema: rel.schemaname,
          table: rel.relname,
          detail: `Extended statistics (${extendedStatsPresent.join(', ')}) exist on ${displayName} and cannot be restored via pg_restore_attribute_stats in PG 16-18; multi-column predicate confidence is downgraded.`,
        });
      }

      if (reltuples < 0) {
        warnings.push({
          code: 'ANALYZE_MISSING',
          schema: rel.schemaname,
          table: rel.relname,
          detail: `Table ${displayName} has reltuples=${reltuples} (ANALYZE has not been run yet).`,
        });
      }

      relations.push({
        schemaname: rel.schemaname,
        relname: rel.relname,
        ...(relkind ? { relkind } : {}),
        relpages: Number(rel.relpages),
        reltuples,
        relallvisible: Number(rel.relallvisible),
        rls_enabled: rlsEnabled,
        rls_blocked_stats: rlsBlockedStats,
        extended_stats_present: extendedStatsPresent,
        indexes,
        attributes,
      });
    }

    const shape: PgShapeV1 = {
      version: '1.0',
      captured_at: new Date().toISOString(),
      pg_major_version: pgMajorVersion,
      pg_server_version: versionRow.server_version,
      planner_gucs: plannerGucs,
      relations,
      warnings,
    };

    const validationErrors = validatePgShape(shape);
    if (validationErrors.length > 0) {
      throw new Error(`Collected .pgshape failed validation:\n- ${validationErrors.join('\n- ')}`);
    }

    return shape;
  } finally {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback error if transaction was already aborted or connection closed
    }
  }
}
