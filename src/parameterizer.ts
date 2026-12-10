import {
  parse,
  type Expr,
  type From,
  type SelectFromStatement,
  type SelectStatement,
  type Statement,
} from 'pgsql-ast-parser';
import type { AttributeStats, PgShapeV1, RelationStats } from './schema.js';

export type ConfidenceBadge = 'HIGH' | 'MEDIUM' | 'LOW';

export interface ParameterBinding {
  index: number;
  pgType: string;
  table: string;
  column: string;
  hotMcvValue: string | null;
  coldValue: string | null;
  top1Freq: number;
}

export interface ParameterizedQuery {
  originalSql: string;
  pass1Sql: string;
  bindings: ParameterBinding[];
  pass2Required: boolean;
  pass2ParamTypes: string[];
  pass2Bindings: string[];
  referencedTables: string[];
  confidence: {
    badge: ConfidenceBadge;
    reasons: string[];
  };
}

interface ColumnRefInfo {
  tableAlias: string | null;
  column: string;
  wrappedInTextFn: boolean;
}

interface PendingReplacement {
  start: number;
  end: number;
  pgType: string;
  table: string;
  column: string;
  attr: AttributeStats;
}

interface PredicateInspection {
  columnsByTable: Map<string, Set<string>>;
  tier2RangeColumns: Set<string>;
  hasJsonbOperator: boolean;
  hasOpaquePattern: boolean;
}

const HOT_TENANT_FREQ_THRESHOLD = 0.05;

const COMPARISON_OPS = new Set([
  '=',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'IN',
  'NOT IN',
  'LIKE',
  'NOT LIKE',
  'ILIKE',
  'NOT ILIKE',
]);

const RANGE_OPS = new Set(['<', '<=', '>', '>=']);
const JSONB_OPS = new Set(['@>', '<@', '?', '?|', '?&', '#>>']);
const TEXT_WRAPPING_FNS = new Set(['lower', 'upper', 'btrim', 'trim', 'ltrim', 'rtrim']);

function resolvePgCastType(attr: AttributeStats, wrappedInTextFn: boolean): string {
  if (wrappedInTextFn) {
    return 'text';
  }
  const effectiveUdt =
    attr.typtype === 'd' && attr.base_udt_name ? attr.base_udt_name : attr.udt_name;
  switch (effectiveUdt) {
    case 'int8':
      return 'bigint';
    case 'int4':
      return 'integer';
    case 'int2':
      return 'smallint';
    case 'oid':
      return 'oid';
    case 'uuid':
      return 'uuid';
    case 'text':
      return 'text';
    case 'varchar':
    case 'bpchar':
      return 'varchar';
    case 'numeric':
      return 'numeric';
    case 'money':
      return 'money';
    case 'float4':
      return 'real';
    case 'float8':
      return 'double precision';
    case 'date':
      return 'date';
    case 'timestamp':
      return 'timestamp';
    case 'timestamptz':
      return 'timestamptz';
    case 'inet':
      return 'inet';
    case 'cidr':
      return 'cidr';
    case 'bytea':
      return 'bytea';
    case 'bool':
      return 'boolean';
    default:
      return attr.data_type || 'text';
  }
}

function getLocation(node: unknown): { start: number; end: number } | null {
  const loc = (node as { _location?: { start?: number; end?: number } } | null)?._location;
  if (
    loc &&
    typeof loc.start === 'number' &&
    typeof loc.end === 'number' &&
    loc.end > loc.start
  ) {
    return { start: loc.start, end: loc.end };
  }
  return null;
}

function extractColumnRef(expr: Expr | null | undefined): ColumnRefInfo | null {
  if (!expr) {
    return null;
  }
  if (expr.type === 'ref') {
    if (expr.name === '*') {
      return null;
    }
    return {
      tableAlias: expr.table?.name ? expr.table.name.toLowerCase() : null,
      column: String(expr.name).toLowerCase(),
      wrappedInTextFn: false,
    };
  }
  if (expr.type === 'cast') {
    return extractColumnRef(expr.operand);
  }
  if (expr.type === 'call' && expr.args.length === 1) {
    const fnName = expr.function.name.toLowerCase();
    const inner = extractColumnRef(expr.args[0]);
    if (inner) {
      return {
        ...inner,
        wrappedInTextFn: inner.wrappedInTextFn || TEXT_WRAPPING_FNS.has(fnName),
      };
    }
  }
  return null;
}

