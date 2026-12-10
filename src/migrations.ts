import type { PgQueryClient } from './collector.js';
import {
  buildRestoreRelationStatsSql,
  splitSqlStatements,
  stripUnsupportedExtensions,
} from './hydrator.js';
import type { IndexStats, PgShapeV1, RelationStats } from './schema.js';

export interface PrMigrationFile {
  path: string;
  sql: string;
}

export interface SanitizedMigration {
  ddlStatements: string[];
  droppedIndexNames: string[];
  skippedStatements: string[];
  strippedExtensions: string[];
}

export interface MigrationReplaySummary {
  replayedFiles: string[];
  addedIndexes: Array<{
    schema: string;
    table: string;
    indexName: string;
    indexDef: string;
    estimatedPages: number;
  }>;
  droppedIndexes: Array<{
    schema: string;
    table: string;
    indexName: string;
  }>;
  impactedTables: string[];
  warnings: string[];
}

export interface MigrationReplayResult {
  summary: MigrationReplaySummary;
  prShape: PgShapeV1;
}

const DEFAULT_MIGRATION_INCLUDE_PATTERNS: RegExp[] = [
  /(?:^|\/)prisma\/migrations\/.+\/migration\.sql$/i,
  /(?:^|\/)drizzle\/.+\.sql$/i,
  /(?:^|\/)supabase\/migrations\/.+\.sql$/i,
  /(?:^|\/)(?:db|sql)?\/?migrations\/.+\.sql$/i,
];

const DEFAULT_MIGRATION_EXCLUDE_PATTERNS: RegExp[] = [
  /(?:^|\/|\.)down\.sql$/i,
  /(?:^|\/)seed\.sql$/i,
];

const SAFE_DDL_START_RE =
  /^(?:CREATE|DROP|ALTER)\s+(?:UNIQUE\s+)?(?:INDEX|TABLE|TYPE|DOMAIN|SCHEMA|VIEW|MATERIALIZED\s+VIEW|EXTENSION|SEQUENCE)\b/i;

function normalizePosixPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isMigrationFile(relPath: string, customMigrationsDir?: string): boolean {
  const normalized = normalizePosixPath(relPath);
  if (!normalized.toLowerCase().endsWith('.sql')) {
    return false;
  }
  for (const excl of DEFAULT_MIGRATION_EXCLUDE_PATTERNS) {
    if (excl.test(normalized)) {
      return false;
    }
  }
  if (customMigrationsDir && customMigrationsDir.trim().length > 0) {
    const dir = normalizePosixPath(customMigrationsDir.trim()).replace(/\/+$/, '');
    if (normalized === dir || normalized.startsWith(`${dir}/`)) {
      return true;
    }
  }
  return DEFAULT_MIGRATION_INCLUDE_PATTERNS.some((re) => re.test(normalized));
}

function extractDroppedIndexNamesFromStmt(stmt: string): string[] {
  const match =
    /^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?$/i.exec(
      stmt.trim()
    );
  if (!match) return [];
  const listRaw = match[1];
  const names: string[] = [];
  for (const part of listRaw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    // Handle optional schema.name and double-quoted identifiers
    const dotParts = trimmed.split('.');
    const rawName = dotParts[dotParts.length - 1].trim();
    const unquoted = rawName.replace(/^"|"$/g, '').replace(/""/g, '"');
    if (unquoted) {
      names.push(unquoted);
    }
  }
  return names;
}

export function sanitizeMigrationSqlForShadow(sql: string): SanitizedMigration {
  const withoutMeta = sql
    .split(/\r?\n/)
    .filter((line) => !/^\s*\\/.test(line))
    .join('\n');

  const { cleanedSql, stripped: strippedExtensions } = stripUnsupportedExtensions(withoutMeta);
  const rawStmts = splitSqlStatements(cleanedSql);

  const ddlStatements: string[] = [];
  const droppedIndexNames: string[] = [];
  const skippedStatements: string[] = [];

  for (const rawStmt of rawStmts) {
    const trimmed = rawStmt.trim().replace(/;\s*$/, '').trim();
    if (!trimmed) continue;

    if (!SAFE_DDL_START_RE.test(trimmed)) {
      skippedStatements.push(trimmed);
      continue;
    }

    // Strip CONCURRENTLY (cannot run inside multi-stmt or transaction blocks)
    const normalized = trimmed
      .replace(/\bCREATE(\s+UNIQUE)?\s+INDEX\s+CONCURRENTLY\b/gi, 'CREATE$1 INDEX')
      .replace(/\bDROP\s+INDEX\s+CONCURRENTLY\b/gi, 'DROP INDEX')
      .replace(/\s+TABLESPACE\s+(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)/gi, '');

    if (/^DROP\s+INDEX\b/i.test(normalized)) {
      droppedIndexNames.push(...extractDroppedIndexNamesFromStmt(normalized));
    }

    ddlStatements.push(normalized);
  }

  return {
    ddlStatements,
    droppedIndexNames: [...new Set(droppedIndexNames)],
    skippedStatements,
    strippedExtensions,
  };
}

