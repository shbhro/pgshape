import { readFileSync, writeFileSync } from 'node:fs';
import { Client } from 'pg';
import { collectPgShape, type PgQueryClient } from './collector.js';
import {
  explainDualPass,
  extractPlanSummary,
  verifyHypoPgFix,
  type CanonicalJoinClass,
  type CanonicalScanClass,
  type ExplainPlanSummary,
} from './explainer.js';
import { hydrateShadow, type HydrationReport } from './hydrator.js';
import { computeConfidence, type ConfidenceBadge } from './parameterizer.js';
import type { AttributeStats, PgShapeV1 } from './schema.js';

export type QueryCategory = 'A' | 'B' | 'C' | 'D' | 'E';

export interface BenchmarkQuerySpec {
  id: string;
  category: QueryCategory;
  description: string;
  sql: string;
  tenant_profile?: 'typical' | 'hot';
  hypopg_fix_ddl?: string;
  hypopg_rewritten_sql?: string;
}

export interface QueryComparison {
  id: string;
  category: QueryCategory;
  confidence: ConfidenceBadge;
  truthScanClass: CanonicalScanClass;
  shadowScanClass: CanonicalScanClass;
  truthJoinClass: CanonicalJoinClass;
  shadowJoinClass: CanonicalJoinClass;
  truthTotalCost: number;
  shadowTotalCost: number;
  planClassMatch: boolean;
  hotTenantFlip: boolean;
}

export interface HypoPgComparison {
  queryId: string;
  candidateDdl: string;
  truthBeforeCost: number;
  truthAfterCost: number;
  truthImproved: boolean;
  shadowBeforeCost: number;
  shadowAfterCost: number;
  shadowImproved: boolean;
  agreed: boolean;
}

export interface Gate1Scorecard {
  totalQueries: number;
  planClassMatchCount: number;
  planClassMatchRate: number;
  highConfidenceCount: number;
  highConfidenceMatchCount: number;
  highConfidenceMatchRate: number;
  truthIndexedCount: number;
  falsePositiveSeqScanCount: number;
  falsePositiveSeqScanRate: number;
  catETotal: number;
  catERecallCount: number;
  catERecallRate: number;
  hypopgTotal: number;
  hypopgAgreementCount: number;
  hypopgAgreementRate: number;
  medianAbsLog10CostRatio: number;
  piiLeakCount: number;
  piiLeaks: string[];
  hookSizeBytes: number;
  hydrationWarnings: string[];
  rlsWarningVerified: boolean | null;
  gate1Passed: boolean;
  failureReasons: string[];
}

export interface BenchOptions {
  truthUrl: string;
  shadowUrl: string;
  readerUrl?: string;
  schemaPath: string;
  queriesPath: string;
  reportOutPath?: string;
  shapeOutPath?: string;
  summaryOutPath?: string;
  forbiddenPiiValues?: string[];
}

export interface FullBenchmarkReport {
  generated_at: string;
  scorecard: Gate1Scorecard;
  hydration: HydrationReport;
  comparisons: QueryComparison[];
  hypopgChecks: HypoPgComparison[];
}

export const DEFAULT_PII_SENTINELS = [
  'alice.secret@acmecorp.invalid',
  'org-secret-whale',
  'ORD-SECRET-0001',
  'SKU-TOPSECRET-999',
  '10.77.88.99',
  '550e8400-e29b-41d4-a716-446655440000',
  '660e8400-e29b-41d4-a716-446655440000',
  'do_not_leak_999',
  'secret_key',
];

const HOOK_MIN_BYTES = 1_048_576;

const RAW_PII_STRUCTURAL_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'raw email', regex: /@/ },
  { label: 'raw SKU', regex: /^SKU-/i },
  { label: 'raw order number', regex: /^ORD-/i },
  { label: 'raw RFC1918 10.x IP', regex: /^10\.\d+\.\d+\.\d+/ },
  { label: 'raw RFC1918 172.16.x IP', regex: /^172\.16\.\d+\.\d+/ },
  { label: 'raw secret token', regex: /^secret_token_/i },
  { label: 'raw org slug', regex: /^org-(?:\d+|secret)/i },
];

