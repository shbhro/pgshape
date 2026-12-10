import type { PgQueryClient } from './collector.js';
import {
  explainDualPass,
  type CanonicalScanClass,
  type DualPassResult,
  type ExplainPlanSummary,
} from './explainer.js';
import type { ExtractedQuery, SqlSourceKind } from './extractor.js';
import {
  replayPrMigrationsOnShadow,
  type MigrationReplaySummary,
  type PrMigrationFile,
} from './migrations.js';
import type { ConfidenceBadge } from './parameterizer.js';
import type { PgShapeV1, RelationStats } from './schema.js';
import {
  findBestVerifiedIndex,
  type VerifiedIndexSuggestion,
} from './synthesizer.js';

export type RegressionSeverity = 'CRITICAL' | 'WARNING' | 'INFO' | 'OK';

export type FindingStatus =
  | 'REGRESSION'
  | 'NEW_SEQ_SCAN'
  | 'HOT_TENANT_FLIP'
  | 'IMPROVED'
  | 'UNCHANGED'
  | 'UNRESOLVABLE';

export interface TablePhysicalStats {
  table: string;
  reltuples: number;
  relpages: number;
  heapMb: number;
}

export interface QueryRegressionFinding {
  id: string;
  file: string;
  line: number;
  sourceKind: SqlSourceKind;
  sql: string;
  status: FindingStatus;
  severity: RegressionSeverity;
  confidence: ConfidenceBadge;
  confidenceReasons: string[];
  basePlan: ExplainPlanSummary | null;
  prPlan: ExplainPlanSummary | null;
  costMultiplier: number | null;
  tableStats: TablePhysicalStats | null;
  hotTenantFlip: boolean;
  pass2ScanClass: CanonicalScanClass | null;
  verifiedFix: VerifiedIndexSuggestion | null;
  unresolvableReason?: string;
}

export interface PrDiffReport {
  generatedAt: string;
  totalQueries: number;
  regressions: number;
  newSeqScans: number;
  hotTenantFlips: number;
  unresolvable: number;
  shouldFailCheck: boolean;
  migrations?: MigrationReplaySummary;
  findings: QueryRegressionFinding[];
}

export interface ClassifyDeltaInput {
  basePlan: ExplainPlanSummary | null;
  prPlan: ExplainPlanSummary;
  confidence: ConfidenceBadge;
  hotTenantFlip: boolean;
  pass2ScanClass: CanonicalScanClass | null;
  tableReltuples: number;
}

export interface ClassifyDeltaOutput {
  status: FindingStatus;
  severity: RegressionSeverity;
  costMultiplier: number | null;
}

export interface DiffOptions {
  minTableRowsForSeqScanAlert?: number;
  synthesizeFixes?: boolean;
  migrationFiles?: PrMigrationFile[];
}

const DEFAULT_MIN_ROWS_FOR_ALERT = 10_000;
const PG_BLOCK_SIZE_BYTES = 8192;