/**
 * Resolve dropped index names offline against baseShape.relations[].indexes so
 * repo-wide impact scans can run BEFORE Phase 1 explains base queries.
 */
export function resolveDroppedIndexTables(
  droppedIndexNames: string[],
  baseShape: PgShapeV1
): string[] {
  const droppedLower = new Set(droppedIndexNames.map((n) => n.toLowerCase()));
  const tables = new Set<string>();
  for (const rel of baseShape.relations) {
    for (const idx of rel.indexes) {
      if (droppedLower.has(idx.indexname.toLowerCase())) {
        tables.add(rel.relname);
      }
    }
  }
  return [...tables];
}

interface ShadowIndexRow {
  schemaname: string;
  tablename: string;
  indexname: string;
  indisunique: boolean;
  indisprimary: boolean;
  indexdef: string;
}

const SHADOW_INDEXES_QUERY = `
  SELECT
    n.nspname AS schemaname,
    tc.relname AS tablename,
    ic.relname AS indexname,
    i.indisunique,
    i.indisprimary,
    pg_catalog.pg_get_indexdef(i.indexrelid) AS indexdef
  FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
  JOIN pg_catalog.pg_class tc ON tc.oid = i.indrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = tc.relnamespace
  WHERE ic.relkind = 'i'
    AND n.nspname NOT LIKE 'pg_%'
    AND n.nspname <> 'information_schema'
`.trim();

function estimateNewIndexPages(rel: RelationStats, indexDef: string): number {
  const colMatch = /\(([^)]+)\)/.exec(indexDef);
  let keyWidth = 0;
  if (colMatch) {
    const cols = colMatch[1]
      .split(',')
      .map((part) =>
        part
          .replace(/"/g, '')
          .trim()
          .replace(/\s+(?:ASC|DESC|NULLS\s+FIRST|NULLS\s+LAST)$/gi, '')
          .toLowerCase()
      )
      .filter(Boolean);
    for (const col of cols) {
      const attr = rel.attributes.find((a) => a.attname.toLowerCase() === col);
      keyWidth += attr && attr.avg_width > 0 ? attr.avg_width : 8;
    }
  }
  if (keyWidth <= 0) keyWidth = 16;
  const reltuples = Math.max(1, rel.reltuples);
  return Math.max(2, Math.ceil((reltuples * (keyWidth + 16)) / (8192 * 0.9)));
}

/**
 * Replay PR migration DDL on the 0-row shadow DB, then re-hydrate parent table and index stats
 * (repairing PostgreSQL's index_build() zero-tuple overwrite) and return the updated prShape.
 */
