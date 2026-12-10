import type { PgQueryClient } from './collector.js';
import { parameterizeQuery, type ParameterizedQuery } from './parameterizer.js';
import { PLANNER_GUC_KEYS, type PgShapeV1 } from './schema.js';

export type CanonicalScanClass = 'SEQ_SCAN' | 'INDEX_SCAN' | 'INDEX_ONLY_SCAN';
export type CanonicalJoinClass = 'NESTED_LOOP' | 'HASH_JOIN' | 'MERGE_JOIN' | null;

export interface ExplainPlanSummary {
  primaryScanClass: CanonicalScanClass;
  scanClasses: CanonicalScanClass[];
  primaryJoinClass: CanonicalJoinClass;
  totalCost: number;
  startupCost: number;
  planRows: number;
  nodeTypes: string[];
  rawPlan: unknown;
}

export interface DualPassResult {
  parameterized: ParameterizedQuery;
  pass1: ExplainPlanSummary;
  pass2: ExplainPlanSummary | null;
  pass2Error: string | null;
  effective: ExplainPlanSummary;
  hotTenantFlip: boolean;
}

export interface HypoPgFixResult {
  candidateDdl: string;
  before: ExplainPlanSummary;
  after: ExplainPlanSummary;
  indexUsed: boolean;
  costReductionPct: number;
  hypopgIndexName: string | null;
  hypopgSizeBytes: number | null;
}

interface RawPgPlanNode {
  'Node Type'?: string;
  'Startup Cost'?: number;
  'Total Cost'?: number;
  'Plan Rows'?: number;
  'Index Name'?: string;
  Plans?: RawPgPlanNode[];
}

function unwrapRootPlan(explainJson: unknown): RawPgPlanNode {
  if (Array.isArray(explainJson) && explainJson.length > 0) {
    const first = explainJson[0] as { Plan?: RawPgPlanNode };
    if (first && typeof first === 'object' && first.Plan) {
      return first.Plan;
    }
  }
  if (explainJson && typeof explainJson === 'object') {
    const obj = explainJson as { Plan?: RawPgPlanNode; 'Node Type'?: string };
    if (obj.Plan) {
      return obj.Plan;
    }
    if (obj['Node Type']) {
      return obj as RawPgPlanNode;
    }
  }
  throw new Error('Unable to extract Plan object from EXPLAIN (FORMAT JSON) output.');
}

function classifyScanNode(nodeType: string): CanonicalScanClass | null {
  switch (nodeType) {
    case 'Seq Scan':
      return 'SEQ_SCAN';
    case 'Index Only Scan':
      return 'INDEX_ONLY_SCAN';
    case 'Index Scan':
    case 'Bitmap Heap Scan':
    case 'Bitmap Index Scan':
    case 'Tid Scan':
    case 'Tid Range Scan':
      return 'INDEX_SCAN';
    default:
      return null;
  }
}

function classifyJoinNode(nodeType: string): CanonicalJoinClass {
  switch (nodeType) {
    case 'Nested Loop':
      return 'NESTED_LOOP';
    case 'Hash Join':
      return 'HASH_JOIN';
    case 'Merge Join':
      return 'MERGE_JOIN';
    default:
      return null;
  }
}

export function extractPlanSummary(explainJson: unknown): ExplainPlanSummary {
  const root = unwrapRootPlan(explainJson);
  const nodeTypes: string[] = [];
  const scanCandidates: Array<{
    scanClass: CanonicalScanClass;
    totalCost: number;
    planRows: number;
    isBitmapIndexChild: boolean;
  }> = [];
  let primaryJoinClass: CanonicalJoinClass = null;

  const walk = (node: RawPgPlanNode, parentType: string | null): void => {
    const nodeType = node['Node Type'] ?? 'Unknown';
    nodeTypes.push(nodeType);

    if (primaryJoinClass === null) {
      const joinClass = classifyJoinNode(nodeType);
      if (joinClass !== null) {
        primaryJoinClass = joinClass;
      }
    }

    const scanClass = classifyScanNode(nodeType);
    if (scanClass !== null) {
      scanCandidates.push({
        scanClass,
        totalCost: Number(node['Total Cost'] ?? 0),
        planRows: Number(node['Plan Rows'] ?? 0),
        isBitmapIndexChild: nodeType === 'Bitmap Index Scan' && parentType === 'Bitmap Heap Scan',
      });
    }

    for (const child of node.Plans ?? []) {
      walk(child, nodeType);
    }
  };

  walk(root, null);

  const nonRedundantScans = scanCandidates.filter((s) => !s.isBitmapIndexChild);
  const effectiveScans = nonRedundantScans.length > 0 ? nonRedundantScans : scanCandidates;

  let primaryScanClass: CanonicalScanClass = 'SEQ_SCAN';
  if (effectiveScans.length > 0) {
    const dominant = [...effectiveScans].sort(
      (a, b) => b.totalCost - a.totalCost || b.planRows - a.planRows
    )[0];
    primaryScanClass = dominant.scanClass;
  }

  const uniqueScanClasses = [...new Set(effectiveScans.map((s) => s.scanClass))];

  return {
    primaryScanClass,
    scanClasses: uniqueScanClasses,
    primaryJoinClass,
    totalCost: Number(root['Total Cost'] ?? 0),
    startupCost: Number(root['Startup Cost'] ?? 0),
    planRows: Number(root['Plan Rows'] ?? 0),
    nodeTypes,
    rawPlan: explainJson,
  };
}

function escapeSqlLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

function stripTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;+\s*$/, '');
}