function isLiteralExpr(expr: Expr | null | undefined): boolean {
  if (!expr) {
    return false;
  }
  if (
    expr.type === 'string' ||
    expr.type === 'integer' ||
    expr.type === 'numeric' ||
    expr.type === 'boolean' ||
    expr.type === 'constant'
  ) {
    return true;
  }
  if (expr.type === 'unary' && (expr.op === '-' || expr.op === '+')) {
    return expr.operand.type === 'integer' || expr.operand.type === 'numeric';
  }
  if (expr.type === 'cast') {
    return isLiteralExpr(expr.operand);
  }
  return false;
}

function extractStringLiteralValue(expr: Expr): string | null {
  if (expr.type === 'string') {
    return expr.value;
  }
  if (expr.type === 'cast') {
    return extractStringLiteralValue(expr.operand);
  }
  return null;
}

function buildRelationLookup(shape: PgShapeV1): Map<string, RelationStats> {
  const map = new Map<string, RelationStats>();
  for (const rel of shape.relations) {
    map.set(rel.relname.toLowerCase(), rel);
    map.set(`${rel.schemaname.toLowerCase()}.${rel.relname.toLowerCase()}`, rel);
  }
  return map;
}

function resolveAttribute(
  colRef: ColumnRefInfo,
  aliasToTable: Map<string, string>,
  referencedTables: Set<string>,
  relLookup: Map<string, RelationStats>
): { relation: RelationStats; attr: AttributeStats } | null {
  if (colRef.tableAlias) {
    const resolvedTable = aliasToTable.get(colRef.tableAlias) ?? colRef.tableAlias;
    const rel = relLookup.get(resolvedTable);
    if (rel) {
      const attr = rel.attributes.find((a) => a.attname.toLowerCase() === colRef.column);
      if (attr) {
        return { relation: rel, attr };
      }
    }
  }

  // Unqualified column: search referenced tables
  for (const tbl of referencedTables) {
    const rel = relLookup.get(tbl);
    if (!rel) continue;
    const attr = rel.attributes.find((a) => a.attname.toLowerCase() === colRef.column);
    if (attr) {
      return { relation: rel, attr };
    }
  }

  return null;
}

function collectTablesFromSelect(
  stmt: Statement,
  aliasToTable: Map<string, string>,
  referencedTables: Set<string>,
  cteNames: Set<string>
): void {
  if (stmt.type === 'with') {
    for (const bind of stmt.bind) {
      cteNames.add(bind.alias.name.toLowerCase());
      collectTablesFromSelect(bind.statement, aliasToTable, referencedTables, cteNames);
    }
    collectTablesFromSelect(stmt.in, aliasToTable, referencedTables, cteNames);
    return;
  }

  if (stmt.type === 'with recursive') {
    cteNames.add(stmt.alias.name.toLowerCase());
    collectTablesFromSelect(stmt.bind, aliasToTable, referencedTables, cteNames);
    collectTablesFromSelect(stmt.in, aliasToTable, referencedTables, cteNames);
    return;
  }

  if (stmt.type === 'union' || stmt.type === 'union all') {
    collectTablesFromSelect(stmt.left, aliasToTable, referencedTables, cteNames);
    collectTablesFromSelect(stmt.right, aliasToTable, referencedTables, cteNames);
    return;
  }

  if (stmt.type === 'select') {
    for (const from of stmt.from ?? []) {
      collectFromItem(from, aliasToTable, referencedTables, cteNames);
    }
    return;
  }

  if (stmt.type === 'update') {
    const tbl = stmt.table.name.toLowerCase();
    if (!cteNames.has(tbl)) {
      referencedTables.add(tbl);
      aliasToTable.set(tbl, tbl);
      if (stmt.table.alias) {
        aliasToTable.set(stmt.table.alias.toLowerCase(), tbl);
      }
    }
    if (stmt.from) {
      collectFromItem(stmt.from, aliasToTable, referencedTables, cteNames);
    }
    return;
  }

  if (stmt.type === 'delete') {
    const tbl = stmt.from.name.toLowerCase();
    if (!cteNames.has(tbl)) {
      referencedTables.add(tbl);
      aliasToTable.set(tbl, tbl);
      if (stmt.from.alias) {
        aliasToTable.set(stmt.from.alias.toLowerCase(), tbl);
      }
    }
  }
}

