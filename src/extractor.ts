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
  /\b(?:SELECT|WITH|UPDATE|DELETE|findMany|findFirst|findUnique|findFirstOrThrow|findUniqueOrThrow|count|aggregate|\$queryRaw|\.from\s*\(|\.select\s*\()/i;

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
  const snake = camelToSnake(rawName);
  const candidates = new Set<string>([
    rawName.toLowerCase(),
    snake,
    `${snake}s`,
    snake.endsWith('y') ? `${snake.slice(0, -1)}ies` : `${snake}es`,
  ]);
  return shape.relations.find((r) => candidates.has(r.relname.toLowerCase()));
}

function resolveTableName(rawName: string, shape?: PgShapeV1): string {
  const rel = findRelation(rawName, shape);
  if (rel) return rel.relname;
  const snake = camelToSnake(rawName);
  return snake;
}

function findAttribute(
  tableName: string,
  rawCol: string,
  shape?: PgShapeV1
): AttributeStats | undefined {
  const rel = findRelation(tableName, shape);
  if (!rel) return undefined;
  const snake = camelToSnake(rawCol);
  return rel.attributes.find(
    (a) => a.attname.toLowerCase() === rawCol.toLowerCase() || a.attname.toLowerCase() === snake
  );
}

function resolveColumnName(tableName: string, rawCol: string, shape?: PgShapeV1): string {
  const attr = findAttribute(tableName, rawCol, shape);
  return attr ? attr.attname : camelToSnake(rawCol);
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

/**
 * Extract DML/query statements (SELECT / WITH / UPDATE / DELETE) from raw .sql content.
 */
export function extractFromRawSql(file: string, content: string): ExtractedQuery[] {
  const results: ExtractedQuery[] = [];
  // Strip -- line comments and /* ... */ block comments while preserving line count
  const stripped = content
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/--[^\n]*/g, '');

  const chunks: Array<{ sql: string; startOffset: number }> = [];
  let start = 0;
  let inSingleQuote = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === "'" && stripped[i - 1] !== '\\') {
      inSingleQuote = !inSingleQuote;
    } else if (ch === ';' && !inSingleQuote) {
      chunks.push({ sql: stripped.slice(start, i).trim(), startOffset: start });
      start = i + 1;
    }
  }
  const tail = stripped.slice(start).trim();
  if (tail.length > 0) {
    chunks.push({ sql: tail, startOffset: start });
  }

  for (const chunk of chunks) {
    if (!chunk.sql) continue;
    if (!/^(?:SELECT|WITH|UPDATE|DELETE)\b/i.test(chunk.sql)) {
      continue;
    }
    const line = content.slice(0, chunk.startOffset).split('\n').length;
    results.push({
      id: stableQueryId(file, 'raw_sql', chunk.sql),
      file,
      line,
      sourceKind: 'raw_sql',
      sql: chunk.sql,
      rawSnippet: chunk.sql,
      resolvable: true,
    });
  }

  return results;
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
      clauses.push(`${col} = ${val}`);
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
            clauses.push(`${col} ${opKey === 'in' ? 'IN' : 'NOT IN'} (${items.join(', ')})`);
          }
          continue;
        }

        const valSql = literalExprToSql(opProp.initializer, tableName, key, shape);
        if (!valSql) return { clauses: [], resolvable: false };

        switch (opKey) {
          case 'equals':
            clauses.push(valSql === 'NULL' ? `${col} IS NULL` : `${col} = ${valSql}`);
            break;
          case 'not':
            clauses.push(valSql === 'NULL' ? `${col} IS NOT NULL` : `${col} != ${valSql}`);
            break;
          case 'gt':
            clauses.push(`${col} > ${valSql}`);
            break;
          case 'gte':
            clauses.push(`${col} >= ${valSql}`);
            break;
          case 'lt':
            clauses.push(`${col} < ${valSql}`);
            break;
          case 'lte':
            clauses.push(`${col} <= ${valSql}`);
            break;
          case 'contains':
            clauses.push(`${col} LIKE ${escapeSqlString(`%${valSql.replace(/^'|'$/g, '')}%`)}`);
            break;
          case 'startsWith':
            clauses.push(`${col} LIKE ${escapeSqlString(`${valSql.replace(/^'|'$/g, '')}%`)}`);
            break;
          case 'endsWith':
            clauses.push(`${col} LIKE ${escapeSqlString(`%${valSql.replace(/^'|'$/g, '')}`)}`);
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
    clauses.push(valSql === 'NULL' ? `${col} IS NULL` : `${col} = ${valSql}`);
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
      parts.push(`${col} ${dir}`);
    }
  }

  return parts;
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

      if (PRISMA_READ_METHODS.has(methodName) && ts.isPropertyAccessExpression(target)) {
        const modelName = target.name.text;
        const receiver = target.expression.getText(sf).toLowerCase();
        if (
          receiver.includes('prisma') ||
          receiver === 'tx' ||
          receiver === 'db' ||
          receiver.endsWith('.prisma')
        ) {
          const tableName = resolveTableName(modelName, shape);
          const line = getLineNumber(sf, node);
          const rawSnippet = node.getText(sf);
          const arg0 = node.arguments[0];

          let whereClauses: string[] = [];
          let orderByClauses: string[] = [];
          let selectCols: string[] = [];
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
                      if (colKey) selectCols.push(resolveColumnName(tableName, colKey, shape));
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
            });
          } else {
            const projection =
              methodName === 'count'
                ? 'count(*)'
                : selectCols.length > 0
                  ? selectCols.join(', ')
                  : '*';
            const parts = [`SELECT ${projection} FROM ${tableName}`];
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
            });
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return results;
}

