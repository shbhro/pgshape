import { createHash } from 'node:crypto';
import ts from 'typescript';
import type { AttributeStats, PgShapeV1, RelationStats } from './schema.js';

export type SqlSourceKind = 'raw_sql' | 'prisma' | 'drizzle';

export interface ExtractedQuery {
  id: string;
  file: string;
  line: number;
  sourceKind: SqlSourceKind;
  sql: string;
  rawSnippet: string;
  resolvable: boolean;
  unresolvableReason?: string;
  enclosingSymbol?: string | null;
  primaryTable?: string | null;
  occurrenceIndex?: number;
}

const PG_RESERVED_KEYWORDS = new Set([
  'user',
  'order',
  'group',
  'table',
  'select',
  'limit',
  'offset',
  'check',
  'default',
  'end',
  'all',
  'any',
  'in',
  'like',
  'desc',
  'asc',
  'values',
  'grant',
  'window',
  'where',
  'from',
  'join',
  'on',
  'as',
  'case',
  'when',
  'then',
  'else',
  'and',
  'or',
  'not',
  'null',
  'true',
  'false',
  'primary',
  'foreign',
  'references',
  'constraint',
  'create',
  'drop',
  'alter',
  'index',
  'union',
  'distinct',
  'having',
  'into',
  'to',
  'using',
  'with',
  'returning',
  'do',
  'column',
  'cast',
  'both',
  'leading',
  'trailing',
  'current_user',
  'session_user',
]);

/**
 * Quote a PostgreSQL identifier when it contains uppercase/special characters or is a reserved keyword.
 */
export function formatSqlIdent(ident: string): string {
  if (/^[a-z_][a-z0-9_]*$/.test(ident) && !PG_RESERVED_KEYWORDS.has(ident)) {
    return ident;
  }
  return `"${ident.replace(/"/g, '""')}"`;
}

const PRISMA_READ_METHODS = new Set([
  'findMany',
  'findFirst',
  'findUnique',
  'findFirstOrThrow',
  'findUniqueOrThrow',
  'count',
  'aggregate',
]);

const PRISMA_WRITE_METHODS = new Set([
  'updateMany',
  'deleteMany',
  'update',
  'delete',
]);

const SINGLE_ROW_PRISMA_METHODS = new Set([
  'findFirst',
  'findUnique',
  'findFirstOrThrow',
  'findUniqueOrThrow',
]);

const DRIZZLE_BINARY_OPS: Record<string, string> = {
  eq: '=',
  ne: '!=',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  like: 'LIKE',
  ilike: 'ILIKE',
};

const FAST_TRIAGE_RE =
  /\b(?:SELECT|WITH|UPDATE|DELETE|findMany|findFirst|findUnique|findFirstOrThrow|findUniqueOrThrow|count|aggregate|updateMany|deleteMany)\b|\$queryRaw|\$executeRaw|\.(?:from|select|update|delete)\s*\(|\.query\./i;

function camelToSnake(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

function stableQueryId(file: string, sourceKind: SqlSourceKind, key: string): string {
  const normalized = key.replace(/\s+/g, ' ').trim().toLowerCase();
  const digest = createHash('sha256').update(`${file}|${sourceKind}|${normalized}`).digest('hex');
  return `${sourceKind}:${digest.slice(0, 12)}`;
}

function findRelation(rawName: string, shape?: PgShapeV1): RelationStats | undefined {
  if (!shape) return undefined;
  // 1. Exact case-sensitive match
  const exact = shape.relations.find((r) => r.relname === rawName);
  if (exact) return exact;

  // 2. Case-insensitive exact match (e.g. prisma.orderItem -> "OrderItem", prisma.user -> "User")
  const lower = rawName.toLowerCase();
  const ciExact = shape.relations.find((r) => r.relname.toLowerCase() === lower);
  if (ciExact) return ciExact;

  // 3. Snake-case exact match
  const snake = camelToSnake(rawName);
  const snakeExact = shape.relations.find((r) => r.relname.toLowerCase() === snake);
  if (snakeExact) return snakeExact;

  // 4. Plural forms
  const pluralCandidates = new Set<string>([
    `${snake}s`,
    `${snake}es`,
    snake.endsWith('y') ? `${snake.slice(0, -1)}ies` : `${snake}s`,
    `${lower}s`,
  ]);
  return shape.relations.find((r) => pluralCandidates.has(r.relname.toLowerCase()));
}

function resolveTableName(rawName: string, shape?: PgShapeV1): string {
  const rel = findRelation(rawName, shape);
  if (rel) return rel.relname;
  return camelToSnake(rawName);
}

function findAttribute(
  tableName: string,
  rawCol: string,
  shape?: PgShapeV1
): AttributeStats | undefined {
  const rel = findRelation(tableName, shape);
  if (!rel) return undefined;

  // 1. Exact case-sensitive match
  const exact = rel.attributes.find((a) => a.attname === rawCol);
  if (exact) return exact;

  // 2. Case-insensitive exact match
  const lower = rawCol.toLowerCase();
  const ciExact = rel.attributes.find((a) => a.attname.toLowerCase() === lower);
  if (ciExact) return ciExact;

  // 3. Snake-case match
  const snake = camelToSnake(rawCol);
  return rel.attributes.find((a) => a.attname.toLowerCase() === snake);
}

function resolveColumnName(tableName: string, rawCol: string, shape?: PgShapeV1): string {
  const attr = findAttribute(tableName, rawCol, shape);
  return attr ? attr.attname : camelToSnake(rawCol);
}

function pickSafeSelfAssignColumn(tableName: string, shape?: PgShapeV1): string {
  const rel = findRelation(tableName, shape);
  if (rel) {
    const nonGen = rel.attributes.find((a) => a.attgenerated !== 's');
    if (nonGen) return nonGen.attname;
  }
  return 'id';
}

function escapeSqlString(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

function placeholderForColumn(tableName: string, rawCol: string, shape?: PgShapeV1): string {
  const attr = findAttribute(tableName, rawCol, shape);
  if (!attr) return `'__placeholder__'`;
  switch (attr.udt_name) {
    case 'int2':
    case 'int4':
    case 'int8':
      return '42';
    case 'numeric':
    case 'float4':
    case 'float8':
      return '100.0';
    case 'bool':
      return 'true';
    case 'uuid':
      return `'00000000-0000-0000-0000-000000000042'::uuid`;
    case 'inet':
    case 'cidr':
      return `'192.0.2.42'::inet`;
    case 'date':
      return `DATE '2026-11-25'`;
    case 'timestamp':
    case 'timestamptz':
      return `TIMESTAMPTZ '2026-11-25 00:00:00Z'`;
    default:
      if (attr.typtype === 'e' && attr.most_common_vals?.[0]) {
        return escapeSqlString(attr.most_common_vals[0]);
      }
      return `'__placeholder__'`;
  }
}

function literalExprToSql(
  expr: ts.Expression,
  tableName: string,
  rawCol: string,
  shape?: PgShapeV1
): string | null {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    const attr = findAttribute(tableName, rawCol, shape);
    if (attr?.udt_name === 'uuid') {
      return `${escapeSqlString(expr.text)}::uuid`;
    }
    if (attr?.udt_name === 'inet' || attr?.udt_name === 'cidr') {
      return `${escapeSqlString(expr.text)}::${attr.udt_name}`;
    }
    if (attr?.udt_name === 'timestamptz' || attr?.udt_name === 'timestamp') {
      return `TIMESTAMPTZ ${escapeSqlString(expr.text)}`;
    }
    return escapeSqlString(expr.text);
  }
  if (ts.isNumericLiteral(expr)) {
    return expr.text;
  }
  if (
    ts.isPrefixUnaryExpression(expr) &&
    expr.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(expr.operand)
  ) {
    return `-${expr.operand.text}`;
  }
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return 'true';
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return 'false';
  if (expr.kind === ts.SyntaxKind.NullKeyword) return 'NULL';
  if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
    return placeholderForColumn(tableName, rawCol, shape);
  }
  if (ts.isNewExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'Date') {
    const arg = expr.arguments?.[0];
    if (arg && ts.isStringLiteral(arg)) {
      return `TIMESTAMPTZ ${escapeSqlString(arg.text)}`;
    }
    return `TIMESTAMPTZ '2026-11-25 00:00:00Z'`;
  }
  return null;
}

function getPropName(prop: ts.PropertyName): string | null {
  if (ts.isIdentifier(prop) || ts.isStringLiteral(prop) || ts.isNumericLiteral(prop)) {
    return prop.text;
  }
  return null;
}

function getLineNumber(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getEnclosingSymbol(node: ts.Node, sf: ts.SourceFile): string | null {
  let cur: ts.Node | undefined = node.parent;
  let fallbackSymbol: string | null = null;

  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name) {
      return cur.name.text;
    }
    if (ts.isMethodDeclaration(cur)) {
      const methodName = getPropName(cur.name) ?? cur.name.getText(sf);
      if (
        cur.parent &&
        (ts.isClassDeclaration(cur.parent) || ts.isClassExpression(cur.parent)) &&
        cur.parent.name
      ) {
        return `${cur.parent.name.text}.${methodName}`;
      }
      return methodName;
    }
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      const fnParent = cur.parent;
      if (fnParent) {
        if (ts.isVariableDeclaration(fnParent) && ts.isIdentifier(fnParent.name)) {
          return fnParent.name.text;
        }
        if (ts.isPropertyAssignment(fnParent)) {
          const propName = getPropName(fnParent.name);
          if (propName) return propName;
        }
        if (ts.isPropertyDeclaration(fnParent)) {
          const propName = getPropName(fnParent.name) ?? fnParent.name.getText(sf);
          if (
            fnParent.parent &&
            (ts.isClassDeclaration(fnParent.parent) || ts.isClassExpression(fnParent.parent)) &&
            fnParent.parent.name
          ) {
            return `${fnParent.parent.name.text}.${propName}`;
          }
          return propName;
        }
      }
    }
    if (fallbackSymbol === null) {
      if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) {
        fallbackSymbol = cur.name.text;
      } else if (ts.isPropertyAssignment(cur)) {
        const propName = getPropName(cur.name);
        if (propName) fallbackSymbol = propName;
      }
    }
    cur = cur.parent;
  }

  return fallbackSymbol;
}

