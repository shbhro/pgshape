import {
  parse,
  type Expr,
  type From,
  type SelectFromStatement,
  type Statement,
} from 'pgsql-ast-parser';
import type { PgQueryClient } from './collector.js';
import {
  verifyHypoPgFix,
  type ExplainOptions,
  type HypoPgFixResult,
} from './explainer.js';
import { formatSqlIdent } from './extractor.js';
import type { PgShapeV1, RelationStats } from './schema.js';

export interface IndexCandidate {
  schema: string;
  table: string;
  columns: string[];
  ddl: string;
  hypopgDdl: string;
  rationale: string;
}

export interface VerifiedIndexSuggestion {
  candidate: IndexCandidate;
  result: HypoPgFixResult;
}

interface TableColumnNeeds {
  relation: RelationStats;
  eqCols: string[];
  rangeCols: string[];
  orderCols: Array<{ col: string; desc: boolean }>;
}

const EQ_OPS = new Set(['=', 'IN']);
const RANGE_OPS = new Set(['<', '<=', '>', '>=']);

function buildRelLookup(shape: PgShapeV1): Map<string, RelationStats> {
  const map = new Map<string, RelationStats>();
  for (const rel of shape.relations) {
    map.set(rel.relname.toLowerCase(), rel);
    map.set(`${rel.schemaname.toLowerCase()}.${rel.relname.toLowerCase()}`, rel);
  }
  return map;
}