function collectFromItem(
  from: From,
  aliasToTable: Map<string, string>,
  referencedTables: Set<string>,
  cteNames: Set<string>
): void {
  if (from.type === 'table') {
    const tbl = from.name.name.toLowerCase();
    if (!cteNames.has(tbl)) {
      referencedTables.add(tbl);
      aliasToTable.set(tbl, tbl);
      if (from.name.alias) {
        aliasToTable.set(from.name.alias.toLowerCase(), tbl);
      }
    }
  } else if (from.type === 'statement') {
    collectTablesFromSelect(from.statement, aliasToTable, referencedTables, cteNames);
  }
}

function inspectAndCollectStatement(
  stmt: Statement,
  aliasToTable: Map<string, string>,
  referencedTables: Set<string>,
  relLookup: Map<string, RelationStats>,
  replacements: PendingReplacement[],
  inspection: PredicateInspection,
  cteNames: Set<string>
): void {
  if (stmt.type === 'with') {
    for (const bind of stmt.bind) {
      const localAlias = new Map(aliasToTable);
      const localTables = new Set<string>();
      collectTablesFromSelect(bind.statement, localAlias, localTables, cteNames);
      for (const t of localTables) referencedTables.add(t);
      inspectAndCollectStatement(
        bind.statement,
        localAlias,
        localTables,
        relLookup,
        replacements,
        inspection,
        cteNames
      );
    }
    inspectAndCollectStatement(
      stmt.in,
      aliasToTable,
      referencedTables,
      relLookup,
      replacements,
      inspection,
      cteNames
    );
    return;
  }

  if (stmt.type === 'with recursive') {
    const localAlias = new Map(aliasToTable);
    const localTables = new Set<string>();
    collectTablesFromSelect(stmt.bind, localAlias, localTables, cteNames);
    for (const t of localTables) referencedTables.add(t);
    inspectAndCollectStatement(
      stmt.bind,
      localAlias,
      localTables,
      relLookup,
      replacements,
      inspection,
      cteNames
    );
    inspectAndCollectStatement(
      stmt.in,
      aliasToTable,
      referencedTables,
      relLookup,
      replacements,
      inspection,
      cteNames
    );
    return;
  }

  if (stmt.type === 'union' || stmt.type === 'union all') {
    inspectAndCollectStatement(
      stmt.left,
      aliasToTable,
      referencedTables,
      relLookup,
      replacements,
      inspection,
      cteNames
    );
    inspectAndCollectStatement(
      stmt.right,
      aliasToTable,
      referencedTables,
      relLookup,
      replacements,
      inspection,
      cteNames
    );
    return;
  }

  if (stmt.type === 'select') {
    const sel = stmt as SelectFromStatement;
    const localAlias = new Map(aliasToTable);
    const localTables = new Set<string>(referencedTables);
    for (const from of sel.from ?? []) {
      collectFromItem(from, localAlias, localTables, cteNames);
    }
    for (const t of localTables) referencedTables.add(t);

    for (const from of sel.from ?? []) {
      if (from.type === 'statement') {
        inspectAndCollectStatement(
          from.statement,
          new Map(localAlias),
          new Set<string>(),
          relLookup,
          replacements,
          inspection,
          cteNames
        );
      }
      if ('join' in from && from.join?.on) {
        walkPredicateExpr(
          from.join.on,
          localAlias,
          localTables,
          relLookup,
          replacements,
          inspection,
          cteNames
        );
      }
    }

    if (sel.where) {
      walkPredicateExpr(
        sel.where,
        localAlias,
        localTables,
        relLookup,
        replacements,
        inspection,
        cteNames
      );
    }

    if (sel.groupBy) {
      // Do not rewrite GROUP BY ordinals
    }

    // Notice: sel.orderBy and sel.limit are DELIBERATELY NOT walked (Rule 4: never rewrite LIMIT/OFFSET/ORDER BY)
    return;
  }

  if (stmt.type === 'update') {
    if (stmt.where) {
      walkPredicateExpr(
        stmt.where,
        aliasToTable,
        referencedTables,
        relLookup,
        replacements,
        inspection,
        cteNames
      );
    }
    return;
  }

  if (stmt.type === 'delete') {
    if (stmt.where) {
      walkPredicateExpr(
        stmt.where,
        aliasToTable,
        referencedTables,
        relLookup,
        replacements,
        inspection,
        cteNames
      );
    }
  }
}