function unquoteSqlIdent(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

function extractPrimaryTableFromSql(sql: string): string | null {
  const identPat = `(?:"(?:[^"]|"")+"|[a-zA-Z_][a-zA-Z0-9_$]*)`;
  const targetPat = `(?:ONLY\\s+)?(?:${identPat}\\s*\\.\\s*)?(${identPat})`;

  const deleteMatch = new RegExp(`\\bDELETE\\s+FROM\\s+${targetPat}`, 'i').exec(sql);
  if (deleteMatch?.[1]) return unquoteSqlIdent(deleteMatch[1]);

  const updateMatch = new RegExp(`^\\s*(?:WITH[\\s\\S]+?\\)\\s*)?UPDATE\\s+${targetPat}`, 'i').exec(
    sql
  );
  if (updateMatch?.[1]) return unquoteSqlIdent(updateMatch[1]);

  const fromMatch = new RegExp(`\\bFROM\\s+${targetPat}`, 'i').exec(sql);
  if (fromMatch?.[1]) return unquoteSqlIdent(fromMatch[1]);

  return null;
}

function extractSqlNameComment(leadingText: string): string | null {
  let match: RegExpExecArray | null;
  let lastSymbol: string | null = null;
  const re = /--\s*name:\s*([^\r\n]+)/gi;
  while ((match = re.exec(leadingText)) !== null) {
    const token = match[1].trim().split(/\s+/)[0];
    if (token) lastSymbol = token;
  }
  return lastSymbol;
}

function assignOccurrenceIndices(queries: ExtractedQuery[]): ExtractedQuery[] {
  const counts = new Map<string, number>();
  for (const q of queries) {
    const key = `${q.file}|${q.enclosingSymbol ?? '__top_level__'}`;
    const idx = counts.get(key) ?? 0;
    q.occurrenceIndex = idx;
    counts.set(key, idx + 1);
  }
  return queries;
}

/**
 * Extract DML/query statements (SELECT / WITH / UPDATE / DELETE) from raw .sql content.
 */
export function extractFromRawSql(file: string, content: string): ExtractedQuery[] {
  const results: ExtractedQuery[] = [];
  // Strip -- line comments and /* ... */ block comments while preserving exact offsets & line count
  const stripped = content
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/--[^\n]*/g, (m) => ' '.repeat(m.length));

  const chunks: Array<{ sql: string; startOffset: number; endOffset: number }> = [];
  let start = 0;
  let inSingleQuote = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === "'" && stripped[i - 1] !== '\\') {
      inSingleQuote = !inSingleQuote;
    } else if (ch === ';' && !inSingleQuote) {
      chunks.push({ sql: stripped.slice(start, i).trim(), startOffset: start, endOffset: i });
      start = i + 1;
    }
  }
  const tail = stripped.slice(start).trim();
  if (tail.length > 0) {
    chunks.push({ sql: tail, startOffset: start, endOffset: stripped.length });
  }

  for (const chunk of chunks) {
    if (!chunk.sql) continue;
    if (!/^(?:SELECT|WITH|UPDATE|DELETE)\b/i.test(chunk.sql)) {
      continue;
    }
    const strippedSlice = stripped.slice(chunk.startOffset, chunk.endOffset);
    const leadingWsLen = strippedSlice.length - strippedSlice.trimStart().length;
    const sqlStartOffset = chunk.startOffset + leadingWsLen;
    const leadingOriginal = content.slice(chunk.startOffset, sqlStartOffset);
    const enclosingSymbol = extractSqlNameComment(leadingOriginal);
    const line = content.slice(0, sqlStartOffset).split('\n').length;

    results.push({
      id: stableQueryId(file, 'raw_sql', chunk.sql),
      file,
      line,
      sourceKind: 'raw_sql',
      sql: chunk.sql,
      rawSnippet: chunk.sql,
      resolvable: true,
      enclosingSymbol,
      primaryTable: extractPrimaryTableFromSql(chunk.sql),
    });
  }

  return assignOccurrenceIndices(results);
}