export function classifyQueryDelta(
  input: ClassifyDeltaInput,
  minRows = DEFAULT_MIN_ROWS_FOR_ALERT
): ClassifyDeltaOutput {
  const { basePlan, prPlan, confidence, hotTenantFlip, pass2ScanClass, tableReltuples } = input;
  const isLargeTable = tableReltuples >= minRows;
  const costMultiplier =
    basePlan && basePlan.totalCost > 0 ? prPlan.totalCost / basePlan.totalCost : null;

  // 1. Scan operator flip from indexed -> Seq Scan on a production-scale table
  if (
    basePlan &&
    basePlan.primaryScanClass !== 'SEQ_SCAN' &&
    prPlan.primaryScanClass === 'SEQ_SCAN' &&
    isLargeTable
  ) {
    return {
      status: 'REGRESSION',
      severity: confidence === 'LOW' ? 'WARNING' : 'CRITICAL',
      costMultiplier,
    };
  }

  // 2. Brand-new query hitting Seq Scan on a production-scale table
  if (!basePlan && prPlan.primaryScanClass === 'SEQ_SCAN' && isLargeTable) {
    return {
      status: 'NEW_SEQ_SCAN',
      severity: confidence === 'LOW' ? 'WARNING' : 'CRITICAL',
      costMultiplier,
    };
  }

  // 3. Severe cost jump (>= 3x and absolute cost >= 1000)
  if (costMultiplier !== null && costMultiplier >= 3.0 && prPlan.totalCost >= 1000) {
    return {
      status: 'REGRESSION',
      severity: 'WARNING',
      costMultiplier,
    };
  }

  // 4. Hot-tenant skew flip (typical tenant indexed, top-1 whale tenant flips to Seq Scan)
  if (hotTenantFlip && pass2ScanClass === 'SEQ_SCAN' && isLargeTable) {
    return {
      status: 'HOT_TENANT_FLIP',
      severity: 'WARNING',
      costMultiplier,
    };
  }

  // 5. Meaningful improvement
  if (
    basePlan &&
    ((basePlan.primaryScanClass === 'SEQ_SCAN' && prPlan.primaryScanClass !== 'SEQ_SCAN') ||
      (costMultiplier !== null && costMultiplier <= 0.5))
  ) {
    return {
      status: 'IMPROVED',
      severity: 'OK',
      costMultiplier,
    };
  }

  return {
    status: 'UNCHANGED',
    severity: 'OK',
    costMultiplier,
  };
}

/**
 * Deterministic 4-tier one-to-one matching from PR queries to base queries:
 * Tier 1: Exact ID
 * Tier 2: Same file + same non-null enclosingSymbol (preferring occurrenceIndex / primaryTable)
 * Tier 3: Same file + both unnamed (!enclosingSymbol) + same primaryTable + |line delta| <= 25
 * Tier 4: Unmatched (brand-new query)
 */
export function matchPrQueriesToBase(
  baseQueries: ExtractedQuery[],
  prQueries: ExtractedQuery[]
): Map<string, ExtractedQuery> {
  const matches = new Map<string, ExtractedQuery>();
  const usedBaseIdx = new Set<number>();
  const resolvableBase = baseQueries
    .map((q, idx) => ({ q, idx }))
    .filter(({ q }) => q.resolvable && q.sql.trim().length > 0);

  // Tier 1: Exact ID
  for (const pq of prQueries) {
    if (!pq.resolvable) continue;
    const hit = resolvableBase.find((b) => !usedBaseIdx.has(b.idx) && b.q.id === pq.id);
    if (hit) {
      usedBaseIdx.add(hit.idx);
      matches.set(pq.id, hit.q);
    }
  }

  // Tier 2: Same file + same non-null enclosingSymbol
  for (const pq of prQueries) {
    if (!pq.resolvable || matches.has(pq.id) || !pq.enclosingSymbol) continue;
    const candidates = resolvableBase.filter(
      (b) =>
        !usedBaseIdx.has(b.idx) &&
        b.q.file === pq.file &&
        b.q.enclosingSymbol === pq.enclosingSymbol
    );
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => {
      const aOcc = Math.abs((a.q.occurrenceIndex ?? 0) - (pq.occurrenceIndex ?? 0));
      const bOcc = Math.abs((b.q.occurrenceIndex ?? 0) - (pq.occurrenceIndex ?? 0));
      if (aOcc !== bOcc) return aOcc - bOcc;
      const aTbl =
        a.q.primaryTable && pq.primaryTable && a.q.primaryTable.toLowerCase() === pq.primaryTable.toLowerCase()
          ? 0
          : 1;
      const bTbl =
        b.q.primaryTable && pq.primaryTable && b.q.primaryTable.toLowerCase() === pq.primaryTable.toLowerCase()
          ? 0
          : 1;
      return aTbl - bTbl;
    });
    usedBaseIdx.add(candidates[0].idx);
    matches.set(pq.id, candidates[0].q);
  }

  // Tier 3: Same file + BOTH unnamed (!enclosingSymbol) + same primaryTable + |line delta| <= 25
  for (const pq of prQueries) {
    if (!pq.resolvable || matches.has(pq.id) || pq.enclosingSymbol) continue;
    const candidates = resolvableBase.filter(
      (b) =>
        !usedBaseIdx.has(b.idx) &&
        b.q.file === pq.file &&
        !b.q.enclosingSymbol &&
        b.q.primaryTable &&
        pq.primaryTable &&
        b.q.primaryTable.toLowerCase() === pq.primaryTable.toLowerCase() &&
        Math.abs(b.q.line - pq.line) <= 25
    );
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => Math.abs(a.q.line - pq.line) - Math.abs(b.q.line - pq.line));
    usedBaseIdx.add(candidates[0].idx);
    matches.set(pq.id, candidates[0].q);
  }

  return matches;
}