function extractDrizzleColRef(
  expr: ts.Expression,
  defaultTable: string,
  shape?: PgShapeV1
): { table: string; col: string } | null {
  if (ts.isPropertyAccessExpression(expr)) {
    const tbl = resolveTableName(expr.expression.getText(), shape);
    const col = resolveColumnName(tbl, expr.name.text, shape);
    return { table: tbl, col };
  }
  if (ts.isIdentifier(expr)) {
    return { table: defaultTable, col: resolveColumnName(defaultTable, expr.text, shape) };
  }
  return null;
}

function parseDrizzlePredicate(
  expr: ts.Expression,
  defaultTable: string,
  shape?: PgShapeV1
): { sql: string; resolvable: boolean } {
  if (!ts.isCallExpression(expr) || !ts.isIdentifier(expr.expression)) {
    return { sql: '', resolvable: false };
  }

  const fn = expr.expression.text;

  if (fn === 'and' || fn === 'or') {
    const parts: string[] = [];
    for (const arg of expr.arguments) {
      const sub = parseDrizzlePredicate(arg, defaultTable, shape);
      if (!sub.resolvable) return { sql: '', resolvable: false };
      if (sub.sql) parts.push(sub.sql);
    }
    const joiner = fn === 'and' ? ' AND ' : ' OR ';
    const combined = parts.join(joiner);
    return { sql: fn === 'or' && parts.length > 1 ? `(${combined})` : combined, resolvable: true };
  }

  if (fn in DRIZZLE_BINARY_OPS && expr.arguments.length >= 2) {
    const ref = extractDrizzleColRef(expr.arguments[0], defaultTable, shape);
    if (!ref) return { sql: '', resolvable: false };
    const right = expr.arguments[1];
    const rightRef = ts.isPropertyAccessExpression(right)
      ? extractDrizzleColRef(right, defaultTable, shape)
      : null;
    if (rightRef) {
      return {
        sql: `${ref.table}.${ref.col} ${DRIZZLE_BINARY_OPS[fn]} ${rightRef.table}.${rightRef.col}`,
        resolvable: true,
      };
    }
    const val = literalExprToSql(right, ref.table, ref.col, shape);
    if (!val) return { sql: '', resolvable: false };
    return { sql: `${ref.col} ${DRIZZLE_BINARY_OPS[fn]} ${val}`, resolvable: true };
  }

  if ((fn === 'inArray' || fn === 'notInArray') && expr.arguments.length >= 2) {
    const ref = extractDrizzleColRef(expr.arguments[0], defaultTable, shape);
    const arrArg = expr.arguments[1];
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
      sql: `${ref.col} ${fn === 'inArray' ? 'IN' : 'NOT IN'} (${vals.join(', ')})`,
      resolvable: true,
    };
  }

  if ((fn === 'isNull' || fn === 'isNotNull') && expr.arguments.length >= 1) {
    const ref = extractDrizzleColRef(expr.arguments[0], defaultTable, shape);
    if (!ref) return { sql: '', resolvable: false };
    return {
      sql: `${ref.col} ${fn === 'isNull' ? 'IS NULL' : 'IS NOT NULL'}`,
      resolvable: true,
    };
  }

  return { sql: '', resolvable: false };
}