function parseLeadingIndexCols(indexdef?: string): string[] {
  if (!indexdef) return [];
  const match = /\(([^)]+)\)/.exec(indexdef);
  if (!match) return [];
  return match[1]
    .split(',')
    .map((part) => part.replace(/"/g, '').trim().toLowerCase().replace(/\s+/g, ' '))
    .filter(Boolean);
}

function isAlreadyCoveredByIndex(rel: RelationStats, candidateCols: string[]): boolean {
  const normalizedCand = candidateCols.map((c) =>
    c.replace(/"/g, '').trim().toLowerCase().replace(/\s+/g, ' ')
  );
  const candBare = normalizedCand.map((c) => c.replace(/\s+(?:asc|desc)$/, ''));

  for (const idx of rel.indexes) {
    const existing =
      idx.key_columns && idx.key_columns.length > 0
        ? idx.key_columns.map((c) => c.replace(/"/g, '').trim().toLowerCase().replace(/\s+/g, ' '))
        : parseLeadingIndexCols(idx.indexdef);
    if (existing.length < normalizedCand.length) continue;
    let matches = true;
    for (let i = 0; i < normalizedCand.length; i++) {
      const existingBare = existing[i].replace(/\s+(?:asc|desc)$/, '');
      if (existing[i] !== normalizedCand[i] && existingBare !== candBare[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

function resolveRef(
  expr: Expr | null | undefined,
  aliasToTable: Map<string, string>,
  referencedTables: Set<string>,
  relLookup: Map<string, RelationStats>
): { relation: RelationStats; col: string } | null {
  if (!expr) return null;
  if (expr.type === 'cast') {
    return resolveRef(expr.operand, aliasToTable, referencedTables, relLookup);
  }
  if (expr.type !== 'ref' || expr.name === '*') {
    return null;
  }
  const colLower = String(expr.name).toLowerCase();
  if (expr.table?.name) {
    const tbl = aliasToTable.get(expr.table.name.toLowerCase()) ?? expr.table.name.toLowerCase();
    const rel = relLookup.get(tbl);
    const attr = rel?.attributes.find((a) => a.attname.toLowerCase() === colLower);
    if (rel && attr) {
      return { relation: rel, col: attr.attname };
    }
  }
  for (const tbl of referencedTables) {
    const rel = relLookup.get(tbl);
    const attr = rel?.attributes.find((a) => a.attname.toLowerCase() === colLower);
    if (rel && attr) {
      return { relation: rel, col: attr.attname };
    }
  }
  return null;
}

function ensureNeeds(map: Map<string, TableColumnNeeds>, rel: RelationStats): TableColumnNeeds {
  const key = `${rel.schemaname}.${rel.relname}`;
  let entry = map.get(key);
  if (!entry) {
    entry = { relation: rel, eqCols: [], rangeCols: [], orderCols: [] };
    map.set(key, entry);
  }
  return entry;
}

function addUnique(arr: string[], val: string): void {
  if (!arr.includes(val)) arr.push(val);
}

function collectPredicateNeeds(
  expr: Expr,
  aliasToTable: Map<string, string>,
  referencedTables: Set<string>,
  relLookup: Map<string, RelationStats>,
  needsMap: Map<string, TableColumnNeeds>
): void {
  if (expr.type === 'binary') {
    if (expr.op === 'AND' || expr.op === 'OR') {
      collectPredicateNeeds(expr.left, aliasToTable, referencedTables, relLookup, needsMap);
      collectPredicateNeeds(expr.right, aliasToTable, referencedTables, relLookup, needsMap);
      return;
    }

    const leftRef = resolveRef(expr.left, aliasToTable, referencedTables, relLookup);
    const rightRef = resolveRef(expr.right, aliasToTable, referencedTables, relLookup);

    if (leftRef && !rightRef) {
      const needs = ensureNeeds(needsMap, leftRef.relation);
      if (EQ_OPS.has(expr.op)) addUnique(needs.eqCols, leftRef.col);
      else if (RANGE_OPS.has(expr.op)) addUnique(needs.rangeCols, leftRef.col);
      return;
    }

    if (rightRef && !leftRef) {
      const needs = ensureNeeds(needsMap, rightRef.relation);
      if (EQ_OPS.has(expr.op)) addUnique(needs.eqCols, rightRef.col);
      else if (RANGE_OPS.has(expr.op)) addUnique(needs.rangeCols, rightRef.col);
      return;
    }
  } else if (expr.type === 'ternary' && expr.op === 'BETWEEN') {
    const ref = resolveRef(expr.value, aliasToTable, referencedTables, relLookup);
    if (ref) {
      const needs = ensureNeeds(needsMap, ref.relation);
      addUnique(needs.rangeCols, ref.col);
    }
  } else if (expr.type === 'unary') {
    collectPredicateNeeds(expr.operand, aliasToTable, referencedTables, relLookup, needsMap);
  }
}

function collectFromTables(
  froms: From[] | null | undefined,
  aliasToTable: Map<string, string>,
  referencedTables: Set<string>
): void {
  for (const f of froms ?? []) {
    if (f.type === 'table') {
      const tbl = f.name.name.toLowerCase();
      referencedTables.add(tbl);
      aliasToTable.set(tbl, tbl);
      if (f.name.alias) aliasToTable.set(f.name.alias.toLowerCase(), tbl);
    }
  }
}

function collectStatementNeeds(
  stmt: Statement,
  relLookup: Map<string, RelationStats>,
  needsMap: Map<string, TableColumnNeeds>
): void {
  if (stmt.type === 'with') {
    for (const bind of stmt.bind) {
      collectStatementNeeds(bind.statement, relLookup, needsMap);
    }
    collectStatementNeeds(stmt.in, relLookup, needsMap);
    return;
  }
  if (stmt.type === 'union' || stmt.type === 'union all') {
    collectStatementNeeds(stmt.left, relLookup, needsMap);
    collectStatementNeeds(stmt.right, relLookup, needsMap);
    return;
  }
  if (stmt.type === 'select') {
    const sel = stmt as SelectFromStatement;
    const aliasToTable = new Map<string, string>();
    const referencedTables = new Set<string>();
    collectFromTables(sel.from, aliasToTable, referencedTables);

    if (sel.where) {
      collectPredicateNeeds(sel.where, aliasToTable, referencedTables, relLookup, needsMap);
    }

    for (const ob of sel.orderBy ?? []) {
      const ref = resolveRef(ob.by, aliasToTable, referencedTables, relLookup);
      if (ref) {
        const needs = ensureNeeds(needsMap, ref.relation);
        const desc = ob.order?.toUpperCase() === 'DESC';
        if (!needs.orderCols.some((o) => o.col === ref.col)) {
          needs.orderCols.push({ col: ref.col, desc });
        }
      }
    }
    return;
  }

  if (stmt.type === 'update') {
    const aliasToTable = new Map<string, string>();
    const referencedTables = new Set<string>();
    const tbl = stmt.table.name.toLowerCase();
    referencedTables.add(tbl);
    aliasToTable.set(tbl, tbl);
    if (stmt.table.alias) {
      aliasToTable.set(stmt.table.alias.toLowerCase(), tbl);
    }
    if (stmt.from) {
      collectFromTables([stmt.from], aliasToTable, referencedTables);
    }
    if (stmt.where) {
      collectPredicateNeeds(stmt.where, aliasToTable, referencedTables, relLookup, needsMap);
    }
    return;
  }

  if (stmt.type === 'delete') {
    const aliasToTable = new Map<string, string>();
    const referencedTables = new Set<string>();
    const tbl = stmt.from.name.toLowerCase();
    referencedTables.add(tbl);
    aliasToTable.set(tbl, tbl);
    if (stmt.from.alias) {
      aliasToTable.set(stmt.from.alias.toLowerCase(), tbl);
    }
    if (stmt.where) {
      collectPredicateNeeds(stmt.where, aliasToTable, referencedTables, relLookup, needsMap);
    }
  }
}

function formatIndexColumnSpec(spec: string): string {
  const dirMatch = /^(.*?)\s+(ASC|DESC)$/i.exec(spec.trim());
  if (dirMatch) {
    const colName = dirMatch[1].replace(/^"|"$/g, '');
    return `${formatSqlIdent(colName)} ${dirMatch[2].toUpperCase()}`;
  }
  return formatSqlIdent(spec.trim().replace(/^"|"$/g, ''));
}

function makeCandidate(
  rel: RelationStats,
  columns: string[],
  rationale: string
): IndexCandidate {
  const safeRel = rel.relname.toLowerCase().replace(/[^a-z0-9_]/g, '');
  const safeSlug = columns
    .map((c) => c.toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, ''))
    .join('_');
  const idxName = `idx_pgshape_${safeRel}_${safeSlug}`.slice(0, 63);
  const targetTable = `${formatSqlIdent(rel.schemaname)}.${formatSqlIdent(rel.relname)}`;
  const colList = columns.map(formatIndexColumnSpec).join(', ');
  return {
    schema: rel.schemaname,
    table: rel.relname,
    columns,
    ddl: `CREATE INDEX CONCURRENTLY ${idxName} ON ${targetTable} (${colList})`,
    hypopgDdl: `CREATE INDEX ON ${targetTable} (${colList})`,
    rationale,
  };
}

/**
 * Synthesize ranked 1-2 column B-tree index candidates following the Equality -> Range/Sort rule.
 */
export function synthesizeIndexCandidates(
  sql: string,
  shape: PgShapeV1,
  maxCandidates = 6
): IndexCandidate[] {
  const relLookup = buildRelLookup(shape);
  const needsMap = new Map<string, TableColumnNeeds>();

  try {
    const stmts = parse(sql);
    for (const stmt of stmts) {
      collectStatementNeeds(stmt, relLookup, needsMap);
    }
  } catch {
    return [];
  }

  const candidates: IndexCandidate[] = [];
  const seenDdls = new Set<string>();

  const pushCandidate = (rel: RelationStats, cols: string[], rationale: string): void => {
    if (cols.length === 0 || cols.length > 2) return;
    if (isAlreadyCoveredByIndex(rel, cols)) return;
    const cand = makeCandidate(rel, cols, rationale);
    if (seenDdls.has(cand.hypopgDdl)) return;
    seenDdls.add(cand.hypopgDdl);
    candidates.push(cand);
  };

  // Prioritize larger tables first
  const orderedNeeds = [...needsMap.values()].sort(
    (a, b) => b.relation.reltuples - a.relation.reltuples
  );

  for (const needs of orderedNeeds) {
    const { relation, eqCols, rangeCols, orderCols } = needs;

    // 1. Composite (equality, orderBy [DESC]) — highest leverage for paginated SaaS feeds
    for (const eq of eqCols) {
      for (const ob of orderCols) {
        if (ob.col === eq) continue;
        const obSpec = ob.desc ? `${ob.col} DESC` : ob.col;
        pushCandidate(relation, [eq, obSpec], `Composite equality + ORDER BY on ${relation.relname}`);
      }
    }

    // 2. Composite (equality, range)
    for (const eq of eqCols) {
      for (const rng of rangeCols) {
        if (rng === eq) continue;
        pushCandidate(relation, [eq, rng], `Composite equality + range on ${relation.relname}`);
      }
    }

    // 3. Composite (equality1, equality2)
    if (eqCols.length >= 2) {
      pushCandidate(
        relation,
        [eqCols[0], eqCols[1]],
        `Composite multi-equality filter on ${relation.relname}`
      );
    }

    // 4. Single equality column
    for (const eq of eqCols) {
      pushCandidate(relation, [eq], `Single-column equality filter on ${relation.relname}.${eq}`);
    }

    // 5. Single range or ORDER BY column
    for (const rng of rangeCols) {
      const obMatch = orderCols.find((o) => o.col === rng);
      const spec = obMatch?.desc ? `${rng} DESC` : rng;
      pushCandidate(relation, [spec], `Single-column range/sort on ${relation.relname}.${rng}`);
    }
    for (const ob of orderCols) {
      const spec = ob.desc ? `${ob.col} DESC` : ob.col;
      pushCandidate(relation, [spec], `Single-column ORDER BY on ${relation.relname}.${ob.col}`);
    }
  }

  return candidates.slice(0, maxCandidates);
}

/**
 * Evaluate synthesized B-tree candidates via HypoPG on the 0-row shadow database
 * and return the mathematically verified winner (>= 25% cost drop).
 */
export async function findBestVerifiedIndex(
  client: PgQueryClient,
  sql: string,
  shape: PgShapeV1,
  opts: ExplainOptions & { maxCandidates?: number; minCostReductionPct?: number } = {}
): Promise<VerifiedIndexSuggestion | null> {
  const maxCandidates = opts.maxCandidates ?? 6;
  const minCostReductionPct = opts.minCostReductionPct ?? 25;
  const candidates = synthesizeIndexCandidates(sql, shape, maxCandidates);

  let best: VerifiedIndexSuggestion | null = null;

  for (const candidate of candidates) {
    try {
      const result = await verifyHypoPgFix(client, sql, candidate.hypopgDdl, shape, opts);
      if (!result.indexUsed || result.costReductionPct < minCostReductionPct) {
        continue;
      }

      if (!best) {
        best = { candidate, result };
      } else {
        const curCost = Math.max(0.01, result.after.totalCost);
        const bestCost = Math.max(0.01, best.result.after.totalCost);
        const substantiallyCheaper = curCost < bestCost * 0.8;
        const comparableButSimpler =
          curCost <= bestCost * 1.25 && candidate.columns.length < best.candidate.columns.length;
        if (substantiallyCheaper || comparableButSimpler) {
          best = { candidate, result };
        }
      }
    } catch {
      // Skip unsupported index expressions cleanly
    }
  }

  return best;
}