function parsePrismaWhere(
  node: ts.Expression,
  tableName: string,
  shape?: PgShapeV1
): { clauses: string[]; resolvable: boolean } {
  if (!ts.isObjectLiteralExpression(node)) {
    return { clauses: [], resolvable: false };
  }

  const clauses: string[] = [];

  for (const prop of node.properties) {
    if (ts.isSpreadAssignment(prop)) {
      return { clauses: [], resolvable: false };
    }

    if (ts.isShorthandPropertyAssignment(prop)) {
      const rawCol = prop.name.text;
      const col = resolveColumnName(tableName, rawCol, shape);
      const val = placeholderForColumn(tableName, rawCol, shape);
      clauses.push(`${formatSqlIdent(col)} = ${val}`);
      continue;
    }

    if (!ts.isPropertyAssignment(prop)) {
      return { clauses: [], resolvable: false };
    }

    const key = getPropName(prop.name);
    if (!key) {
      return { clauses: [], resolvable: false };
    }

    if ((key === 'AND' || key === 'OR') && ts.isArrayLiteralExpression(prop.initializer)) {
      const subParts: string[] = [];
      for (const elem of prop.initializer.elements) {
        const sub = parsePrismaWhere(elem, tableName, shape);
        if (!sub.resolvable) return { clauses: [], resolvable: false };
        if (sub.clauses.length > 0) {
          subParts.push(`(${sub.clauses.join(' AND ')})`);
        }
      }
      if (subParts.length > 0) {
        clauses.push(`(${subParts.join(` ${key} `)})`);
      }
      continue;
    }

    const col = resolveColumnName(tableName, key, shape);
    const colSql = formatSqlIdent(col);
    const init = prop.initializer;

    if (ts.isObjectLiteralExpression(init)) {
      // Operator object: { gt, gte, lt, lte, equals, not, in, notIn, contains, startsWith, endsWith }
      for (const opProp of init.properties) {
        if (!ts.isPropertyAssignment(opProp)) {
          return { clauses: [], resolvable: false };
        }
        const opKey = getPropName(opProp.name);
        if (!opKey) return { clauses: [], resolvable: false };

        if ((opKey === 'in' || opKey === 'notIn') && ts.isArrayLiteralExpression(opProp.initializer)) {
          const items: string[] = [];
          for (const el of opProp.initializer.elements) {
            const lit = literalExprToSql(el, tableName, key, shape);
            if (!lit) return { clauses: [], resolvable: false };
            items.push(lit);
          }
          if (items.length > 0) {
            clauses.push(`${colSql} ${opKey === 'in' ? 'IN' : 'NOT IN'} (${items.join(', ')})`);
          }
          continue;
        }

        const valSql = literalExprToSql(opProp.initializer, tableName, key, shape);
        if (!valSql) return { clauses: [], resolvable: false };

        switch (opKey) {
          case 'equals':
            clauses.push(valSql === 'NULL' ? `${colSql} IS NULL` : `${colSql} = ${valSql}`);
            break;
          case 'not':
            clauses.push(valSql === 'NULL' ? `${colSql} IS NOT NULL` : `${colSql} != ${valSql}`);
            break;
          case 'gt':
            clauses.push(`${colSql} > ${valSql}`);
            break;
          case 'gte':
            clauses.push(`${colSql} >= ${valSql}`);
            break;
          case 'lt':
            clauses.push(`${colSql} < ${valSql}`);
            break;
          case 'lte':
            clauses.push(`${colSql} <= ${valSql}`);
            break;
          case 'contains':
            clauses.push(`${colSql} LIKE ${escapeSqlString(`%${valSql.replace(/^'|'$/g, '')}%`)}`);
            break;
          case 'startsWith':
            clauses.push(`${colSql} LIKE ${escapeSqlString(`${valSql.replace(/^'|'$/g, '')}%`)}`);
            break;
          case 'endsWith':
            clauses.push(`${colSql} LIKE ${escapeSqlString(`%${valSql.replace(/^'|'$/g, '')}`)}`);
            break;
          default:
            return { clauses: [], resolvable: false };
        }
      }
      continue;
    }

    const valSql = literalExprToSql(init, tableName, key, shape);
    if (!valSql) {
      return { clauses: [], resolvable: false };
    }
    clauses.push(valSql === 'NULL' ? `${colSql} IS NULL` : `${colSql} = ${valSql}`);
  }

  return { clauses, resolvable: true };
}

function parsePrismaOrderBy(
  node: ts.Expression,
  tableName: string,
  shape?: PgShapeV1
): string[] {
  const parts: string[] = [];
  const objs: ts.ObjectLiteralExpression[] = [];

  if (ts.isObjectLiteralExpression(node)) {
    objs.push(node);
  } else if (ts.isArrayLiteralExpression(node)) {
    for (const el of node.elements) {
      if (ts.isObjectLiteralExpression(el)) objs.push(el);
    }
  }

  for (const obj of objs) {
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = getPropName(prop.name);
      if (!key) continue;
      const col = resolveColumnName(tableName, key, shape);
      const dir =
        ts.isStringLiteral(prop.initializer) && prop.initializer.text.toLowerCase() === 'desc'
          ? 'DESC'
          : 'ASC';
      parts.push(`${formatSqlIdent(col)} ${dir}`);
    }
  }

  return parts;
}