interface ChainStep {
  method: string;
  args: readonly ts.Expression[];
}

function unwindMethodChain(call: ts.CallExpression): ChainStep[] {
  const steps: ChainStep[] = [];
  let cur: ts.Expression = call;
  while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    steps.unshift({ method: cur.expression.name.text, args: cur.arguments });
    cur = cur.expression.expression;
  }
  return steps;
}

/**
 * Extract Drizzle ORM query chains from TypeScript/JavaScript source via TS compiler AST.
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
      // Only inspect outermost call of a fluent chain (not intermediate sub-calls)
      const parentIsChain =
        ts.isPropertyAccessExpression(node.parent) &&
        ts.isCallExpression(node.parent.parent) &&
        node.parent.parent.expression === node.parent;

      if (!parentIsChain) {
        const steps = unwindMethodChain(node);
        const hasSelect = steps.some((s) => s.method === 'select' || s.method === 'selectDistinct');
        const fromStep = steps.find((s) => s.method === 'from');

        if (hasSelect && fromStep && fromStep.args[0]) {
          visitedOuterCalls.add(node);
          const rawTable = fromStep.args[0].getText(sf);
          const tableName = resolveTableName(rawTable, shape);
          const line = getLineNumber(sf, node);
          const rawSnippet = node.getText(sf);

          let selectCols: string[] = [];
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
                  if (ref) selectCols.push(ref.col);
                }
              }
            } else if (
              (step.method === 'innerJoin' || step.method === 'leftJoin') &&
              step.args.length >= 2
            ) {
              const joinTable = resolveTableName(step.args[0].getText(sf), shape);
              const onPred = parseDrizzlePredicate(step.args[1], tableName, shape);
              if (!onPred.resolvable) {
                resolvable = false;
                break;
              }
              const joinKw = step.method === 'leftJoin' ? 'LEFT JOIN' : 'INNER JOIN';
              joins.push(`${joinKw} ${joinTable} ON ${onPred.sql}`);
            } else if (step.method === 'where' && step.args[0]) {
              const pred = parseDrizzlePredicate(step.args[0], tableName, shape);
              if (!pred.resolvable) {
                resolvable = false;
                break;
              }
              whereSql = pred.sql;
            } else if (step.method === 'orderBy') {
              for (const arg of step.args) {
                if (ts.isCallExpression(arg) && ts.isIdentifier(arg.expression)) {
                  const dir = arg.expression.text.toLowerCase() === 'desc' ? 'DESC' : 'ASC';
                  const ref = arg.arguments[0]
                    ? extractDrizzleColRef(arg.arguments[0], tableName, shape)
                    : null;
                  if (ref) orderByParts.push(`${ref.col} ${dir}`);
                } else {
                  const ref = extractDrizzleColRef(arg, tableName, shape);
                  if (ref) orderByParts.push(`${ref.col} ASC`);
                }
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
            });
          } else {
            const proj = selectCols.length > 0 ? selectCols.join(', ') : '*';
            const parts = [`SELECT ${proj} FROM ${tableName}`];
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
            });
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return results;
}

/**
 * Extract raw SQL tagged templates (`sql`...``, `prisma.$queryRaw`...``) from TS/JS source.
 */
function extractRawTemplatesFromTs(file: string, content: string): ExtractedQuery[] {
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const results: ExtractedQuery[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node)) {
      const tag = node.tag.getText(sf).toLowerCase();
      if (tag === 'sql' || tag.endsWith('.$queryraw') || tag.endsWith('.sql')) {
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
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return results;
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
    return [
      ...extractFromPrisma(file, content, shape),
      ...extractFromDrizzle(file, content, shape),
      ...extractRawTemplatesFromTs(file, content),
    ];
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