export function auditZeroPiiLeaks(shape: PgShapeV1, forbiddenValues: string[]): string[] {
  const serialized = JSON.stringify(shape).toLowerCase();
  const leaks: string[] = [];
  for (const val of forbiddenValues) {
    if (val.length === 0) continue;
    if (serialized.includes(val.toLowerCase())) {
      leaks.push(val);
    }
  }

  const auditAttribute = (colId: string, attr: AttributeStats): void => {
    if (attr.scrub_tier === 'tier3_dropped') {
      if (attr.most_common_vals !== null || attr.histogram_bounds !== null) {
        leaks.push(`structural:tier3_non_null(${colId})`);
      }
      return;
    }

    if (attr.scrub_tier === 'tier2_synthetic') {
      const allVals = [
        ...(attr.most_common_vals ?? []),
        ...(attr.histogram_bounds ?? []),
      ];
      const effectiveUdt =
        attr.typtype === 'd' && attr.base_udt_name ? attr.base_udt_name : attr.udt_name;
      for (const v of allVals) {
        for (const pat of RAW_PII_STRUCTURAL_PATTERNS) {
          if (pat.regex.test(v)) {
            leaks.push(`structural:${pat.label}(${colId}=${v})`);
          }
        }
        if (effectiveUdt === 'int8' && /^\d+$/.test(v) && BigInt(v) < 1_000_000n) {
          leaks.push(`structural:raw_int8_id(${colId}=${v})`);
        }
      }
    }
  };

  // Structural check across all scrubbed Tier-2 and Tier-3 attributes (including expression indexes)
  for (const rel of shape.relations) {
    for (const attr of rel.attributes) {
      auditAttribute(`${rel.schemaname}.${rel.relname}.${attr.attname}`, attr);
    }
    for (const idx of rel.indexes ?? []) {
      for (const exprAttr of idx.expression_attributes ?? []) {
        auditAttribute(`${rel.schemaname}.${idx.indexname}.${exprAttr.attname}`, exprAttr);
      }
    }
  }

  return leaks;
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function scoreBenchmark(
  pairs: QueryComparison[],
  hypopgChecks: HypoPgComparison[],
  piiLeaks: string[],
  hookSizeBytes: number,
  hydrationWarnings: string[] = [],
  rlsWarningVerified: boolean | null = null
): Gate1Scorecard {
  const totalQueries = pairs.length;
  const planClassMatchCount = pairs.filter((p) => p.planClassMatch).length;
  const planClassMatchRate = totalQueries > 0 ? planClassMatchCount / totalQueries : 0;

  const highPairs = pairs.filter((p) => p.confidence === 'HIGH');
  const highConfidenceCount = highPairs.length;
  const highConfidenceMatchCount = highPairs.filter((p) => p.planClassMatch).length;
  const highConfidenceMatchRate =
    highConfidenceCount > 0 ? highConfidenceMatchCount / highConfidenceCount : 1;

  const truthIndexed = pairs.filter((p) => p.truthScanClass !== 'SEQ_SCAN');
  const truthIndexedCount = truthIndexed.length;
  const falsePositiveSeqScanCount = truthIndexed.filter(
    (p) => p.shadowScanClass === 'SEQ_SCAN'
  ).length;
  const falsePositiveSeqScanRate =
    truthIndexedCount > 0 ? falsePositiveSeqScanCount / truthIndexedCount : 0;

  const catEPairs = pairs.filter((p) => p.category === 'E');
  const catETruthSeq = catEPairs.filter((p) => p.truthScanClass === 'SEQ_SCAN');
  const catETotal = catETruthSeq.length;
  const catERecallCount = catETruthSeq.filter((p) => p.shadowScanClass === 'SEQ_SCAN').length;
  const catERecallRate = catETotal > 0 ? catERecallCount / catETotal : 0;

  const hypopgTotal = hypopgChecks.length;
  const hypopgAgreementCount = hypopgChecks.filter((h) => h.agreed).length;
  const hypopgAgreementRate = hypopgTotal > 0 ? hypopgAgreementCount / hypopgTotal : 1;

  const absLogRatios = pairs
    .filter((p) => p.truthTotalCost > 0 && p.shadowTotalCost > 0)
    .map((p) => Math.abs(Math.log10(p.shadowTotalCost / p.truthTotalCost)));
  const medianAbsLog10CostRatio = computeMedian(absLogRatios);

  const failureReasons: string[] = [];
  if (planClassMatchRate < 0.85) {
    failureReasons.push(
      `Plan-Class Match ${(planClassMatchRate * 100).toFixed(1)}% < 85.0% threshold`
    );
  }
  if (highConfidenceCount > 0 && highConfidenceMatchRate < 0.9) {
    failureReasons.push(
      `HIGH-Confidence Match ${(highConfidenceMatchRate * 100).toFixed(1)}% < 90.0% threshold`
    );
  }
  if (falsePositiveSeqScanRate >= 0.1) {
    failureReasons.push(
      `False-Positive Seq Scan Rate ${(falsePositiveSeqScanRate * 100).toFixed(1)}% >= 10.0% threshold`
    );
  }
  if (catETotal === 0) {
    failureReasons.push('Category E produced 0 ground-truth SEQ_SCAN regressions');
  } else if (catERecallRate < 0.9) {
    failureReasons.push(
      `Category E Regression Recall ${(catERecallRate * 100).toFixed(1)}% (${catERecallCount}/${catETotal}) < 90.0% threshold`
    );
  }
  if (hypopgTotal > 0 && hypopgAgreementRate < 0.9) {
    failureReasons.push(
      `HypoPG Fix Agreement ${(hypopgAgreementRate * 100).toFixed(1)}% (${hypopgAgreementCount}/${hypopgTotal}) < 90.0% threshold`
    );
  }
  if (hookSizeBytes <= HOOK_MIN_BYTES) {
    failureReasons.push(
      `HypoPG hook size ${hookSizeBytes} bytes <= ${HOOK_MIN_BYTES} bytes (check session_preload_libraries = 'pg_regresql, hypopg' ordering)`
    );
  }
  if (piiLeaks.length > 0) {
    failureReasons.push(`Zero-PII audit failed with ${piiLeaks.length} leak(s): ${piiLeaks.join(', ')}`);
  }
  if (hydrationWarnings.length > 0) {
    failureReasons.push(
      `Shadow hydration emitted ${hydrationWarnings.length} PostgreSQL WARNING(s)`
    );
  }
  if (rlsWarningVerified === false) {
    failureReasons.push(
      'RLS blocked-stats self-check (pgshape_reader) failed to emit MISSING_STATS_DUE_TO_RLS + LOW confidence'
    );
  }

  return {
    totalQueries,
    planClassMatchCount,
    planClassMatchRate,
    highConfidenceCount,
    highConfidenceMatchCount,
    highConfidenceMatchRate,
    truthIndexedCount,
    falsePositiveSeqScanCount,
    falsePositiveSeqScanRate,
    catETotal,
    catERecallCount,
    catERecallRate,
    hypopgTotal,
    hypopgAgreementCount,
    hypopgAgreementRate,
    medianAbsLog10CostRatio,
    piiLeakCount: piiLeaks.length,
    piiLeaks,
    hookSizeBytes,
    hydrationWarnings,
    rlsWarningVerified,
    gate1Passed: failureReasons.length === 0,
    failureReasons,
  };
}

export function formatScorecardMarkdown(scorecard: Gate1Scorecard): string {
  const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;
  const status = scorecard.gate1Passed ? 'PASS' : 'FAIL';

  const lines = [
    `# PGShape Week-1 Gate 1 Accuracy Benchmark — **${status}**`,
    '',
    '| Metric | Result | Target | Status |',
    '| :--- | :---: | :---: | :---: |',
    `| Plan-Class Match (All ${scorecard.totalQueries}) | ${pct(scorecard.planClassMatchRate)} (${scorecard.planClassMatchCount}/${scorecard.totalQueries}) | >= 85.0% | ${scorecard.planClassMatchRate >= 0.85 ? 'PASS' : 'FAIL'} |`,
    `| Plan-Class Match (HIGH Confidence) | ${pct(scorecard.highConfidenceMatchRate)} (${scorecard.highConfidenceMatchCount}/${scorecard.highConfidenceCount}) | >= 90.0% | ${scorecard.highConfidenceMatchRate >= 0.9 ? 'PASS' : 'FAIL'} |`,
    `| False-Positive Seq Scan Rate | ${pct(scorecard.falsePositiveSeqScanRate)} (${scorecard.falsePositiveSeqScanCount}/${scorecard.truthIndexedCount}) | < 10.0% | ${scorecard.falsePositiveSeqScanRate < 0.1 ? 'PASS' : 'FAIL'} |`,
    `| Category E Regression Recall | ${pct(scorecard.catERecallRate)} (${scorecard.catERecallCount}/${scorecard.catETotal}) | >= 90.0% | ${scorecard.catERecallRate >= 0.9 ? 'PASS' : 'FAIL'} |`,
    `| HypoPG Fix Agreement | ${pct(scorecard.hypopgAgreementRate)} (${scorecard.hypopgAgreementCount}/${scorecard.hypopgTotal}) | >= 90.0% | ${scorecard.hypopgAgreementRate >= 0.9 ? 'PASS' : 'FAIL'} |`,
    `| HypoPG 0-Row Virtual Index Size | ${scorecard.hookSizeBytes.toLocaleString('en-US')} bytes | > 1,048,576 bytes | ${scorecard.hookSizeBytes > HOOK_MIN_BYTES ? 'PASS' : 'FAIL'} |`,
    `| Zero-PII Leak Audit | ${scorecard.piiLeakCount} leaks | 0 leaks | ${scorecard.piiLeakCount === 0 ? 'PASS' : 'FAIL'} |`,
    `| Shadow Hydration PG Warnings | ${scorecard.hydrationWarnings.length} warnings | 0 warnings | ${scorecard.hydrationWarnings.length === 0 ? 'PASS' : 'FAIL'} |`,
    `| Median |log10(shadow_cost / truth_cost)| | ${scorecard.medianAbsLog10CostRatio.toFixed(3)} | diagnostic | INFO |`,
  ];

  if (scorecard.rlsWarningVerified !== null) {
    lines.push(
      `| RLS Blocked-Stats Self-Check (pgshape_reader) | ${scorecard.rlsWarningVerified ? 'DETECTED + LOW' : 'MISSED'} | DETECTED + LOW | ${scorecard.rlsWarningVerified ? 'PASS' : 'FAIL'} |`
    );
  }

  if (scorecard.failureReasons.length > 0) {
    lines.push('', '## Failure Reasons');
    for (const reason of scorecard.failureReasons) {
      lines.push(`- ${reason}`);
    }
  }

  return lines.join('\n') + '\n';
}

async function explainTruth(client: PgQueryClient, sql: string): Promise<ExplainPlanSummary> {
  const cleanSql = sql.trim().replace(/;+\s*$/, '');
  const res = await client.query<Record<string, unknown>>(
    `EXPLAIN (FORMAT JSON) ${cleanSql}`
  );
  const raw = res.rows[0]?.['QUERY PLAN'] ?? Object.values(res.rows[0] ?? {})[0];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return extractPlanSummary(parsed);
}

function isPlanClassMatch(
  truth: ExplainPlanSummary,
  shadow: ExplainPlanSummary
): boolean {
  const scanMatches =
    truth.primaryScanClass === shadow.primaryScanClass ||
    (truth.primaryScanClass === 'INDEX_ONLY_SCAN' && shadow.primaryScanClass === 'INDEX_SCAN') ||
    (truth.primaryScanClass === 'INDEX_SCAN' && shadow.primaryScanClass === 'INDEX_ONLY_SCAN');
  return scanMatches;
}

export async function runBenchmark(opts: BenchOptions): Promise<FullBenchmarkReport> {
  const ddlSql = readFileSync(opts.schemaPath, 'utf8');
  const queries = JSON.parse(readFileSync(opts.queriesPath, 'utf8')) as BenchmarkQuerySpec[];
  const forbidden = opts.forbiddenPiiValues ?? DEFAULT_PII_SENTINELS;

  const truthClient = new Client({ connectionString: opts.truthUrl });
  const shadowClient = new Client({ connectionString: opts.shadowUrl });

  await truthClient.connect();
  await shadowClient.connect();

  try {
    // 1. Collect Zero-PII .pgshape from Truth (read-only catalogs; opt in to synthetic benchmark enums)
    const shape = await collectPgShape(truthClient, ['public'], { allowExactEnums: true });
    if (opts.shapeOutPath) {
      writeFileSync(opts.shapeOutPath, JSON.stringify(shape, null, 2), 'utf8');
    }

    // Optional RLS self-check using non-BYPASSRLS pgshape_reader role
    let rlsWarningVerified: boolean | null = null;
    if (opts.readerUrl) {
      const readerClient = new Client({ connectionString: opts.readerUrl });
      await readerClient.connect();
      try {
        const readerShape = await collectPgShape(readerClient, ['public']);
        const hasRlsWarning = readerShape.warnings.some(
          (w) => w.code === 'MISSING_STATS_DUE_TO_RLS' && w.table === 'rls_secrets'
        );
        const rlsConf = computeConfidence(
          'SELECT id, secret_name FROM rls_secrets WHERE org_id = 42',
          ['rls_secrets'],
          readerShape
        );
        rlsWarningVerified = hasRlsWarning && rlsConf.badge === 'LOW';
      } finally {
        await readerClient.end();
      }
    }

    // 2. Zero-PII Leak Audit
    const piiLeaks = auditZeroPiiLeaks(shape, forbidden);

    // 3. Hydrate 0-row Shadow Postgres + verify pg_regresql -> hypopg hook order
    const hydration = await hydrateShadow(shadowClient, ddlSql, shape, {
      verifyHookOrder: true,
      hookCheckTable: { schema: 'public', table: 'orders', indexColumn: 'order_number' },
    });

    // 4. Execute all 50 queries on Truth vs Shadow
    const comparisons: QueryComparison[] = [];
    for (const q of queries) {
      const truthPlan = await explainTruth(truthClient, q.sql);
      const mode = q.tenant_profile === 'hot' ? 'hot_tenant' : 'typical';
      const shadowRes = await explainDualPass(shadowClient, q.sql, shape, { mode });
      const shadowPlan = shadowRes.effective;

      comparisons.push({
        id: q.id,
        category: q.category,
        confidence: shadowRes.parameterized.confidence.badge,
        truthScanClass: truthPlan.primaryScanClass,
        shadowScanClass: shadowPlan.primaryScanClass,
        truthJoinClass: truthPlan.primaryJoinClass,
        shadowJoinClass: shadowPlan.primaryJoinClass,
        truthTotalCost: truthPlan.totalCost,
        shadowTotalCost: shadowPlan.totalCost,
        planClassMatch: isPlanClassMatch(truthPlan, shadowPlan),
        hotTenantFlip: shadowRes.hotTenantFlip,
      });
    }

    // 5. Verify HypoPG index recommendations on Shadow vs Real Index (inside rolled-back tx) on Truth
    const hypopgChecks: HypoPgComparison[] = [];
    for (const q of queries) {
      if (!q.hypopg_fix_ddl) continue;
      const targetSql = q.hypopg_rewritten_sql ?? q.sql;
      const mode = q.tenant_profile === 'hot' ? 'hot_tenant' : 'typical';

      const shadowFix = await verifyHypoPgFix(shadowClient, targetSql, q.hypopg_fix_ddl, shape, {
        mode,
      });

      const truthBefore = await explainTruth(truthClient, targetSql);
      let truthAfter = truthBefore;
      await truthClient.query('BEGIN');
      try {
        await truthClient.query(q.hypopg_fix_ddl);
        truthAfter = await explainTruth(truthClient, targetSql);
      } finally {
        await truthClient.query('ROLLBACK');
      }

      const truthImproved =
        truthAfter.totalCost < truthBefore.totalCost * 0.75 ||
        (truthBefore.primaryScanClass === 'SEQ_SCAN' && truthAfter.primaryScanClass !== 'SEQ_SCAN');
      const shadowImproved =
        shadowFix.indexUsed &&
        (shadowFix.costReductionPct > 25 ||
          (shadowFix.before.primaryScanClass === 'SEQ_SCAN' &&
            shadowFix.after.primaryScanClass !== 'SEQ_SCAN'));

      hypopgChecks.push({
        queryId: q.id,
        candidateDdl: q.hypopg_fix_ddl,
        truthBeforeCost: truthBefore.totalCost,
        truthAfterCost: truthAfter.totalCost,
        truthImproved,
        shadowBeforeCost: shadowFix.before.totalCost,
        shadowAfterCost: shadowFix.after.totalCost,
        shadowImproved,
        agreed: truthImproved === shadowImproved,
      });
    }

    const scorecard = scoreBenchmark(
      comparisons,
      hypopgChecks,
      piiLeaks,
      hydration.hypopgHookSizeBytes ?? 0,
      hydration.warnings,
      rlsWarningVerified
    );

    const report: FullBenchmarkReport = {
      generated_at: new Date().toISOString(),
      scorecard,
      hydration,
      comparisons,
      hypopgChecks,
    };

    if (opts.reportOutPath) {
      writeFileSync(opts.reportOutPath, JSON.stringify(report, null, 2), 'utf8');
    }
    if (opts.summaryOutPath) {
      writeFileSync(opts.summaryOutPath, formatScorecardMarkdown(scorecard), 'utf8');
    }

    return report;
  } finally {
    await truthClient.end();
    await shadowClient.end();
  }
}