function recordColumnTouch(
  inspection: PredicateInspection,
  tableName: string,
  colName: string
): void {
  let cols = inspection.columnsByTable.get(tableName);
  if (!cols) {
    cols = new Set<string>();
    inspection.columnsByTable.set(tableName, cols);
  }
  cols.add(colName);
}

function recordReplacement(
  litNode: Expr,
  resolved: { relation: RelationStats; attr: AttributeStats },
  wrappedInTextFn: boolean,
  replacements: PendingReplacement[]
): void {
  if (resolved.attr.scrub_tier !== 'tier2_synthetic') {
    return;
  }
  const loc = getLocation(litNode);
  if (!loc) {
    return;
  }
  replacements.push({
    start: loc.start,
    end: loc.end,
    pgType: resolvePgCastType(resolved.attr, wrappedInTextFn),
    table: resolved.relation.relname,
    column: resolved.attr.attname,
    attr: resolved.attr,
  });
}

function walkPredicateExpr(
  expr: Expr,
  aliasToTable: Map<string, string>,
  referencedTables: Set<string>,
  relLookup: Map<string, RelationStats>,
  replacements: PendingReplacement[],
  inspection: PredicateInspection,
  cteNames: Set<string>
): void {
  if (expr.type === 'binary') {
    if (expr.op === 'AND' || expr.op === 'OR') {
      walkPredicateExpr(
        expr.left,
        aliasToTable,
        referencedTables,
        relLookup,
        replacements,
        inspection,
        cteNames
      );
      walkPredicateExpr(
        expr.right,
        aliasToTable,
        referencedTables,
        relLookup,
        replacements,
        inspection,
        cteNames
      );
      return;
    }

    if (JSONB_OPS.has(expr.op)) {
      inspection.hasJsonbOperator = true;
      return;
    }

    if (expr.op === '~' || expr.op === '~*' || expr.op === '!~' || expr.op === '!~*') {
      inspection.hasOpaquePattern = true;
    }

    if (COMPARISON_OPS.has(expr.op)) {
      const leftCol = extractColumnRef(expr.left);
      const rightCol = extractColumnRef(expr.right);

      if (leftCol) {
        const resolved = resolveAttribute(leftCol, aliasToTable, referencedTables, relLookup);
        if (resolved) {
          recordColumnTouch(inspection, resolved.relation.relname, resolved.attr.attname);
          if (RANGE_OPS.has(expr.op) && resolved.attr.scrub_tier === 'tier2_synthetic') {
            inspection.tier2RangeColumns.add(`${resolved.relation.relname}.${resolved.attr.attname}`);
          }
          if (expr.op === 'LIKE' || expr.op === 'ILIKE' || expr.op === 'NOT LIKE' || expr.op === 'NOT ILIKE') {
            const pat = extractStringLiteralValue(expr.right);
            if (pat && pat.startsWith('%')) {
              inspection.hasOpaquePattern = true;
            }
          }
          if ((expr.op === 'IN' || expr.op === 'NOT IN') && expr.right.type === 'list') {
            for (const item of expr.right.expressions) {
              if (isLiteralExpr(item)) {
                recordReplacement(item, resolved, leftCol.wrappedInTextFn, replacements);
              }
            }
            return;
          }
          if (isLiteralExpr(expr.right)) {
            recordReplacement(expr.right, resolved, leftCol.wrappedInTextFn, replacements);
            return;
          }
        }
      }

      if (rightCol) {
        const resolved = resolveAttribute(rightCol, aliasToTable, referencedTables, relLookup);
        if (resolved) {
          recordColumnTouch(inspection, resolved.relation.relname, resolved.attr.attname);
          if (RANGE_OPS.has(expr.op) && resolved.attr.scrub_tier === 'tier2_synthetic') {
            inspection.tier2RangeColumns.add(`${resolved.relation.relname}.${resolved.attr.attname}`);
          }
          if (isLiteralExpr(expr.left)) {
            recordReplacement(expr.left, resolved, rightCol.wrappedInTextFn, replacements);
            return;
          }
        }
      }
    }

    // Recurse into subqueries on either side (e.g., IN (SELECT ...))
    walkPredicateExpr(
      expr.left,
      aliasToTable,
      referencedTables,
      relLookup,
      replacements,
      inspection,
      cteNames
    );
    walkPredicateExpr(
      expr.right,
      aliasToTable,
      referencedTables,
      relLookup,
      replacements,
      inspection,
      cteNames
    );
    return;
  }

  if (expr.type === 'ternary' && (expr.op === 'BETWEEN' || expr.op === 'NOT BETWEEN')) {
    const colRef = extractColumnRef(expr.value);
    if (colRef) {
      const resolved = resolveAttribute(colRef, aliasToTable, referencedTables, relLookup);
      if (resolved) {
        recordColumnTouch(inspection, resolved.relation.relname, resolved.attr.attname);
        if (resolved.attr.scrub_tier === 'tier2_synthetic') {
          inspection.tier2RangeColumns.add(`${resolved.relation.relname}.${resolved.attr.attname}`);
        }
        if (isLiteralExpr(expr.lo)) {
          recordReplacement(expr.lo, resolved, colRef.wrappedInTextFn, replacements);
        }
        if (isLiteralExpr(expr.hi)) {
          recordReplacement(expr.hi, resolved, colRef.wrappedInTextFn, replacements);
        }
      }
    }
    return;
  }

  if (expr.type === 'member' && (expr.op === '->' || expr.op === '->>')) {
    inspection.hasJsonbOperator = true;
    return;
  }

  if (expr.type === 'unary') {
    walkPredicateExpr(
      expr.operand,
      aliasToTable,
      referencedTables,
      relLookup,
      replacements,
      inspection,
      cteNames
    );
    return;
  }

  if (
    expr.type === 'select' ||
    expr.type === 'union' ||
    expr.type === 'union all' ||
    expr.type === 'with' ||
    expr.type === 'with recursive'
  ) {
    inspectAndCollectStatement(
      expr as SelectStatement,
      new Map(aliasToTable),
      new Set<string>(referencedTables),
      relLookup,
      replacements,
      inspection,
      cteNames
    );
    return;
  }

  if (expr.type === 'call') {
    for (const arg of expr.args) {
      if (
        arg.type === 'select' ||
        arg.type === 'union' ||
        arg.type === 'with' ||
        arg.type === 'member'
      ) {
        walkPredicateExpr(
          arg,
          aliasToTable,
          referencedTables,
          relLookup,
          replacements,
          inspection,
          cteNames
        );
      }
    }
  }
}