function extractExplainPayload(rows: Record<string, unknown>[]): unknown {
  const firstRow = rows[0];
  if (!firstRow) {
    throw new Error('EXPLAIN query returned 0 rows.');
  }
  const raw = firstRow['QUERY PLAN'] ?? Object.values(firstRow)[0];
  if (typeof raw === 'string') {
    return JSON.parse(raw);
  }
  return raw;
}

export async function applyPlannerGucsLocal(
  client: PgQueryClient,
  shape: PgShapeV1
): Promise<void> {
  for (const key of PLANNER_GUC_KEYS) {
    const val = shape.planner_gucs[key];
    await client.query(`SET LOCAL ${key} = ${escapeSqlLiteral(val)}`);
  }
}

export interface ExplainOptions {
  mode?: 'typical' | 'hot_tenant';
}

export async function explainDualPass(
  client: PgQueryClient,
  sql: string,
  shape: PgShapeV1,
  opts: ExplainOptions = {}
): Promise<DualPassResult> {
  const parameterized = parameterizeQuery(sql, shape);
  const cleanPass1Sql = stripTrailingSemicolon(parameterized.pass1Sql);

  let pass1!: ExplainPlanSummary;
  let pass2: ExplainPlanSummary | null = null;
  let pass2Error: string | null = null;

  await client.query('BEGIN');
  try {
    await applyPlannerGucsLocal(client, shape);

    const p1Res = await client.query<Record<string, unknown>>(
      `EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${cleanPass1Sql}`
    );
    pass1 = extractPlanSummary(extractExplainPayload(p1Res.rows));

    if (parameterized.pass2Required && parameterized.pass2Bindings.length > 0) {
      await client.query('SAVEPOINT pgshape_pass2');
      let prepared = false;
      try {
        await client.query(`SET LOCAL plan_cache_mode = 'force_custom_plan'`);
        const paramTypes = parameterized.pass2ParamTypes.join(', ');
        await client.query(`PREPARE pgshape_p2 (${paramTypes}) AS ${cleanPass1Sql}`);
        prepared = true;

        const execArgs = parameterized.pass2Bindings
          .map((val, idx) => `${escapeSqlLiteral(val)}::${parameterized.pass2ParamTypes[idx]}`)
          .join(', ');

        const p2Res = await client.query<Record<string, unknown>>(
          `EXPLAIN (FORMAT JSON) EXECUTE pgshape_p2(${execArgs})`
        );
        pass2 = extractPlanSummary(extractExplainPayload(p2Res.rows));

        await client.query('DEALLOCATE pgshape_p2');
        prepared = false;
        await client.query('RELEASE SAVEPOINT pgshape_pass2');
      } catch (err) {
        pass2Error = err instanceof Error ? err.message : String(err);
        pass2 = null;
        await client.query('ROLLBACK TO SAVEPOINT pgshape_pass2');
        if (prepared) {
          try {
            await client.query('DEALLOCATE pgshape_p2');
          } catch {
            // Ignore if statement was not registered
          }
        }
        await client.query('RELEASE SAVEPOINT pgshape_pass2');
      }
    }
  } finally {
    await client.query('ROLLBACK');
  }

  const hotTenantFlip =
    pass2 !== null &&
    (pass2.primaryScanClass !== pass1.primaryScanClass ||
      pass2.primaryJoinClass !== pass1.primaryJoinClass);

  const effective = opts.mode === 'hot_tenant' && pass2 !== null ? pass2 : pass1;

  return {
    parameterized,
    pass1,
    pass2,
    pass2Error,
    effective,
    hotTenantFlip,
  };
}

export async function verifyHypoPgFix(
  client: PgQueryClient,
  sql: string,
  candidateDdl: string,
  shape: PgShapeV1,
  opts: ExplainOptions = {}
): Promise<HypoPgFixResult> {
  const before = (await explainDualPass(client, sql, shape, opts)).effective;

  let hypopgIndexName: string | null = null;
  let hypopgSizeBytes: number | null = null;
  let after: ExplainPlanSummary = before;

  try {
    const createRes = await client.query<{ indexrelid: number | string; indexname: string }>(
      'SELECT indexrelid, indexname FROM public.hypopg_create_index($1::text)',
      [candidateDdl]
    );
    const created = createRes.rows[0];
    if (created) {
      hypopgIndexName = created.indexname ?? null;
      const sizeRes = await client.query<{ size_bytes: number | string }>(
        'SELECT public.hypopg_relation_size($1::oid)::bigint AS size_bytes',
        [created.indexrelid]
      );
      const rawSize = sizeRes.rows[0]?.size_bytes;
      if (rawSize !== undefined && rawSize !== null) {
        hypopgSizeBytes = Number(rawSize);
      }
    }

    after = (await explainDualPass(client, sql, shape, opts)).effective;
  } finally {
    await client.query('SELECT public.hypopg_reset();');
  }

  const rawAfterJson = JSON.stringify(after.rawPlan);
  const indexUsed = Boolean(
    (hypopgIndexName && rawAfterJson.includes(hypopgIndexName)) ||
      (before.primaryScanClass === 'SEQ_SCAN' &&
        after.primaryScanClass !== 'SEQ_SCAN' &&
        after.totalCost < before.totalCost)
  );
  const costReductionPct =
    before.totalCost > 0 ? ((before.totalCost - after.totalCost) / before.totalCost) * 100 : 0;

  return {
    candidateDdl,
    before,
    after,
    indexUsed,
    costReductionPct,
    hypopgIndexName,
    hypopgSizeBytes,
  };
}