export async function replayPrMigrationsOnShadow(
  client: PgQueryClient,
  migrationFiles: PrMigrationFile[],
  baseShape: PgShapeV1
): Promise<MigrationReplayResult> {
  const prShape: PgShapeV1 = JSON.parse(JSON.stringify(baseShape)) as PgShapeV1;
  const summary: MigrationReplaySummary = {
    replayedFiles: migrationFiles.map((m) => m.path),
    addedIndexes: [],
    droppedIndexes: [],
    impactedTables: [],
    warnings: [],
  };

  if (migrationFiles.length === 0) {
    return { summary, prShape };
  }

  // Step A: Snapshot existing indexes before DDL replay
  const beforeRes = await client.query<ShadowIndexRow>(SHADOW_INDEXES_QUERY);
  const beforeIndexKeys = new Set<string>();
  const beforeIndexMap = new Map<string, ShadowIndexRow>();
  for (const row of beforeRes.rows) {
    const key = JSON.stringify([row.schemaname, row.indexname]);
    beforeIndexKeys.add(key);
    beforeIndexMap.set(key, row);
  }

  // Step B: Execute sanitized DDL statements sequentially (error-isolated)
  for (const mig of migrationFiles) {
    const sanitized = sanitizeMigrationSqlForShadow(mig.sql);
    for (const stmt of sanitized.ddlStatements) {
      try {
        await client.query(stmt);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        summary.warnings.push(`${mig.path}: ${msg}`);
      }
    }
  }

  // Always restore search_path after migration replay
  await client.query('SET search_path TO public, "$user";');

  // Step C: Discover post-DDL indexes & re-hydrate heap + index stats
  const afterRes = await client.query<ShadowIndexRow>(SHADOW_INDEXES_QUERY);
  const afterIndexesByTable = new Map<string, ShadowIndexRow[]>();
  const afterIndexKeys = new Set<string>();
  for (const row of afterRes.rows) {
    const idxKey = JSON.stringify([row.schemaname, row.indexname]);
    afterIndexKeys.add(idxKey);
    const tblKey = JSON.stringify([row.schemaname, row.tablename]);
    const list = afterIndexesByTable.get(tblKey) ?? [];
    list.push(row);
    afterIndexesByTable.set(tblKey, list);
  }

  const impactedSet = new Set<string>();

  for (const rel of prShape.relations) {
    if (rel.relkind === 'p') {
      continue;
    }

    // 1. Re-restore parent heap stats clobbered by CREATE INDEX -> index_update_stats()
    if (rel.reltuples >= 0) {
      const heapSql = buildRestoreRelationStatsSql(rel);
      await client.query(heapSql.text, heapSql.values);
    }

    const tblKey = JSON.stringify([rel.schemaname, rel.relname]);
    const shadowIdxs = afterIndexesByTable.get(tblKey) ?? [];
    const shadowIdxByName = new Map(shadowIdxs.map((r) => [r.indexname, r]));

    // 2. Re-restore surviving base indexes and record dropped indexes
    const survivingIndexes: IndexStats[] = [];
    for (const idx of rel.indexes) {
      if (afterIndexKeys.size === 0 || shadowIdxByName.has(idx.indexname)) {
        if (idx.reltuples >= 0) {
          const idxSql = buildRestoreRelationStatsSql({
            schemaname: rel.schemaname,
            relname: idx.indexname,
            relpages: idx.relpages,
            reltuples: idx.reltuples,
            relallvisible: idx.relallvisible,
            isIndex: true,
          });
          await client.query(idxSql.text, idxSql.values);
        }
        survivingIndexes.push(idx);
      } else {
        summary.droppedIndexes.push({
          schema: rel.schemaname,
          table: rel.relname,
          indexName: idx.indexname,
        });
        impactedSet.add(rel.relname);
      }
    }

    // 3. Estimate & restore stats for newly added indexes (present after DDL, absent before)
    const survivingNames = new Set(survivingIndexes.map((i) => i.indexname));
    for (const row of shadowIdxs) {
      const idxKey = JSON.stringify([row.schemaname, row.indexname]);
      if (!beforeIndexKeys.has(idxKey) && !survivingNames.has(row.indexname)) {
        const estPages = estimateNewIndexPages(rel, row.indexdef);
        const reltuples = Math.max(0, rel.reltuples);
        const newIdxSql = buildRestoreRelationStatsSql({
          schemaname: rel.schemaname,
          relname: row.indexname,
          relpages: estPages,
          reltuples,
          relallvisible: 0,
          isIndex: true,
        });
        await client.query(newIdxSql.text, newIdxSql.values);

        survivingIndexes.push({
          indexname: row.indexname,
          relpages: estPages,
          reltuples,
          relallvisible: 0,
          indisunique: Boolean(row.indisunique),
          indisprimary: Boolean(row.indisprimary),
          indexdef: row.indexdef,
        });

        summary.addedIndexes.push({
          schema: rel.schemaname,
          table: rel.relname,
          indexName: row.indexname,
          indexDef: row.indexdef,
          estimatedPages: estPages,
        });
        impactedSet.add(rel.relname);
      }
    }

    rel.indexes = survivingIndexes;
  }

  // Also record any dropped indexes whose tables weren't in baseShape.relations
  for (const [key, row] of beforeIndexMap.entries()) {
    if (!afterIndexKeys.has(key)) {
      const alreadyRecorded = summary.droppedIndexes.some(
        (d) => d.schema === row.schemaname && d.indexName === row.indexname
      );
      if (!alreadyRecorded) {
        summary.droppedIndexes.push({
          schema: row.schemaname,
          table: row.tablename,
          indexName: row.indexname,
        });
        impactedSet.add(row.tablename);
      }
    }
  }

  summary.impactedTables = [...impactedSet];
  return { summary, prShape };
}