function parseWriteSetObject(
  node: ts.Expression,
  tableName: string,
  shape?: PgShapeV1
): string[] | null {
  if (!ts.isObjectLiteralExpression(node)) return null;
  const assignments: string[] = [];

  for (const prop of node.properties) {
    if (ts.isSpreadAssignment(prop)) return null;
    if (ts.isShorthandPropertyAssignment(prop)) {
      const rawCol = prop.name.text;
      const col = resolveColumnName(tableName, rawCol, shape);
      const val = placeholderForColumn(tableName, rawCol, shape);
      assignments.push(`${formatSqlIdent(col)} = ${val}`);
      continue;
    }
    if (!ts.isPropertyAssignment(prop)) return null;
    const key = getPropName(prop.name);
    if (!key) return null;
    const col = resolveColumnName(tableName, key, shape);
    const val = literalExprToSql(prop.initializer, tableName, key, shape);
    if (!val) return null;
    assignments.push(`${formatSqlIdent(col)} = ${val}`);
  }

  return assignments.length > 0 ? assignments : null;
}

function parseIntegerExpr(expr: ts.Expression): number | null {
  if (ts.isNumericLiteral(expr)) {
    const n = Number(expr.text);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

/**
 * Extract Prisma Client queries from TypeScript/JavaScript source via TS compiler AST.
 */
export function extractFromPrisma(
  file: string,
  content: string,
  shape?: PgShapeV1
): ExtractedQuery[] {
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const results: ExtractedQuery[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const methodName = node.expression.name.text;
      const target = node.expression.expression;
      const isRead = PRISMA_READ_METHODS.has(methodName);
      const isWrite = PRISMA_WRITE_METHODS.has(methodName);

      if ((isRead || isWrite) && ts.isPropertyAccessExpression(target)) {
        const modelName = target.name.text;
        const receiver = target.expression.getText(sf).toLowerCase();

        // Guard: never double-extract Drizzle relational queries (`db.query.<tbl>.findMany`)
        if (receiver.endsWith('.query')) {
          ts.forEachChild(node, visit);
          return;
        }

        if (
          receiver.includes('prisma') ||
          receiver === 'tx' ||
          receiver === 'db' ||
          receiver.endsWith('.prisma')
        ) {
          const tableName = resolveTableName(modelName, shape);
          const line = getLineNumber(sf, node);
          const rawSnippet = node.getText(sf);
          const enclosingSymbol = getEnclosingSymbol(node, sf);
          const arg0 = node.arguments[0];

          let whereClauses: string[] = [];
          let orderByClauses: string[] = [];
          let selectCols: string[] = [];
          let dataExpr: ts.Expression | null = null;
          let limit: number | null = SINGLE_ROW_PRISMA_METHODS.has(methodName) ? 1 : null;
          let offset: number | null = null;
          let resolvable = true;

          if (arg0) {
            if (!ts.isObjectLiteralExpression(arg0)) {
              resolvable = false;
            } else {
              for (const prop of arg0.properties) {
                if (ts.isSpreadAssignment(prop)) {
                  resolvable = false;
                  break;
                }
                if (!ts.isPropertyAssignment(prop)) continue;
                const propKey = getPropName(prop.name);
                if (!propKey) continue;

                if (propKey === 'where') {
                  const parsed = parsePrismaWhere(prop.initializer, tableName, shape);
                  if (!parsed.resolvable) {
                    resolvable = false;
                    break;
                  }
                  whereClauses = parsed.clauses;
                } else if (propKey === 'data') {
                  dataExpr = prop.initializer;
                } else if (propKey === 'orderBy') {
                  orderByClauses = parsePrismaOrderBy(prop.initializer, tableName, shape);
                } else if (propKey === 'take') {
                  limit = parseIntegerExpr(prop.initializer) ?? limit;
                } else if (propKey === 'skip') {
                  offset = parseIntegerExpr(prop.initializer);
                } else if (propKey === 'select' && ts.isObjectLiteralExpression(prop.initializer)) {
                  for (const selProp of prop.initializer.properties) {
                    if (
                      ts.isPropertyAssignment(selProp) &&
                      selProp.initializer.kind === ts.SyntaxKind.TrueKeyword
                    ) {
                      const colKey = getPropName(selProp.name);
                      if (colKey) {
                        selectCols.push(formatSqlIdent(resolveColumnName(tableName, colKey, shape)));
                      }
                    }
                  }
                }
              }
            }
          }

          if (!resolvable) {
            results.push({
              id: stableQueryId(file, 'prisma', `${tableName}:${methodName}:${line}`),
              file,
              line,
              sourceKind: 'prisma',
              sql: '',
              rawSnippet,
              resolvable: false,
              unresolvableReason: 'UNRESOLVABLE_DYNAMIC',
              enclosingSymbol,
              primaryTable: tableName,
            });
          } else if (methodName === 'delete' || methodName === 'deleteMany') {
            const parts = [`DELETE FROM ${formatSqlIdent(tableName)}`];
            if (whereClauses.length > 0) parts.push(`WHERE ${whereClauses.join(' AND ')}`);
            const sql = parts.join(' ');
            results.push({
              id: stableQueryId(file, 'prisma', sql),
              file,
              line,
              sourceKind: 'prisma',
              sql,
              rawSnippet,
              resolvable: true,
              enclosingSymbol,
              primaryTable: tableName,
            });
          } else if (methodName === 'update' || methodName === 'updateMany') {
            let setClauses = dataExpr ? parseWriteSetObject(dataExpr, tableName, shape) : null;
            if (!setClauses) {
              const safeCol = formatSqlIdent(pickSafeSelfAssignColumn(tableName, shape));
              setClauses = [`${safeCol} = ${safeCol}`];
            }
            const parts = [`UPDATE ${formatSqlIdent(tableName)} SET ${setClauses.join(', ')}`];
            if (whereClauses.length > 0) parts.push(`WHERE ${whereClauses.join(' AND ')}`);
            const sql = parts.join(' ');
            results.push({
              id: stableQueryId(file, 'prisma', sql),
              file,
              line,
              sourceKind: 'prisma',
              sql,
              rawSnippet,
              resolvable: true,
              enclosingSymbol,
              primaryTable: tableName,
            });
          } else {
            const projection =
              methodName === 'count'
                ? 'count(*)'
                : selectCols.length > 0
                  ? selectCols.join(', ')
                  : '*';
            const parts = [`SELECT ${projection} FROM ${formatSqlIdent(tableName)}`];
            if (whereClauses.length > 0) parts.push(`WHERE ${whereClauses.join(' AND ')}`);
            if (orderByClauses.length > 0) parts.push(`ORDER BY ${orderByClauses.join(', ')}`);
            if (limit !== null) parts.push(`LIMIT ${limit}`);
            if (offset !== null) parts.push(`OFFSET ${offset}`);
            const sql = parts.join(' ');
            results.push({
              id: stableQueryId(file, 'prisma', sql),
              file,
              line,
              sourceKind: 'prisma',
              sql,
              rawSnippet,
              resolvable: true,
              enclosingSymbol,
              primaryTable: tableName,
            });
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return assignOccurrenceIndices(results);
}

interface DrizzlePredContext {
  callbackTableParam?: string;
  opsParam?: string;
  allowedJoinTables: Set<string>;
  isJoinOn: boolean;
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function unwrapDrizzleCallback(expr: ts.Expression): {
  expr: ts.Expression | null;
  callbackTableParam?: string;
  opsParam?: string;
} {
  const unwrapped = unwrapParens(expr);
  if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
    const p0 = unwrapped.parameters[0];
    const p1 = unwrapped.parameters[1];
    const callbackTableParam = p0 && ts.isIdentifier(p0.name) ? p0.name.text : undefined;
    const opsParam = p1 && ts.isIdentifier(p1.name) ? p1.name.text : undefined;

    if (ts.isBlock(unwrapped.body)) {
      for (const stmt of unwrapped.body.statements) {
        if (ts.isReturnStatement(stmt) && stmt.expression) {
          return { expr: unwrapParens(stmt.expression), callbackTableParam, opsParam };
        }
      }
      return { expr: null, callbackTableParam, opsParam };
    }
    return { expr: unwrapParens(unwrapped.body), callbackTableParam, opsParam };
  }

  return { expr: unwrapped };
}

function extractDrizzleColRef(
  expr: ts.Expression,
  defaultTable: string,
  shape?: PgShapeV1,
  ctx?: DrizzlePredContext
): { table: string; col: string } | null {
  const unwrapped = unwrapParens(expr);
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const recvText = unwrapped.expression.getText();
    if (ctx?.callbackTableParam && recvText === ctx.callbackTableParam) {
      return {
        table: defaultTable,
        col: resolveColumnName(defaultTable, unwrapped.name.text, shape),
      };
    }
    const tbl = resolveTableName(recvText, shape);
    const col = resolveColumnName(tbl, unwrapped.name.text, shape);
    return { table: tbl, col };
  }
  if (ts.isIdentifier(unwrapped)) {
    return { table: defaultTable, col: resolveColumnName(defaultTable, unwrapped.text, shape) };
  }
  return null;
}

function resolveDrizzleOpName(expr: ts.CallExpression, ctx?: DrizzlePredContext): string | null {
  if (ts.isIdentifier(expr.expression)) {
    return expr.expression.text;
  }
  if (
    ts.isPropertyAccessExpression(expr.expression) &&
    ctx?.opsParam &&
    expr.expression.expression.getText() === ctx.opsParam
  ) {
    return expr.expression.name.text;
  }
  return null;
}

function parseDrizzlePredicate(
  expr: ts.Expression,
  defaultTable: string,
  shape?: PgShapeV1,
  ctx: DrizzlePredContext = { allowedJoinTables: new Set([defaultTable]), isJoinOn: false }
): { sql: string; resolvable: boolean } {
  const unwrapped = unwrapParens(expr);
  if (!ts.isCallExpression(unwrapped)) {
    return { sql: '', resolvable: false };
  }

  const fn = resolveDrizzleOpName(unwrapped, ctx);
  if (!fn) {
    return { sql: '', resolvable: false };
  }

  if (fn === 'and' || fn === 'or') {
    const parts: string[] = [];
    for (const arg of unwrapped.arguments) {
      const sub = parseDrizzlePredicate(arg, defaultTable, shape, ctx);
      if (!sub.resolvable) return { sql: '', resolvable: false };
      if (sub.sql) parts.push(sub.sql);
    }
    const joiner = fn === 'and' ? ' AND ' : ' OR ';
    const combined = parts.join(joiner);
    return { sql: fn === 'or' && parts.length > 1 ? `(${combined})` : combined, resolvable: true };
  }

  if (fn in DRIZZLE_BINARY_OPS && unwrapped.arguments.length >= 2) {
    const ref = extractDrizzleColRef(unwrapped.arguments[0], defaultTable, shape, ctx);
    if (!ref) return { sql: '', resolvable: false };
    const right = unwrapParens(unwrapped.arguments[1]);

    let isColRef = false;
    if (ts.isPropertyAccessExpression(right)) {
      const rightRecv = right.expression.getText();
      if (ctx.isJoinOn) {
        isColRef = true;
      } else if (ctx.callbackTableParam && rightRecv === ctx.callbackTableParam) {
        isColRef = true;
      } else {
        const resolvedRightTable = resolveTableName(rightRecv, shape);
        if (
          ctx.allowedJoinTables.has(rightRecv) ||
          ctx.allowedJoinTables.has(resolvedRightTable)
        ) {
          isColRef = true;
        }
      }
    }

    if (isColRef) {
      const rightRef = extractDrizzleColRef(right, defaultTable, shape, ctx);
      if (rightRef) {
        return {
          sql: `${formatSqlIdent(ref.table)}.${formatSqlIdent(ref.col)} ${DRIZZLE_BINARY_OPS[fn]} ${formatSqlIdent(rightRef.table)}.${formatSqlIdent(rightRef.col)}`,
          resolvable: true,
        };
      }
    }

    const val = literalExprToSql(right, ref.table, ref.col, shape);
    if (!val) return { sql: '', resolvable: false };
    return { sql: `${formatSqlIdent(ref.col)} ${DRIZZLE_BINARY_OPS[fn]} ${val}`, resolvable: true };
  }

  if ((fn === 'inArray' || fn === 'notInArray') && unwrapped.arguments.length >= 2) {
    const ref = extractDrizzleColRef(unwrapped.arguments[0], defaultTable, shape, ctx);
    const arrArg = unwrapParens(unwrapped.arguments[1]);
    if (!ref || !ts.isArrayLiteralExpression(arrArg) || arrArg.elements.length === 0) {
      return { sql: '', resolvable: false };
    }
    const vals: string[] = [];
    for (const el of arrArg.elements) {
      const v = literalExprToSql(el, ref.table, ref.col, shape);
      if (!v) return { sql: '', resolvable: false };
      vals.push(v);
    }
    return {
      sql: `${formatSqlIdent(ref.col)} ${fn === 'inArray' ? 'IN' : 'NOT IN'} (${vals.join(', ')})`,
      resolvable: true,
    };
  }

  if ((fn === 'isNull' || fn === 'isNotNull') && unwrapped.arguments.length >= 1) {
    const ref = extractDrizzleColRef(unwrapped.arguments[0], defaultTable, shape, ctx);
    if (!ref) return { sql: '', resolvable: false };
    return {
      sql: `${formatSqlIdent(ref.col)} ${fn === 'isNull' ? 'IS NULL' : 'IS NOT NULL'}`,
      resolvable: true,
    };
  }

  return { sql: '', resolvable: false };
}

function parseDrizzleOrderItem(
  expr: ts.Expression,
  defaultTable: string,
  shape?: PgShapeV1,
  ctx?: DrizzlePredContext
): string | null {
  const unwrapped = unwrapParens(expr);
  if (ts.isCallExpression(unwrapped)) {
    const fn = resolveDrizzleOpName(unwrapped, ctx);
    if (fn && (fn.toLowerCase() === 'desc' || fn.toLowerCase() === 'asc')) {
      const dir = fn.toLowerCase() === 'desc' ? 'DESC' : 'ASC';
      const ref = unwrapped.arguments[0]
        ? extractDrizzleColRef(unwrapped.arguments[0], defaultTable, shape, ctx)
        : null;
      return ref ? `${formatSqlIdent(ref.col)} ${dir}` : null;
    }
  }
  const ref = extractDrizzleColRef(unwrapped, defaultTable, shape, ctx);
  return ref ? `${formatSqlIdent(ref.col)} ASC` : null;
}

interface ChainStep {
  method: string;
  args: readonly ts.Expression[];
}

interface UnwoundChain {
  rootReceiver: string;
  steps: ChainStep[];
}

function unwindMethodChain(call: ts.CallExpression, sf: ts.SourceFile): UnwoundChain {
  const steps: ChainStep[] = [];
  let cur: ts.Expression = call;
  while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    steps.unshift({ method: cur.expression.name.text, args: cur.arguments });
    cur = cur.expression.expression;
  }
  return { rootReceiver: cur.getText(sf), steps };
}

function isDbLikeReceiver(recv: string): boolean {
  const lower = recv.toLowerCase();
  return (
    lower === 'db' ||
    lower === 'tx' ||
    lower === 'conn' ||
    lower === 'drizzle' ||
    lower.endsWith('.db') ||
    lower.endsWith('.tx')
  );
}

/**
 * Extract Drizzle ORM query chains and relational queries from TypeScript/JavaScript source via TS compiler AST.
 */
export function extractFromDrizzle(
  file: string,
  content: string,
  shape?: PgShapeV1
): ExtractedQuery[] {
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const results: ExtractedQuery[] = [];
  const visitedOuterCalls = new Set<ts.Node>();

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && !visitedOuterCalls.has(node)) {
      // 1. Drizzle Relational Queries API: `<recv>.query.<tableKey>.<findMany|findFirst>(...)`
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === 'findMany' || node.expression.name.text === 'findFirst') &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        ts.isPropertyAccessExpression(node.expression.expression.expression) &&
        node.expression.expression.expression.name.text === 'query'
      ) {
        visitedOuterCalls.add(node);
        const methodName = node.expression.name.text;
        const tableKey = node.expression.expression.name.text;
        const tableName = resolveTableName(tableKey, shape);
        const line = getLineNumber(sf, node);
        const rawSnippet = node.getText(sf);
        const enclosingSymbol = getEnclosingSymbol(node, sf);
        const defaultLimit = methodName === 'findFirst' ? 1 : null;
        const arg0 = node.arguments[0];

        if (!arg0) {
          const sql = `SELECT * FROM ${formatSqlIdent(tableName)}${defaultLimit ? ' LIMIT 1' : ''}`;
          results.push({
            id: stableQueryId(file, 'drizzle', sql),
            file,
            line,
            sourceKind: 'drizzle',
            sql,
            rawSnippet,
            resolvable: true,
            enclosingSymbol,
            primaryTable: tableName,
          });
          ts.forEachChild(node, visit);
          return;
        }

        let whereSql = '';
        const orderByParts: string[] = [];
        const selectCols: string[] = [];
        let limit: number | null = defaultLimit;
        let offset: number | null = null;
        let resolvable = true;

        if (!ts.isObjectLiteralExpression(arg0)) {
          resolvable = false;
        } else {
          for (const prop of arg0.properties) {
            if (ts.isSpreadAssignment(prop)) {
              resolvable = false;
              break;
            }
            if (!ts.isPropertyAssignment(prop)) continue;
            const propKey = getPropName(prop.name);
            if (!propKey) continue;

            if (propKey === 'where') {
              const unwrapped = unwrapDrizzleCallback(prop.initializer);
              if (!unwrapped.expr) {
                resolvable = false;
                break;
              }
              const pred = parseDrizzlePredicate(unwrapped.expr, tableName, shape, {
                callbackTableParam: unwrapped.callbackTableParam,
                opsParam: unwrapped.opsParam,
                allowedJoinTables: new Set([tableKey, tableName]),
                isJoinOn: false,
              });
              if (!pred.resolvable) {
                resolvable = false;
                break;
              }
              whereSql = pred.sql;
            } else if (propKey === 'orderBy') {
              const unwrapped = unwrapDrizzleCallback(prop.initializer);
              if (unwrapped.expr) {
                const orderCtx: DrizzlePredContext = {
                  callbackTableParam: unwrapped.callbackTableParam,
                  opsParam: unwrapped.opsParam,
                  allowedJoinTables: new Set([tableKey, tableName]),
                  isJoinOn: false,
                };
                if (ts.isArrayLiteralExpression(unwrapped.expr)) {
                  for (const el of unwrapped.expr.elements) {
                    const item = parseDrizzleOrderItem(el, tableName, shape, orderCtx);
                    if (item) orderByParts.push(item);
                  }
                } else {
                  const item = parseDrizzleOrderItem(unwrapped.expr, tableName, shape, orderCtx);
                  if (item) orderByParts.push(item);
                }
              }
            } else if (propKey === 'limit') {
              limit = parseIntegerExpr(prop.initializer) ?? limit;
            } else if (propKey === 'offset') {
              offset = parseIntegerExpr(prop.initializer);
            } else if (propKey === 'columns' && ts.isObjectLiteralExpression(prop.initializer)) {
              for (const colProp of prop.initializer.properties) {
                if (
                  ts.isPropertyAssignment(colProp) &&
                  colProp.initializer.kind === ts.SyntaxKind.TrueKeyword
                ) {
                  const colKey = getPropName(colProp.name);
                  if (colKey) {
                    selectCols.push(formatSqlIdent(resolveColumnName(tableName, colKey, shape)));
                  }
                }
              }
            }
          }
        }

        if (!resolvable) {
          results.push({
            id: stableQueryId(file, 'drizzle', `${tableName}:${methodName}:${line}`),
            file,
            line,
            sourceKind: 'drizzle',
            sql: '',
            rawSnippet,
            resolvable: false,
            unresolvableReason: 'UNRESOLVABLE_DYNAMIC',
            enclosingSymbol,
            primaryTable: tableName,
          });
        } else {
          const proj = selectCols.length > 0 ? selectCols.join(', ') : '*';
          const parts = [`SELECT ${proj} FROM ${formatSqlIdent(tableName)}`];
          if (whereSql) parts.push(`WHERE ${whereSql}`);
          if (orderByParts.length > 0) parts.push(`ORDER BY ${orderByParts.join(', ')}`);
          if (limit !== null) parts.push(`LIMIT ${limit}`);
          if (offset !== null) parts.push(`OFFSET ${offset}`);
          const sql = parts.join(' ');
          results.push({
            id: stableQueryId(file, 'drizzle', sql),
            file,
            line,
            sourceKind: 'drizzle',
            sql,
            rawSnippet,
            resolvable: true,
            enclosingSymbol,
            primaryTable: tableName,
          });
        }

        ts.forEachChild(node, visit);
        return;
      }

      // 2. Fluent Drizzle query chains (select / update / delete)
      // Only inspect outermost call of a fluent chain (not intermediate sub-calls)
      const parentIsChain =
        ts.isPropertyAccessExpression(node.parent) &&
        ts.isCallExpression(node.parent.parent) &&
        node.parent.parent.expression === node.parent;

      if (!parentIsChain) {
        const { rootReceiver, steps } = unwindMethodChain(node, sf);
        const hasSelect = steps.some((s) => s.method === 'select' || s.method === 'selectDistinct');
        const fromStep = steps.find((s) => s.method === 'from');
        const updateStep = steps[0]?.method === 'update' ? steps[0] : undefined;
        const deleteStep = steps[0]?.method === 'delete' ? steps[0] : undefined;

        if (hasSelect && fromStep && fromStep.args[0]) {
          visitedOuterCalls.add(node);
          const rawTable = fromStep.args[0].getText(sf);
          const tableName = resolveTableName(rawTable, shape);
          const line = getLineNumber(sf, node);
          const rawSnippet = node.getText(sf);
          const enclosingSymbol = getEnclosingSymbol(node, sf);

          const allowedJoinTables = new Set<string>([rawTable, tableName]);
          for (const step of steps) {
            if (
              (step.method === 'innerJoin' || step.method === 'leftJoin') &&
              step.args.length >= 1
            ) {
              const rawJoinTbl = step.args[0].getText(sf);
              allowedJoinTables.add(rawJoinTbl);
              allowedJoinTables.add(resolveTableName(rawJoinTbl, shape));
            }
          }

          const selectCols: string[] = [];
          const joins: string[] = [];
          let whereSql = '';
          const orderByParts: string[] = [];
          let limit: number | null = null;
          let offset: number | null = null;
          let resolvable = true;

          for (const step of steps) {
            if (step.method === 'select' && step.args[0] && ts.isObjectLiteralExpression(step.args[0])) {
              for (const prop of step.args[0].properties) {
                if (ts.isPropertyAssignment(prop)) {
                  const ref = extractDrizzleColRef(prop.initializer, tableName, shape);
                  if (ref) selectCols.push(formatSqlIdent(ref.col));
                }
              }
            } else if (
              (step.method === 'innerJoin' || step.method === 'leftJoin') &&
              step.args.length >= 2
            ) {
              const joinTable = resolveTableName(step.args[0].getText(sf), shape);
              const onPred = parseDrizzlePredicate(step.args[1], tableName, shape, {
                allowedJoinTables,
                isJoinOn: true,
              });
              if (!onPred.resolvable) {
                resolvable = false;
                break;
              }
              const joinKw = step.method === 'leftJoin' ? 'LEFT JOIN' : 'INNER JOIN';
              joins.push(`${joinKw} ${formatSqlIdent(joinTable)} ON ${onPred.sql}`);
            } else if (step.method === 'where' && step.args[0]) {
              const pred = parseDrizzlePredicate(step.args[0], tableName, shape, {
                allowedJoinTables,
                isJoinOn: false,
              });
              if (!pred.resolvable) {
                resolvable = false;
                break;
              }
              whereSql = pred.sql;
            } else if (step.method === 'orderBy') {
              for (const arg of step.args) {
                const item = parseDrizzleOrderItem(arg, tableName, shape);
                if (item) orderByParts.push(item);
              }
            } else if (step.method === 'limit' && step.args[0]) {
              limit = parseIntegerExpr(step.args[0]);
            } else if (step.method === 'offset' && step.args[0]) {
              offset = parseIntegerExpr(step.args[0]);
            }
          }

          if (!resolvable) {
            results.push({
              id: stableQueryId(file, 'drizzle', `${tableName}:${line}`),
              file,
              line,
              sourceKind: 'drizzle',
              sql: '',
              rawSnippet,
              resolvable: false,
              unresolvableReason: 'UNRESOLVABLE_DYNAMIC',
              enclosingSymbol,
              primaryTable: tableName,
            });
          } else {
            const proj = selectCols.length > 0 ? selectCols.join(', ') : '*';
            const parts = [`SELECT ${proj} FROM ${formatSqlIdent(tableName)}`];
            if (joins.length > 0) parts.push(joins.join(' '));
            if (whereSql) parts.push(`WHERE ${whereSql}`);
            if (orderByParts.length > 0) parts.push(`ORDER BY ${orderByParts.join(', ')}`);
            if (limit !== null) parts.push(`LIMIT ${limit}`);
            if (offset !== null) parts.push(`OFFSET ${offset}`);
            const sql = parts.join(' ');
            results.push({
              id: stableQueryId(file, 'drizzle', sql),
              file,
              line,
              sourceKind: 'drizzle',
              sql,
              rawSnippet,
              resolvable: true,
              enclosingSymbol,
              primaryTable: tableName,
            });
          }
        } else if (updateStep && updateStep.args[0]) {
          const setStep = steps.find((s) => s.method === 'set');
          const rawTable = updateStep.args[0].getText(sf);
          const isDbTarget = isDbLikeReceiver(rootReceiver) || Boolean(findRelation(rawTable, shape));
          if (setStep && isDbTarget) {
            visitedOuterCalls.add(node);
            const tableName = resolveTableName(rawTable, shape);
            const line = getLineNumber(sf, node);
            const rawSnippet = node.getText(sf);
            const enclosingSymbol = getEnclosingSymbol(node, sf);
            const allowedJoinTables = new Set<string>([rawTable, tableName]);

            let setClauses = setStep.args[0]
              ? parseWriteSetObject(setStep.args[0], tableName, shape)
              : null;
            if (!setClauses) {
              const safeCol = formatSqlIdent(pickSafeSelfAssignColumn(tableName, shape));
              setClauses = [`${safeCol} = ${safeCol}`];
            }

            let whereSql = '';
            let resolvable = true;
            const whereStep = steps.find((s) => s.method === 'where');
            if (whereStep && whereStep.args[0]) {
              const pred = parseDrizzlePredicate(whereStep.args[0], tableName, shape, {
                allowedJoinTables,
                isJoinOn: false,
              });
              if (!pred.resolvable) {
                resolvable = false;
              } else {
                whereSql = pred.sql;
              }
            }

            if (!resolvable) {
              results.push({
                id: stableQueryId(file, 'drizzle', `${tableName}:update:${line}`),
                file,
                line,
                sourceKind: 'drizzle',
                sql: '',
                rawSnippet,
                resolvable: false,
                unresolvableReason: 'UNRESOLVABLE_DYNAMIC',
                enclosingSymbol,
                primaryTable: tableName,
              });
            } else {
              const parts = [`UPDATE ${formatSqlIdent(tableName)} SET ${setClauses.join(', ')}`];
              if (whereSql) parts.push(`WHERE ${whereSql}`);
              const sql = parts.join(' ');
              results.push({
                id: stableQueryId(file, 'drizzle', sql),
                file,
                line,
                sourceKind: 'drizzle',
                sql,
                rawSnippet,
                resolvable: true,
                enclosingSymbol,
                primaryTable: tableName,
              });
            }
          }
        } else if (deleteStep && deleteStep.args[0]) {
          // Guard against Map.delete() / Set.delete(): require .where() or .returning() AND DB receiver or known shape table
          const hasWhereOrReturning = steps.some(
            (s) => s.method === 'where' || s.method === 'returning'
          );
          const rawTable = deleteStep.args[0].getText(sf);
          const isDbTarget = isDbLikeReceiver(rootReceiver) || Boolean(findRelation(rawTable, shape));
          if (hasWhereOrReturning && isDbTarget) {
            visitedOuterCalls.add(node);
            const tableName = resolveTableName(rawTable, shape);
            const line = getLineNumber(sf, node);
            const rawSnippet = node.getText(sf);
            const enclosingSymbol = getEnclosingSymbol(node, sf);
            const allowedJoinTables = new Set<string>([rawTable, tableName]);

            let whereSql = '';
            let resolvable = true;
            const whereStep = steps.find((s) => s.method === 'where');
            if (whereStep && whereStep.args[0]) {
              const pred = parseDrizzlePredicate(whereStep.args[0], tableName, shape, {
                allowedJoinTables,
                isJoinOn: false,
              });
              if (!pred.resolvable) {
                resolvable = false;
              } else {
                whereSql = pred.sql;
              }
            }

            if (!resolvable) {
              results.push({
                id: stableQueryId(file, 'drizzle', `${tableName}:delete:${line}`),
                file,
                line,
                sourceKind: 'drizzle',
                sql: '',
                rawSnippet,
                resolvable: false,
                unresolvableReason: 'UNRESOLVABLE_DYNAMIC',
                enclosingSymbol,
                primaryTable: tableName,
              });
            } else {
              const parts = [`DELETE FROM ${formatSqlIdent(tableName)}`];
              if (whereSql) parts.push(`WHERE ${whereSql}`);
              const sql = parts.join(' ');
              results.push({
                id: stableQueryId(file, 'drizzle', sql),
                file,
                line,
                sourceKind: 'drizzle',
                sql,
                rawSnippet,
                resolvable: true,
                enclosingSymbol,
                primaryTable: tableName,
              });
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return assignOccurrenceIndices(results);
}

/**
 * Extract raw SQL tagged templates (`sql`...``, `prisma.$queryRaw`...``, `prisma.$executeRaw`...``) from TS/JS source.
 */
function extractRawTemplatesFromTs(file: string, content: string): ExtractedQuery[] {
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const results: ExtractedQuery[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node)) {
      const tag = node.tag.getText(sf).toLowerCase();
      if (
        tag === 'sql' ||
        tag.endsWith('.$queryraw') ||
        tag.endsWith('.$executeraw') ||
        tag.endsWith('.sql')
      ) {
        const line = getLineNumber(sf, node);
        const tpl = node.template;
        let sql = '';
        if (ts.isNoSubstitutionTemplateLiteral(tpl)) {
          sql = tpl.text.trim();
        } else {
          sql = tpl.head.text;
          let paramIdx = 1;
          for (const span of tpl.templateSpans) {
            sql += `$${paramIdx++}${span.literal.text}`;
          }
          sql = sql.trim();
        }
        if (/^(?:SELECT|WITH|UPDATE|DELETE)\b/i.test(sql)) {
          results.push({
            id: stableQueryId(file, 'raw_sql', sql),
            file,
            line,
            sourceKind: 'raw_sql',
            sql,
            rawSnippet: node.getText(sf),
            resolvable: true,
            enclosingSymbol: getEnclosingSymbol(node, sf),
            primaryTable: extractPrimaryTableFromSql(sql),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return assignOccurrenceIndices(results);
}

/**
 * Unified Layer-A triage + extractor routing .sql vs .ts/.tsx/.js/.mjs sources.
 */
export function extractQueriesFromSource(
  file: string,
  content: string,
  shape?: PgShapeV1
): ExtractedQuery[] {
  if (!FAST_TRIAGE_RE.test(content)) {
    return [];
  }

  const lower = file.toLowerCase();
  if (lower.endsWith('.sql')) {
    return extractFromRawSql(file, content);
  }

  if (/\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/.test(lower)) {
    const combined = [
      ...extractFromPrisma(file, content, shape),
      ...extractFromDrizzle(file, content, shape),
      ...extractRawTemplatesFromTs(file, content),
    ].sort((a, b) => a.line - b.line);
    return assignOccurrenceIndices(combined);
  }

  return [];
}

/**
 * Parse unified `git diff` output to collect unique added/modified file paths.
 */
export function extractChangedFilesFromGitDiff(diffText: string): string[] {
  const files = new Set<string>();
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      const path = line.slice('+++ b/'.length).trim();
      if (path && path !== '/dev/null') {
        files.add(path);
      }
    }
  }
  return [...files];
}
