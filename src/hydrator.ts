import type { PgQueryClient } from './collector.js';
import type { AttributeStats, PgShapeV1, RelationStats } from './schema.js';

export interface PgNoticeMessage {
  severity?: string;
  message?: string;
}

export interface PgNoticeClient extends PgQueryClient {
  on?(event: 'notice', listener: (msg: PgNoticeMessage) => void): unknown;
  off?(event: 'notice', listener: (msg: PgNoticeMessage) => void): unknown;
  removeListener?(event: 'notice', listener: (msg: PgNoticeMessage) => void): unknown;
}

export interface HydrateOptions {
  verifyHookOrder?: boolean;
  hookCheckTable?: {
    schema: string;
    table: string;
    indexColumn: string;
  };
}

export interface HydrationReport {
  relationsRestored: number;
  indexesRestored: number;
  attributesRestored: number;
  strippedExtensions: string[];
  warnings: string[];
  ddlWarnings: string[];
  statRestoreWarnings: string[];
  skippedDrift: string[];
  hypopgHookSizeBytes: number | null;
  hookOrderVerified: boolean;
}

export interface SanitizedDdlResult {
  statements: string[];
  strippedExtensions: string[];
  strippedStatements: string[];
}

export const SUPPORTED_EXTENSIONS = new Set([
  'vector',
  'ltree',
  'intarray',
  'cube',
  'earthdistance',
  'fuzzystrmatch',
  'isn',
  'tablefunc',
  'bloom',
  'lo',
  'seg',
  'pg_trgm',
  'citext',
  'uuid-ossp',
  'pgcrypto',
  'btree_gin',
  'btree_gist',
  'hstore',
  'unaccent',
  'pg_regresql',
  'hypopg',
  'plpgsql',
]);

export const PRELOAD_EXCLUDED_EXTENSIONS = new Set([
  'timescaledb',
  'pg_cron',
  'pg_stat_statements',
  'supabase_vault',
  'pgsodium',
  'pg_net',
  'pg_graphql',
  'pgaudit',
  'pg_repack',
]);

const BTREE_SAFE_UDTS = new Set([
  'int8',
  'int4',
  'int2',
  'uuid',
  'text',
  'varchar',
  'bpchar',
  'timestamptz',
  'timestamp',
  'date',
  'numeric',
  'float4',
  'float8',
  'bool',
  'inet',
  'oid',
]);

const BOUNDED_CHAR_UDTS = new Set(['varchar', 'bpchar']);
const BOUNDED_BIT_UDTS = new Set(['bit', 'varbit']);

const DOLLAR_TAG_RE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/;

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function stripLeadingComments(sql: string): string {
  let i = 0;
  const len = sql.length;

  while (i < len) {
    while (i < len && /\s/.test(sql[i])) {
      i++;
    }
    if (i >= len) {
      break;
    }

    if (sql[i] === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') {
        i++;
      }
      continue;
    }

    if (sql[i] === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }

    break;
  }

  return sql.slice(i);
}