function getDominantTableStats(
  referencedTables: string[],
  shape: PgShapeV1
): TablePhysicalStats | null {
  let largest: RelationStats | null = null;
  for (const name of referencedTables) {
    const rel = shape.relations.find((r) => r.relname.toLowerCase() === name.toLowerCase());
    if (!rel) continue;
    if (!largest || rel.reltuples > largest.reltuples) {
      largest = rel;
    }
  }
  if (!largest) return null;
  const heapMb = Number(((largest.relpages * PG_BLOCK_SIZE_BYTES) / (1024 * 1024)).toFixed(2));
  return {
    table: `${largest.schemaname}.${largest.relname}`,
    reltuples: largest.reltuples,
    relpages: largest.relpages,
    heapMb,
  };
}

export async function diffPrAgainstMain(
  client: PgQueryClient,
  shape: PgShapeV1,
  baseQueries: ExtractedQuery[],
  prQueries: ExtractedQuery[],
  opts: DiffOptions = {}
): Promise<PrDiffReport> {
  const minRows = opts.minTableRowsForSeqScanAlert ?? DEFAULT_MIN_ROWS_FOR_ALERT;
  const synthesizeFixes = opts.synthesizeFixes ?? true;
  const migrationFiles = opts.migrationFiles ?? [];

  const matchedBaseByPrId = matchPrQueriesToBase(baseQueries, prQueries);

  // Phase 1: Explain all matched base queries BEFORE replaying PR migrations
  const baseDualByBaseId = new Map<string, DualPassResult>();
  for (const pq of prQueries) {
    const matchedBase = matchedBaseByPrId.get(pq.id);
    if (!matchedBase || baseDualByBaseId.has(matchedBase.id)) continue;
    try {
      const baseDual = await explainDualPass(client, matchedBase.sql, shape, { mode: 'typical' });
      baseDualByBaseId.set(matchedBase.id, baseDual);
    } catch {
      // Base query could not be explained on base shadow state; treat as no base plan
    }
  }

  // Phase 2: Replay PR migrations (if any) and update prShape
  let activeShape = shape;
  let migrationSummary: MigrationReplaySummary | undefined;
  if (migrationFiles.length > 0) {
    const replay = await replayPrMigrationsOnShadow(client, migrationFiles, shape);
    activeShape = replay.prShape;
    migrationSummary = replay.summary;
  }

  // Phase 3: Explain PR queries on activeShape (post-migration state)
  const findings: QueryRegressionFinding[] = [];

  for (const pq of prQueries) {
    if (!pq.resolvable || pq.sql.trim().length === 0) {
      findings.push({
        id: pq.id,
        file: pq.file,
        line: pq.line,
        sourceKind: pq.sourceKind,
        sql: pq.sql,
        status: 'UNRESOLVABLE',
        severity: 'INFO',
        confidence: 'LOW',
        confidenceReasons: [pq.unresolvableReason ?? 'UNRESOLVABLE_DYNAMIC'],
        basePlan: null,
        prPlan: null,
        costMultiplier: null,
        tableStats: null,
        hotTenantFlip: false,
        pass2ScanClass: null,
        verifiedFix: null,
        unresolvableReason: pq.unresolvableReason ?? 'UNRESOLVABLE_DYNAMIC',
      });
      continue;
    }

    const matchedBase = matchedBaseByPrId.get(pq.id);
    const baseDual = matchedBase ? baseDualByBaseId.get(matchedBase.id) ?? null : null;

    let prDual: DualPassResult;
    if (migrationFiles.length === 0 && matchedBase && matchedBase.id === pq.id && baseDual) {
      prDual = baseDual;
    } else {
      try {
        prDual = await explainDualPass(client, pq.sql, activeShape, { mode: 'typical' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        findings.push({
          id: pq.id,
          file: pq.file,
          line: pq.line,
          sourceKind: pq.sourceKind,
          sql: pq.sql,
          status: 'UNRESOLVABLE',
          severity: 'INFO',
          confidence: 'LOW',
          confidenceReasons: [`EXPLAIN_ERROR: ${msg}`],
          basePlan: baseDual ? baseDual.effective : null,
          prPlan: null,
          costMultiplier: null,
          tableStats: null,
          hotTenantFlip: false,
          pass2ScanClass: null,
          verifiedFix: null,
          unresolvableReason: `EXPLAIN_ERROR: ${msg}`,
        });
        continue;
      }
    }

    const tableStats = getDominantTableStats(prDual.parameterized.referencedTables, activeShape);
    const delta = classifyQueryDelta(
      {
        basePlan: baseDual ? baseDual.effective : null,
        prPlan: prDual.effective,
        confidence: prDual.parameterized.confidence.badge,
        hotTenantFlip: prDual.hotTenantFlip,
        pass2ScanClass: prDual.pass2?.primaryScanClass ?? null,
        tableReltuples: tableStats?.reltuples ?? 0,
      },
      minRows
    );

    let verifiedFix: VerifiedIndexSuggestion | null = null;
    if (synthesizeFixes && (delta.severity === 'CRITICAL' || delta.severity === 'WARNING')) {
      const fixMode = delta.status === 'HOT_TENANT_FLIP' ? 'hot_tenant' : 'typical';
      verifiedFix = await findBestVerifiedIndex(client, pq.sql, activeShape, { mode: fixMode });
    }

    findings.push({
      id: pq.id,
      file: pq.file,
      line: pq.line,
      sourceKind: pq.sourceKind,
      sql: pq.sql,
      status: delta.status,
      severity: delta.severity,
      confidence: prDual.parameterized.confidence.badge,
      confidenceReasons: prDual.parameterized.confidence.reasons,
      basePlan: baseDual ? baseDual.effective : null,
      prPlan: prDual.effective,
      costMultiplier: delta.costMultiplier,
      tableStats,
      hotTenantFlip: prDual.hotTenantFlip,
      pass2ScanClass: prDual.pass2?.primaryScanClass ?? null,
      verifiedFix,
    });
  }

  const regressions = findings.filter((f) => f.status === 'REGRESSION').length;
  const newSeqScans = findings.filter((f) => f.status === 'NEW_SEQ_SCAN').length;
  const hotTenantFlips = findings.filter((f) => f.status === 'HOT_TENANT_FLIP').length;
  const unresolvable = findings.filter((f) => f.status === 'UNRESOLVABLE').length;
  const shouldFailCheck = findings.some((f) => f.severity === 'CRITICAL');

  return {
    generatedAt: new Date().toISOString(),
    totalQueries: prQueries.length,
    regressions,
    newSeqScans,
    hotTenantFlips,
    unresolvable,
    shouldFailCheck,
    ...(migrationSummary ? { migrations: migrationSummary } : {}),
    findings,
  };
}