function evaluateConfidence(
  sql: string,
  referencedTables: string[],
  shape: PgShapeV1,
  inspection: PredicateInspection
): { badge: ConfidenceBadge; reasons: string[] } {
  const relLookup = buildRelationLookup(shape);
  const lowReasons: string[] = [];
  const mediumReasons: string[] = [];

  for (const tbl of referencedTables) {
    const rel = relLookup.get(tbl.toLowerCase());
    if (!rel) continue;
    if (rel.rls_blocked_stats) {
      lowReasons.push(`RLS blocks pg_stats on "${rel.relname}" (0 attribute stats available).`);
    }
    if (rel.reltuples < 0) {
      lowReasons.push(`Table "${rel.relname}" has not been analyzed (reltuples < 0).`);
    }
    if (rel.extended_stats_present.length > 0) {
      const touched = inspection.columnsByTable.get(rel.relname);
      if (touched && touched.size >= 2) {
        mediumReasons.push(
          `Extended statistics (${rel.extended_stats_present.join(', ')}) on "${rel.relname}" are unsupported in PG 16-18 and cover >=2 predicate columns.`
        );
      }
    }
  }

  if (inspection.hasJsonbOperator || /@>|<@|->>|->|\?\||\?&/.test(sql)) {
    lowReasons.push('Query uses JSONB containment/path operators with opaque selectivity.');
  }

  if (inspection.hasOpaquePattern || /\b(?:i?like)\s+'%/i.test(sql)) {
    lowReasons.push('Query uses leading-wildcard LIKE/ILIKE or regex with opaque selectivity.');
  }

  for (const col of inspection.tier2RangeColumns) {
    mediumReasons.push(`Range predicate on Tier-2 synthetic column "${col}" uses synthetic histogram spacing.`);
  }

  if (lowReasons.length > 0) {
    return { badge: 'LOW', reasons: [...lowReasons, ...mediumReasons] };
  }
  if (mediumReasons.length > 0) {
    return { badge: 'MEDIUM', reasons: mediumReasons };
  }
  return { badge: 'HIGH', reasons: [] };
}