function stripPsqlMetaCommands(sql: string): { cleaned: string; strippedMeta: string[] } {
  const strippedMeta: string[] = [];
  const out: string[] = [];
  const len = sql.length;

  let i = 0;
  let atLineStart = true;
  let inSingle = false;
  let inEscape = false;
  let inDouble = false;
  let blockDepth = 0;
  let dollarTag: string | null = null;

  while (i < len) {
    const ch = sql[i];

    // Check for top-level psql meta-command line (\restrict, \unrestrict, \connect, \c, ...)
    if (
      atLineStart &&
      !inSingle &&
      !inEscape &&
      !inDouble &&
      blockDepth === 0 &&
      dollarTag === null
    ) {
      let j = i;
      while (j < len && (sql[j] === ' ' || sql[j] === '\t')) {
        j++;
      }
      if (j < len && sql[j] === '\\') {
        let lineEnd = j;
        while (lineEnd < len && sql[lineEnd] !== '\n') {
          lineEnd++;
        }
        const metaLine = sql.slice(j, lineEnd).replace(/\r$/, '').trim();
        if (metaLine.length > 0) {
          strippedMeta.push(metaLine);
        }
        i = lineEnd < len ? lineEnd + 1 : len;
        atLineStart = true;
        continue;
      }
    }

    if (dollarTag !== null) {
      if (ch === '$' && sql.startsWith(dollarTag, i)) {
        out.push(dollarTag);
        i += dollarTag.length;
        dollarTag = null;
        atLineStart = false;
        continue;
      }
      out.push(ch);
      atLineStart = ch === '\n';
      i++;
      continue;
    }

    if (blockDepth > 0) {
      if (ch === '/' && sql[i + 1] === '*') {
        blockDepth++;
        out.push('/*');
        i += 2;
        atLineStart = false;
        continue;
      }
      if (ch === '*' && sql[i + 1] === '/') {
        blockDepth--;
        out.push('*/');
        i += 2;
        atLineStart = false;
        continue;
      }
      out.push(ch);
      atLineStart = ch === '\n';
      i++;
      continue;
    }

    if (inEscape) {
      if (ch === '\\' && i + 1 < len) {
        out.push(ch, sql[i + 1]);
        atLineStart = sql[i + 1] === '\n';
        i += 2;
        continue;
      }
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          out.push("''");
          i += 2;
          atLineStart = false;
          continue;
        }
        inEscape = false;
      }
      out.push(ch);
      atLineStart = ch === '\n';
      i++;
      continue;
    }

    if (inSingle) {
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          out.push("''");
          i += 2;
          atLineStart = false;
          continue;
        }
        inSingle = false;
      }
      out.push(ch);
      atLineStart = ch === '\n';
      i++;
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        if (sql[i + 1] === '"') {
          out.push('""');
          i += 2;
          atLineStart = false;
          continue;
        }
        inDouble = false;
      }
      out.push(ch);
      atLineStart = ch === '\n';
      i++;
      continue;
    }

    // Normal top-level state
    if (ch === '-' && sql[i + 1] === '-') {
      let lineEnd = i + 2;
      while (lineEnd < len && sql[lineEnd] !== '\n') {
        lineEnd++;
      }
      const end = lineEnd < len ? lineEnd + 1 : len;
      out.push(sql.slice(i, end));
      i = end;
      atLineStart = true;
      continue;
    }

    if (ch === '/' && sql[i + 1] === '*') {
      blockDepth = 1;
      out.push('/*');
      i += 2;
      atLineStart = false;
      continue;
    }

    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'" && !isIdentChar(sql[i - 1])) {
      inEscape = true;
      out.push(ch, "'");
      i += 2;
      atLineStart = false;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      out.push(ch);
      i++;
      atLineStart = false;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      out.push(ch);
      i++;
      atLineStart = false;
      continue;
    }

    if (ch === '$' && !isIdentChar(sql[i - 1])) {
      const m = DOLLAR_TAG_RE.exec(sql.slice(i));
      if (m) {
        dollarTag = m[0];
        out.push(dollarTag);
        i += dollarTag.length;
        atLineStart = false;
        continue;
      }
    }

    out.push(ch);
    atLineStart = ch === '\n';
    i++;
  }

  return { cleaned: out.join(''), strippedMeta };
}

export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  const len = sql.length;

  let stmtStart = 0;
  let i = 0;

  while (i < len) {
    const ch = sql[i];

    // -- line comment
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') {
        i++;
      }
      continue;
    }

    // /* ... */ nested block comment
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }

    // E'...' escape string literal
    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'" && !isIdentChar(sql[i - 1])) {
      i += 2;
      while (i < len) {
        if (sql[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // '...' standard string literal
    if (ch === "'") {
      i++;
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // "..." double-quoted identifier
    if (ch === '"') {
      i++;
      while (i < len) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // $tag$...$tag$ dollar-quoted string/function body
    if (ch === '$' && !isIdentChar(sql[i - 1])) {
      const m = DOLLAR_TAG_RE.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const closeIdx = sql.indexOf(tag, i + tag.length);
        if (closeIdx === -1) {
          i = len;
        } else {
          i = closeIdx + tag.length;
        }
        continue;
      }
    }

    if (ch === ';') {
      const candidate = sql.slice(stmtStart, i + 1).trim();
      const core = stripLeadingComments(candidate).trim();
      if (core.length > 0 && core !== ';') {
        statements.push(candidate);
      }
      stmtStart = i + 1;
    }

    i++;
  }

  if (stmtStart < len) {
    const tail = sql.slice(stmtStart).trim();
    const core = stripLeadingComments(tail).trim();
    if (core.length > 0 && core !== ';') {
      statements.push(tail);
    }
  }

  return statements;
}

function stripTablespaceOutsideQuotes(sql: string): string {
  const out: string[] = [];
  const len = sql.length;
  let i = 0;
  let parenDepth = 0;

  while (i < len) {
    const ch = sql[i];

    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out.push(sql.slice(start, i));
      continue;
    }

    if (ch === '$' && !isIdentChar(sql[i - 1])) {
      const m = DOLLAR_TAG_RE.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const closeIdx = sql.indexOf(tag, i + tag.length);
        const end = closeIdx === -1 ? len : closeIdx + tag.length;
        out.push(sql.slice(i, end));
        i = end;
        continue;
      }
    }

    if (ch === '(') {
      parenDepth++;
      out.push(ch);
      i++;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      out.push(ch);
      i++;
      continue;
    }

    const rest = sql.slice(i);
    const tsRe =
      parenDepth === 0
        ? /^\s+(?:USING\s+INDEX\s+)?TABLESPACE\s+(?:"(?:[^"]|"")+"|[a-zA-Z_][a-zA-Z0-9_$]*)/i
        : /^\s+USING\s+INDEX\s+TABLESPACE\s+(?:"(?:[^"]|"")+"|[a-zA-Z_][a-zA-Z0-9_$]*)/i;
    const tsMatch = tsRe.exec(rest);
    if (tsMatch) {
      i += tsMatch[0].length;
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

function shouldStripStatement(core: string): boolean {
  if (/^ALTER\s+\S[\s\S]*\bOWNER\s+TO\s+(?:"(?:[^"]|"")+"|[a-zA-Z_][a-zA-Z0-9_$]*)\s*;?$/i.test(core)) {
    return true;
  }
  if (/^(?:GRANT|REVOKE)\b/i.test(core)) {
    return true;
  }
  if (/^ALTER\s+DEFAULT\s+PRIVILEGES\b/i.test(core)) {
    return true;
  }
  if (/^SET\s+(?:(?:SESSION|LOCAL)\s+)?SESSION\s+AUTHORIZATION\b/i.test(core)) {
    return true;
  }
  if (/^SET\s+(?:(?:SESSION|LOCAL)\s+)?ROLE\b/i.test(core) || /^RESET\s+ROLE\b/i.test(core)) {
    return true;
  }
  if (/^SECURITY\s+LABEL\b/i.test(core)) {
    return true;
  }
  if (
    /^CREATE\s+(?:OR\s+REPLACE\s+)?PUBLICATION\b/i.test(core) ||
    /^ALTER\s+PUBLICATION\b/i.test(core) ||
    /^CREATE\s+SUBSCRIPTION\b/i.test(core) ||
    /^ALTER\s+SUBSCRIPTION\b/i.test(core)
  ) {
    return true;
  }
  if (/^(?:CREATE|ALTER)\s+EVENT\s+TRIGGER\b/i.test(core)) {
    return true;
  }
  if (/^(?:CREATE|ALTER)\s+POLICY\b/i.test(core)) {
    return true;
  }
  if (/^SET\s+(?:(?:SESSION|LOCAL)\s+)?transaction_timeout\b/i.test(core)) {
    return true;
  }

  const defaultTablespaceMatch =
    /^SET\s+(?:(?:SESSION|LOCAL)\s+)?default_tablespace\s*(?:=|TO)\s*(.+?)\s*;?$/i.exec(core);
  if (defaultTablespaceMatch) {
    const val = defaultTablespaceMatch[1].trim();
    const isEmptyOrDefault =
      val === "''" || val.toUpperCase() === 'DEFAULT';
    if (!isEmptyOrDefault) {
      return true;
    }
  }

  return false;
}

function isNonStructuralDdl(stmt: string): boolean {
  const core = stripLeadingComments(stmt).trim();
  if (/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\b/i.test(core)) {
    return true;
  }
  if (/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:TEMP|TEMPORARY)\s+)?(?:RECURSIVE\s+)?VIEW\b/i.test(core)) {
    return true;
  }
  if (/^COMMENT\s+ON\b/i.test(core)) {
    return true;
  }
  if (/^ALTER\s+TABLE\b[\s\S]*\bADD\s+CONSTRAINT\b[\s\S]*\bFOREIGN\s+KEY\b/i.test(core)) {
    return true;
  }
  return false;
}