export function computeConfidence(
  sql: string,
  referencedTables: string[],
  shape: PgShapeV1
): { badge: ConfidenceBadge; reasons: string[] } {
  const relLookup = buildRelationLookup(shape);
  const aliasToTable = new Map<string, string>();
  const refs = new Set<string>(referencedTables.map((t) => t.toLowerCase()));
  for (const t of refs) {
    aliasToTable.set(t, t);
  }
  const cteNames = new Set<string>();
  const replacements: PendingReplacement[] = [];
  const inspection: PredicateInspection = {
    columnsByTable: new Map(),
    tier2RangeColumns: new Set(),
    hasJsonbOperator: false,
    hasOpaquePattern: false,
  };

  try {
    const statements = parse(sql, { locationTracking: true });
    for (const stmt of statements) {
      collectTablesFromSelect(stmt, aliasToTable, refs, cteNames);
      inspectAndCollectStatement(stmt, aliasToTable, refs, relLookup, replacements, inspection, cteNames);
    }
  } catch {
    // Fall back to regex + table metadata checks below
  }

  return evaluateConfidence(sql, [...refs], shape, inspection);
}

export function parameterizeQuery(sql: string, shape: PgShapeV1): ParameterizedQuery {
  const relLookup = buildRelationLookup(shape);
  const aliasToTable = new Map<string, string>();
  const referencedTables = new Set<string>();
  const cteNames = new Set<string>();
  const replacements: PendingReplacement[] = [];
  const inspection: PredicateInspection = {
    columnsByTable: new Map(),
    tier2RangeColumns: new Set(),
    hasJsonbOperator: false,
    hasOpaquePattern: false,
  };

  let parseFailed = false;
  try {
    const statements = parse(sql, { locationTracking: true });
    for (const stmt of statements) {
      collectTablesFromSelect(stmt, aliasToTable, referencedTables, cteNames);
      inspectAndCollectStatement(
        stmt,
        aliasToTable,
        referencedTables,
        relLookup,
        replacements,
        inspection,
        cteNames
      );
    }
  } catch {
    parseFailed = true;
  }

  // Deduplicate and drop overlapping spans, sorted left-to-right
  const sorted = [...replacements].sort((a, b) => a.start - b.start || b.end - a.end);
  const nonOverlapping: PendingReplacement[] = [];
  let lastEnd = -1;
  for (const rep of sorted) {
    if (rep.start >= lastEnd) {
      nonOverlapping.push(rep);
      lastEnd = rep.end;
    }
  }

  const bindings: ParameterBinding[] = nonOverlapping.map((rep, idx) => ({
    index: idx + 1,
    pgType: rep.pgType,
    table: rep.table,
    column: rep.column,
    hotMcvValue: rep.attr.mcv_token_map_hint.hot_top1,
    coldValue: rep.attr.mcv_token_map_hint.cold_synthetic,
    top1Freq: rep.attr.mcv_token_map_hint.top1_freq,
  }));

  // Apply replacements right-to-left so earlier offsets stay exact
  let pass1Sql = sql;
  for (let i = nonOverlapping.length - 1; i >= 0; i--) {
    const rep = nonOverlapping[i];
    const paramToken = `$${i + 1}::${rep.pgType}`;
    pass1Sql = `${pass1Sql.slice(0, rep.start)}${paramToken}${pass1Sql.slice(rep.end)}`;
  }

  const pass2Required = bindings.some(
    (b) => b.top1Freq >= HOT_TENANT_FREQ_THRESHOLD && b.hotMcvValue !== null
  );
  const pass2ParamTypes = bindings.map((b) => b.pgType);
  const pass2Bindings = bindings.map((b) => {
    if (b.top1Freq >= HOT_TENANT_FREQ_THRESHOLD && b.hotMcvValue !== null) {
      return b.hotMcvValue;
    }
    return b.coldValue ?? b.hotMcvValue ?? '0';
  });

  const confidence = evaluateConfidence(sql, [...referencedTables], shape, inspection);
  if (parseFailed) {
    confidence.badge = 'LOW';
    confidence.reasons.push('AST parser could not parse query; falling back to verbatim SQL.');
  }

  return {
    originalSql: sql,
    pass1Sql,
    bindings,
    pass2Required,
    pass2ParamTypes,
    pass2Bindings,
    referencedTables: [...referencedTables],
    confidence,
  };
}