export function sanitizeDdlForShadow(
  ddlSql: string,
  availableExtensions?: Set<string>
): SanitizedDdlResult {
  const allowedExts = availableExtensions
    ? new Set([...availableExtensions].map((e) => e.toLowerCase()))
    : SUPPORTED_EXTENSIONS;

  const { cleaned, strippedMeta } = stripPsqlMetaCommands(ddlSql);
  const rawStatements = splitSqlStatements(cleaned);

  const statements: string[] = [];
  const strippedExtensions: string[] = [];
  const strippedExtensionSet = new Set<string>();
  const strippedStatements: string[] = [...strippedMeta];
  const createdSchemas = new Set<string>();

  for (const rawStmt of rawStatements) {
    let core = stripLeadingComments(rawStmt).trim();
    if (!core || core === ';') {
      continue;
    }

    // 1. Handle CREATE EXTENSION
    const createExtMatch =
      /^CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([a-zA-Z0-9_-]+)\b)/i.exec(core);
    if (createExtMatch) {
      const extName = (createExtMatch[1] ?? createExtMatch[2] ?? '').trim();
      const extLower = extName.toLowerCase();
      const isSupported =
        !PRELOAD_EXCLUDED_EXTENSIONS.has(extLower) && allowedExts.has(extLower);
      if (!isSupported) {
        strippedExtensions.push(extName);
        strippedExtensionSet.add(extLower);
        strippedStatements.push(core);
        continue;
      }

      // Prepend CREATE SCHEMA IF NOT EXISTS <extSchema>; when schema is non-public & non-pg_*
      const schemaMatch = /\b(?:WITH\s+)?SCHEMA\s+(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_$]*))/i.exec(
        core
      );
      if (schemaMatch) {
        const unquoted = (schemaMatch[1] ?? schemaMatch[2] ?? '').trim();
        const unquotedLower = unquoted.toLowerCase();
        if (
          unquotedLower.length > 0 &&
          unquotedLower !== 'public' &&
          unquotedLower !== 'pg_catalog' &&
          !unquotedLower.startsWith('pg_') &&
          !createdSchemas.has(unquotedLower)
        ) {
          const schemaToken = schemaMatch[1] ? quoteIdent(schemaMatch[1]) : schemaMatch[2];
          statements.push(`CREATE SCHEMA IF NOT EXISTS ${schemaToken};`);
          createdSchemas.add(unquotedLower);
        }
      }

      if (!/^CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\b/i.test(core)) {
        core = core.replace(/^CREATE\s+EXTENSION\s+/i, 'CREATE EXTENSION IF NOT EXISTS ');
      }

      statements.push(core);
      continue;
    }

    // 2. Strip COMMENT ON EXTENSION <stripped>
    const commentExtMatch =
      /^COMMENT\s+ON\s+EXTENSION\s+(?:"([^"]+)"|([a-zA-Z0-9_-]+)\b)/i.exec(core);
    if (commentExtMatch) {
      const extName = (commentExtMatch[1] ?? commentExtMatch[2] ?? '').trim();
      const extLower = extName.toLowerCase();
      if (
        strippedExtensionSet.has(extLower) ||
        PRELOAD_EXCLUDED_EXTENSIONS.has(extLower) ||
        !allowedExts.has(extLower)
      ) {
        strippedStatements.push(core);
        continue;
      }
    }

    // 3. Strip cloud/role/RLS/pub-sub/event-trigger/PG17-timeout/non-empty-tablespace statements
    if (shouldStripStatement(core)) {
      strippedStatements.push(core);
      continue;
    }

    // 4. Rewrites on kept statements
    if (/^CREATE\s+SCHEMA\b/i.test(core)) {
      core = core.replace(
        /^CREATE\s+SCHEMA\s+(?!IF\s+NOT\s+EXISTS\b)(public|"public")(?=\s|;|$)/i,
        'CREATE SCHEMA IF NOT EXISTS $1'
      );
      core = core.replace(
        /\s+AUTHORIZATION\s+(?:"(?:[^"]|"")+"|[a-zA-Z_][a-zA-Z0-9_$]*)/i,
        ''
      );
    }

    if (/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i.test(core)) {
      core = core.replace(/^(CREATE\s+(?:UNIQUE\s+)?INDEX)\s+CONCURRENTLY\b/i, '$1');
    } else if (/^DROP\s+INDEX\s+CONCURRENTLY\b/i.test(core)) {
      core = core.replace(/^(DROP\s+INDEX)\s+CONCURRENTLY\b/i, '$1');
    }

    if (
      /^CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMPORARY|TEMP|UNLOGGED)\s+)?TABLE\b/i.test(core) ||
      /^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(core) ||
      /^ALTER\s+TABLE\b/i.test(core)
    ) {
      core = stripTablespaceOutsideQuotes(core);
    }

    statements.push(core);
  }

  return { statements, strippedExtensions, strippedStatements };
}

export function formatPgArrayLiteral(values: string[]): string {
  const escaped = values.map((val) => {
    const needsQuotes =
      val.length === 0 ||
      val.toUpperCase() === 'NULL' ||
      /[,"\\{}\s]/.test(val);
    if (!needsQuotes) {
      return val;
    }
    const inner = val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${inner}"`;
  });
  return `{${escaped.join(',')}}`;
}

export function stripUnsupportedExtensions(ddlSql: string): {
  cleanedSql: string;
  stripped: string[];
} {
  const { statements, strippedExtensions } = sanitizeDdlForShadow(ddlSql);
  return {
    cleanedSql: statements.join('\n'),
    stripped: strippedExtensions,
  };
}

export interface RelationStatsTarget {
  schemaname: string;
  relname: string;
  relpages: number;
  reltuples: number;
  relallvisible: number;
  isIndex?: boolean;
}

export function buildRestoreRelationStatsSql(rel: RelationStats | RelationStatsTarget): {
  text: string;
  values: unknown[];
} {
  const relpages = Math.max(0, Math.trunc(rel.relpages));
  const reltuples = Math.max(0, rel.reltuples);
  const relallvisible = Math.min(relpages, Math.max(0, Math.trunc(rel.relallvisible)));
  const isIndex = 'isIndex' in rel && Boolean(rel.isIndex);

  if (isIndex) {
    const text = `
      SELECT pg_restore_relation_stats(
        'schemaname', $1::text,
        'relname', $2::text,
        'relpages', $3::integer,
        'reltuples', $4::real
      )
    `.trim();
    return {
      text,
      values: [rel.schemaname, rel.relname, relpages, reltuples],
    };
  }

  const text = `
    SELECT pg_restore_relation_stats(
      'schemaname', $1::text,
      'relname', $2::text,
      'relpages', $3::integer,
      'reltuples', $4::real,
      'relallvisible', $5::integer
    )
  `.trim();

  return {
    text,
    values: [rel.schemaname, rel.relname, relpages, reltuples, relallvisible],
  };
}

export function buildRestoreAttributeStatsSql(
  schema: string,
  relname: string,
  attr: AttributeStats,
  opts?: { useAttnum?: boolean }
): { text: string; values: unknown[] } {
  const pairs: string[] = [];
  const values: unknown[] = [];

  const pushArg = (name: string, value: unknown, pgCast: string): void => {
    values.push(value);
    pairs.push(`'${name}', $${values.length}::${pgCast}`);
  };

  pushArg('schemaname', schema, 'text');
  pushArg('relname', relname, 'text');

  if (opts?.useAttnum && typeof attr.attnum === 'number' && Number.isInteger(attr.attnum) && attr.attnum > 0) {
    pushArg('attnum', attr.attnum, 'smallint');
  } else {
    pushArg('attname', attr.attname, 'text');
  }

  pushArg('inherited', Boolean(attr.inherited), 'boolean');
  pushArg('null_frac', attr.null_frac, 'real');
  pushArg('avg_width', Math.max(0, Math.trunc(attr.avg_width)), 'integer');
  pushArg('n_distinct', attr.n_distinct, 'real');

  if (
    attr.most_common_vals !== null &&
    attr.most_common_vals.length > 0 &&
    attr.most_common_freqs !== null &&
    attr.most_common_freqs.length > 0
  ) {
    pushArg('most_common_vals', formatPgArrayLiteral(attr.most_common_vals), 'text');
    pushArg('most_common_freqs', attr.most_common_freqs, 'real[]');
  }

  if (attr.histogram_bounds !== null && attr.histogram_bounds.length >= 2) {
    pushArg('histogram_bounds', formatPgArrayLiteral(attr.histogram_bounds), 'text');
  }

  if (attr.correlation !== null && Number.isFinite(attr.correlation)) {
    const clampedCorr = Math.max(-1, Math.min(1, attr.correlation));
    pushArg('correlation', clampedCorr, 'real');
  }

  const text = `SELECT pg_restore_attribute_stats(\n  ${pairs.join(',\n  ')}\n)`;
  return { text, values };
}

interface ShadowRelInfo {
  relkind: string;
}

interface ShadowColInfo {
  udt_name: string;
  atttypmod: number;
  attnum: number;
  attgenerated: string;
}

function exceedsShadowTypmod(attr: AttributeStats, shadowCol: ShadowColInfo): boolean {
  const effectiveUdt =
    attr.typtype === 'd' && attr.base_udt_name ? attr.base_udt_name : attr.udt_name;

  let maxLen: number | null = null;
  if (BOUNDED_CHAR_UDTS.has(effectiveUdt) && shadowCol.atttypmod > 4) {
    maxLen = shadowCol.atttypmod - 4;
  } else if (BOUNDED_BIT_UDTS.has(effectiveUdt) && shadowCol.atttypmod > 0) {
    maxLen = shadowCol.atttypmod;
  }

  if (maxLen === null) {
    return false;
  }

  if (attr.most_common_vals) {
    for (const v of attr.most_common_vals) {
      if (v.length > maxLen) {
        return true;
      }
    }
  }
  if (attr.histogram_bounds) {
    for (const v of attr.histogram_bounds) {
      if (v.length > maxLen) {
        return true;
      }
    }
  }

  return false;
}

export async function hydrateShadow(
  client: PgNoticeClient,
  ddlSql: string,
  shape: PgShapeV1,
  opts: HydrateOptions = {}
): Promise<HydrationReport> {
  const warnings: string[] = [];
  const ddlWarnings: string[] = [];
  const statRestoreWarnings: string[] = [];
  const skippedDrift: string[] = [];

  let phase: 'ddl' | 'stats' | 'other' = 'other';

  const noticeListener = (msg: PgNoticeMessage): void => {
    const severity = (msg.severity ?? '').toUpperCase();
    if (severity === 'WARNING' || severity === 'ERROR') {
      const formatted = `${severity}: ${msg.message ?? ''}`;
      warnings.push(formatted);
      if (phase === 'ddl') {
        ddlWarnings.push(formatted);
      } else if (phase === 'stats') {
        statRestoreWarnings.push(formatted);
      }
    }
  };

  if (typeof client.on === 'function') {
    client.on('notice', noticeListener);
  }

  let relationsRestored = 0;
  let indexesRestored = 0;
  let attributesRestored = 0;
  let hypopgHookSizeBytes: number | null = null;
  let hookOrderVerified = false;

  try {
    // 1. Install extensions (pg_regresql pins schema=pg_catalog in its control file; hypopg goes in public)
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_regresql;');
    await client.query('CREATE EXTENSION IF NOT EXISTS hypopg WITH SCHEMA public;');

    // 2. Detect server version and available extensions
    let serverVersionNum = 180000;
    try {
      const verRes = await client.query<{ server_version_num: number | string }>(
        "SELECT pg_catalog.current_setting('server_version_num')::int AS server_version_num"
      );
      const parsed = Number(verRes.rows[0]?.server_version_num);
      if (Number.isFinite(parsed) && parsed > 0) {
        serverVersionNum = parsed;
      }
    } catch {
      serverVersionNum = 180000;
    }

    let availableExtensions = new Set<string>(SUPPORTED_EXTENSIONS);
    try {
      const extRes = await client.query<{ name: string }>(
        'SELECT name FROM pg_catalog.pg_available_extensions'
      );
      if (extRes.rows.length > 0) {
        availableExtensions = new Set(extRes.rows.map((r) => String(r.name).toLowerCase()));
      }
    } catch {
      availableExtensions = new Set<string>(SUPPORTED_EXTENSIONS);
    }

    // 3. Sanitize and replay DDL statement-by-statement
    const sanitized = sanitizeDdlForShadow(ddlSql, availableExtensions);
    phase = 'ddl';
    for (const stmt of sanitized.statements) {
      try {
        await client.query(stmt);
      } catch (err) {
        if (isNonStructuralDdl(stmt)) {
          const msg = err instanceof Error ? err.message : String(err);
          ddlWarnings.push(`Non-structural DDL skipped (${msg}): ${stmt.slice(0, 120)}`);
        } else {
          throw err;
        }
      }
    }

    // 4. Restore search_path immediately after pg_dump DDL replay
    phase = 'other';
    await client.query('SET search_path TO public, "$user";');

    // 5. Introspect shadow catalog for schema-drift resilience
    const shadowTables = new Map<string, ShadowRelInfo>();
    const shadowIndexes = new Map<string, ShadowRelInfo>();
    const shadowCols = new Map<string, ShadowColInfo>();
    let introspectionAvailable = false;

    try {
      const relRes = await client.query<{
        schemaname: string;
        relname: string;
        relkind: string;
      }>(`
        SELECT
          n.nspname AS schemaname,
          c.relname AS relname,
          c.relkind::text AS relkind
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p', 'm', 'i', 'I')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND n.nspname NOT LIKE 'pg_toast%'
      `);

      if (relRes.rows.length > 0) {
        introspectionAvailable = true;
        for (const row of relRes.rows) {
          const key = `${row.schemaname}.${row.relname}`;
          if (row.relkind === 'i' || row.relkind === 'I') {
            shadowIndexes.set(key, { relkind: row.relkind });
          } else {
            shadowTables.set(key, { relkind: row.relkind });
          }
        }

        const colRes = await client.query<{
          schemaname: string;
          relname: string;
          attname: string;
          attnum: number | string;
          udt_name: string;
          atttypmod: number | string;
          attgenerated: string;
        }>(`
          SELECT
            n.nspname AS schemaname,
            c.relname AS relname,
            a.attname AS attname,
            a.attnum::int AS attnum,
            t.typname AS udt_name,
            a.atttypmod::int AS atttypmod,
            COALESCE(a.attgenerated::text, '') AS attgenerated
          FROM pg_catalog.pg_attribute a
          JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
          WHERE a.attnum > 0
            AND NOT a.attisdropped
            AND c.relkind IN ('r', 'p', 'm', 'i', 'I')
            AND n.nspname NOT IN ('pg_catalog', 'information_schema')
            AND n.nspname NOT LIKE 'pg_toast%'
        `);

        for (const row of colRes.rows) {
          shadowCols.set(`${row.schemaname}.${row.relname}.${row.attname}`, {
            udt_name: String(row.udt_name),
            atttypmod: Number(row.atttypmod),
            attnum: Number(row.attnum),
            attgenerated: String(row.attgenerated ?? ''),
          });
        }
      }
    } catch {
      introspectionAvailable = false;
    }

    // 6. Restore relation, index, attribute, and PG18 expression-index stats
    phase = 'stats';
    for (const rel of shape.relations) {
      const relKey = `${rel.schemaname}.${rel.relname}`;
      if (introspectionAvailable && !shadowTables.has(relKey)) {
        skippedDrift.push(`Skipped missing table ${relKey}`);
        continue;
      }

      const shadowRelKind = shadowTables.get(relKey)?.relkind;
      const isPartitionedParent = rel.relkind === 'p' || shadowRelKind === 'p';

      if (!isPartitionedParent && rel.reltuples >= 0) {
        const relSql = buildRestoreRelationStatsSql(rel);
        await client.query(relSql.text, relSql.values);
        relationsRestored++;
      }

      for (const idx of rel.indexes) {
        const idxKey = `${rel.schemaname}.${idx.indexname}`;
        if (introspectionAvailable && !shadowIndexes.has(idxKey)) {
          skippedDrift.push(`Skipped missing index ${idxKey}`);
          continue;
        }

        const isPartitionedIdx = shadowIndexes.get(idxKey)?.relkind === 'I';
        if (!isPartitionedIdx && idx.reltuples >= 0) {
          const idxSql = buildRestoreRelationStatsSql({
            schemaname: rel.schemaname,
            relname: idx.indexname,
            relpages: idx.relpages,
            reltuples: idx.reltuples,
            relallvisible: idx.relallvisible,
            isIndex: true,
          });
          await client.query(idxSql.text, idxSql.values);
          indexesRestored++;
        }

        // 7. Expression index attributes (PG 18+ only via attnum::smallint)
        if (
          serverVersionNum >= 180000 &&
          idx.expression_attributes &&
          idx.expression_attributes.length > 0
        ) {
          for (const exprAttr of idx.expression_attributes) {
            if (typeof exprAttr.attnum === 'number' && exprAttr.attnum > 0) {
              const exprSql = buildRestoreAttributeStatsSql(
                rel.schemaname,
                idx.indexname,
                exprAttr,
                { useAttnum: true }
              );
              await client.query(exprSql.text, exprSql.values);
              attributesRestored++;
            }
          }
        }
      }

      for (const attr of rel.attributes) {
        const colKey = `${rel.schemaname}.${rel.relname}.${attr.attname}`;
        let effectiveAttr: AttributeStats = attr;

        if (introspectionAvailable && shadowCols.size > 0) {
          const shadowCol = shadowCols.get(colKey);
          if (!shadowCol) {
            skippedDrift.push(`Skipped missing column ${colKey}`);
            continue;
          }

          const udtChanged = shadowCol.udt_name !== attr.udt_name;
          const typmodShrank = !udtChanged && exceedsShadowTypmod(attr, shadowCol);
          if (udtChanged || typmodShrank) {
            skippedDrift.push(
              `Column ${colKey} drifted (${attr.udt_name}[${attr.atttypmod}] -> ${shadowCol.udt_name}[${shadowCol.atttypmod}]); restored scalar stats only`
            );
            effectiveAttr = {
              ...attr,
              most_common_vals: null,
              most_common_freqs: null,
              histogram_bounds: null,
            };
          }
        }

        const attrSql = buildRestoreAttributeStatsSql(rel.schemaname, rel.relname, effectiveAttr);
        await client.query(attrSql.text, attrSql.values);
        attributesRestored++;
      }
    }

    // 8. Smart HypoPG hook-order verification
    phase = 'other';
    if (opts.verifyHookOrder) {
      let target = opts.hookCheckTable;
      let targetReltuples = 100_000;

      if (target) {
        const matchedRel = shape.relations.find(
          (r) => r.schemaname === target!.schema && r.relname === target!.table
        );
        if (matchedRel && matchedRel.reltuples > 0) {
          targetReltuples = matchedRel.reltuples;
        }
      } else {
        const candidates = [...shape.relations]
          .filter((r) => {
            if (r.relkind === 'p' || r.reltuples <= 0) {
              return false;
            }
            if (introspectionAvailable) {
              const info = shadowTables.get(`${r.schemaname}.${r.relname}`);
              if (!info || info.relkind === 'p') {
                return false;
              }
            }
            return true;
          })
          .sort((a, b) => b.reltuples - a.reltuples);

        for (const candidate of candidates) {
          const btreeAttr = candidate.attributes.find((attr) => {
            if (attr.attgenerated === 'v') {
              return false;
            }
            const effUdt =
              attr.typtype === 'd' && attr.base_udt_name ? attr.base_udt_name : attr.udt_name;
            if (!BTREE_SAFE_UDTS.has(effUdt)) {
              return false;
            }
            if (introspectionAvailable && shadowCols.size > 0) {
              const colInfo = shadowCols.get(
                `${candidate.schemaname}.${candidate.relname}.${attr.attname}`
              );
              if (!colInfo || colInfo.attgenerated === 'v') {
                return false;
              }
            }
            return true;
          });

          if (btreeAttr) {
            target = {
              schema: candidate.schemaname,
              table: candidate.relname,
              indexColumn: btreeAttr.attname,
            };
            targetReltuples = candidate.reltuples;
            break;
          }
        }

        if (!target && candidates[0]) {
          const fallback = candidates[0];
          target = {
            schema: fallback.schemaname,
            table: fallback.relname,
            indexColumn: fallback.attributes[0]?.attname ?? 'id',
          };
          targetReltuples = fallback.reltuples;
        }
      }

      if (target) {
        const minBytes =
          targetReltuples >= 100_000
            ? 1_048_576
            : Math.max(16_384, Math.floor(targetReltuples * 8));
        const ddl = `CREATE INDEX ON ${quoteIdent(target.schema)}.${quoteIdent(target.table)} (${quoteIdent(target.indexColumn)})`;
        try {
          const created = await client.query<{ indexrelid: number | string }>(
            'SELECT indexrelid FROM public.hypopg_create_index($1::text)',
            [ddl]
          );
          const indexRelId = created.rows[0]?.indexrelid;
          if (indexRelId !== undefined && indexRelId !== null) {
            const sizeRes = await client.query<{ size_bytes: number | string }>(
              'SELECT public.hypopg_relation_size($1::oid)::bigint AS size_bytes',
              [indexRelId]
            );
            const rawSize = sizeRes.rows[0]?.size_bytes;
            if (rawSize !== undefined && rawSize !== null) {
              hypopgHookSizeBytes = Number(rawSize);
              hookOrderVerified = hypopgHookSizeBytes > minBytes;
            }
          }
        } finally {
          await client.query('SELECT public.hypopg_reset();');
        }
      }
    }

    return {
      relationsRestored,
      indexesRestored,
      attributesRestored,
      strippedExtensions: sanitized.strippedExtensions,
      warnings,
      ddlWarnings,
      statRestoreWarnings,
      skippedDrift,
      hypopgHookSizeBytes,
      hookOrderVerified,
    };
  } finally {
    if (typeof client.off === 'function') {
      client.off('notice', noticeListener);
    } else if (typeof client.removeListener === 'function') {
      client.removeListener('notice', noticeListener);
    }
  }
}
