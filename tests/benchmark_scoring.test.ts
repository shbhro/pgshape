import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  auditZeroPiiLeaks,
  formatScorecardMarkdown,
  scoreBenchmark,
  type BenchmarkQuerySpec,
  type HypoPgComparison,
  type QueryComparison,
} from '../src/benchmark';
import { scrubAttribute } from '../src/scrubber';
import { parameterizeQuery } from '../src/parameterizer';
import type { PgShapeV1, PlannerGucs } from '../src/schema';

const SAMPLE_GUCS: PlannerGucs = {
  random_page_cost: '1.1',
  seq_page_cost: '1',
  effective_cache_size: '4GB',
  work_mem: '16MB',
  cpu_tuple_cost: '0.01',
  cpu_index_tuple_cost: '0.005',
  cpu_operator_cost: '0.0025',
  max_parallel_workers_per_gather: '2',
  parallel_tuple_cost: '0.1',
  parallel_setup_cost: '1000',
  default_statistics_target: '100',
  jit: 'off',
};

function makeCleanShape(): PgShapeV1 {
  const scrubbedEmail = scrubAttribute({
    schemaname: 'public',
    tablename: 'users',
    attname: 'email',
    data_type: 'text',
    udt_name: 'text',
    typtype: 'b',
    atttypmod: -1,
    null_frac: 0,
    avg_width: 28,
    n_distinct: -1,
    most_common_vals: ['alice.secret@acmecorp.invalid'],
    most_common_freqs: [0.05],
    histogram_bounds: ['a@acmecorp.invalid', 'z@acmecorp.invalid'],
    correlation: 0.1,
  });

  return {
    version: '1.0',
    captured_at: '2026-12-10T00:00:00Z',
    pg_major_version: 18,
    pg_server_version: '18.1',
    planner_gucs: SAMPLE_GUCS,
    warnings: [],
    relations: [
      {
        schemaname: 'public',
        relname: 'users',
        relpages: 1000,
        reltuples: 200000,
        relallvisible: 1000,
        rls_enabled: false,
        rls_blocked_stats: false,
        extended_stats_present: [],
        indexes: [],
        attributes: [scrubbedEmail],
      },
    ],
  };
}

function makePassingPairs(): QueryComparison[] {
  const pairs: QueryComparison[] = [];
  const categories: Array<'A' | 'B' | 'C' | 'D' | 'E'> = ['A', 'B', 'C', 'D', 'E'];

  for (const cat of categories) {
    for (let i = 1; i <= 10; i++) {
      const id = `${cat}${String(i).padStart(2, '0')}`;
      const isCatE = cat === 'E';
      pairs.push({
        id,
        category: cat,
        confidence: cat === 'D' && i >= 9 ? 'LOW' : 'HIGH',
        truthScanClass: isCatE ? 'SEQ_SCAN' : 'INDEX_SCAN',
        shadowScanClass: isCatE ? 'SEQ_SCAN' : 'INDEX_SCAN',
        truthJoinClass: cat === 'C' ? 'HASH_JOIN' : null,
        shadowJoinClass: cat === 'C' ? 'HASH_JOIN' : null,
        truthTotalCost: isCatE ? 50000 : 120,
        shadowTotalCost: isCatE ? 48000 : 125,
        planClassMatch: true,
        hotTenantFlip: false,
      });
    }
  }
  return pairs;
}

function makePassingHypoChecks(): HypoPgComparison[] {
  return ['E01', 'E02', 'E03', 'E08', 'D05'].map((queryId) => ({
    queryId,
    candidateDdl: `CREATE INDEX ON public.orders (col_${queryId})`,
    truthBeforeCost: 50000,
    truthAfterCost: 15,
    truthImproved: true,
    shadowBeforeCost: 49000,
    shadowAfterCost: 16,
    shadowImproved: true,
    agreed: true,
  }));
}

describe('Task 5: Zero-PII Auditor & Gate-1 Benchmark Scorer (benchmark.ts)', () => {
  it('1. auditZeroPiiLeaks catches leaked raw email/IP/SKU and passes cleanly on scrubbed output', () => {
    const forbidden = [
      'alice.secret@acmecorp.invalid',
      '10.77.88.99',
      'SKU-TOPSECRET-999',
      'do_not_leak_999',
    ];

    const clean = makeCleanShape();
    expect(auditZeroPiiLeaks(clean, forbidden)).toEqual([]);

    const leaky: PgShapeV1 = JSON.parse(JSON.stringify(clean));
    leaky.relations[0].attributes[0].most_common_vals = ['alice.secret@acmecorp.invalid'];
    leaky.warnings.push({
      code: 'UNSUPPORTED_TYPE_DROPPED',
      schema: 'public',
      table: 'order_items',
      detail: 'leaked SKU-TOPSECRET-999 and 10.77.88.99',
    });

    const leaks = auditZeroPiiLeaks(leaky, forbidden);
    expect(leaks).toContain('alice.secret@acmecorp.invalid');
    expect(leaks).toContain('SKU-TOPSECRET-999');
    expect(leaks).toContain('10.77.88.99');
    expect(leaks).not.toContain('do_not_leak_999');
  });

  it('2. scoreBenchmark computes exact Gate-1 metrics and fails if ANY threshold is missed', () => {
    const passScore = scoreBenchmark(
      makePassingPairs(),
      makePassingHypoChecks(),
      [],
      44_957_696
    );
    expect(passScore.gate1Passed).toBe(true);
    expect(passScore.failureReasons).toEqual([]);
    expect(passScore.planClassMatchRate).toBe(1);
    expect(passScore.highConfidenceMatchRate).toBe(1);
    expect(passScore.falsePositiveSeqScanRate).toBe(0);
    expect(passScore.catERecallRate).toBe(1);
    expect(passScore.hypopgAgreementRate).toBe(1);
    expect(passScore.medianAbsLog10CostRatio).toBeLessThan(0.05);
    expect(passScore.piiLeakCount).toBe(0);
    expect(passScore.hookSizeBytes).toBe(44_957_696);

    const md = formatScorecardMarkdown(passScore);
    expect(md).toContain('Gate 1');
    expect(md).toContain('PASS');

    // Fail: hookSizeBytes <= 1,048,576 (smgrnblocks / reversed hook order catch)
    const hookFail = scoreBenchmark(makePassingPairs(), makePassingHypoChecks(), [], 8192);
    expect(hookFail.gate1Passed).toBe(false);
    expect(hookFail.failureReasons.some((r) => r.includes('1048576'))).toBe(true);

    // Fail: PII leak > 0
    const piiFail = scoreBenchmark(
      makePassingPairs(),
      makePassingHypoChecks(),
      ['alice.secret@acmecorp.invalid'],
      44_957_696
    );
    expect(piiFail.gate1Passed).toBe(false);
    expect(piiFail.failureReasons.some((r) => r.toLowerCase().includes('pii'))).toBe(true);

    // Fail: Cat E recall < 90% (8/10)
    const catEFailPairs = makePassingPairs();
    catEFailPairs.find((p) => p.id === 'E01')!.shadowScanClass = 'INDEX_SCAN';
    catEFailPairs.find((p) => p.id === 'E01')!.planClassMatch = false;
    catEFailPairs.find((p) => p.id === 'E02')!.shadowScanClass = 'INDEX_SCAN';
    catEFailPairs.find((p) => p.id === 'E02')!.planClassMatch = false;
    const catEFail = scoreBenchmark(catEFailPairs, makePassingHypoChecks(), [], 44_957_696);
    expect(catEFail.catERecallRate).toBeCloseTo(0.8);
    expect(catEFail.gate1Passed).toBe(false);

    // Fail: FP Seq Scan >= 10% (4 out of 40 indexed truth queries misclassified as SEQ_SCAN)
    const fpPairs = makePassingPairs();
    for (const id of ['A01', 'A02', 'A03', 'A04']) {
      const p = fpPairs.find((x) => x.id === id)!;
      p.shadowScanClass = 'SEQ_SCAN';
      p.planClassMatch = false;
    }
    const fpFail = scoreBenchmark(fpPairs, makePassingHypoChecks(), [], 44_957_696);
    expect(fpFail.falsePositiveSeqScanRate).toBeCloseTo(0.1);
    expect(fpFail.gate1Passed).toBe(false);

    // Fail: HypoPG agreement < 90% (4/5 = 80%)
    const hypoFailChecks = makePassingHypoChecks();
    hypoFailChecks[0].agreed = false;
    const hypoFail = scoreBenchmark(makePassingPairs(), hypoFailChecks, [], 44_957_696);
    expect(hypoFail.hypopgAgreementRate).toBeCloseTo(0.8);
    expect(hypoFail.gate1Passed).toBe(false);
  });

  it('3. bench/queries.json has exactly 50 unique queries (10 per category A-E) and required HypoPG DDLs', () => {
    const queriesPath = resolve(process.cwd(), 'bench', 'queries.json');
    const raw = readFileSync(queriesPath, 'utf8');
    const queries = JSON.parse(raw) as BenchmarkQuerySpec[];

    expect(Array.isArray(queries)).toBe(true);
    expect(queries).toHaveLength(50);

    const ids = new Set(queries.map((q) => q.id));
    expect(ids.size).toBe(50);

    for (const cat of ['A', 'B', 'C', 'D', 'E'] as const) {
      const catQueries = queries.filter((q) => q.category === cat);
      expect(catQueries).toHaveLength(10);
    }

    for (const q of queries) {
      expect(q.sql.trim().length).toBeGreaterThan(10);
      expect(q.description.trim().length).toBeGreaterThan(5);
    }

    for (const requiredFixId of ['E01', 'E02', 'E03', 'E08', 'D05']) {
      const q = queries.find((x) => x.id === requiredFixId);
      expect(q, `Missing query ${requiredFixId}`).toBeDefined();
      expect(q!.hypopg_fix_ddl).toMatch(/^CREATE\s+INDEX\b/i);
    }

    const e08 = queries.find((x) => x.id === 'E08')!;
    expect(e08.hypopg_rewritten_sql).toBeDefined();
    expect(e08.hypopg_rewritten_sql!.trim().length).toBeGreaterThan(10);
  });

  it('4. parameterizeQuery parses all 50 bench/queries.json SQL statements without AST fallback errors', () => {
    const queriesPath = resolve(process.cwd(), 'bench', 'queries.json');
    const queries = JSON.parse(readFileSync(queriesPath, 'utf8')) as BenchmarkQuerySpec[];
    const shape = makeCleanShape();

    const failedIds: string[] = [];
    for (const q of queries) {
      const res = parameterizeQuery(q.sql, shape);
      if (res.confidence.reasons.some((r) => r.includes('AST parser could not parse'))) {
        failedIds.push(`${q.id}: ${q.sql}`);
      }
      if (q.hypopg_rewritten_sql) {
        const rw = parameterizeQuery(q.hypopg_rewritten_sql, shape);
        if (rw.confidence.reasons.some((r) => r.includes('AST parser could not parse'))) {
          failedIds.push(`${q.id} (rewritten): ${q.hypopg_rewritten_sql}`);
        }
      }
    }

    expect(failedIds).toEqual([]);
  });

  it('5. Final-review regressions: seed.sql integer array casts, Cat. E TP/(TP+FN) recall, RLS gate fail, and structural PII scan', () => {
    // Critical #1: bench/seed.sql must cast bigint generate_series array subscripts to ::integer
    const seedSql = readFileSync(resolve(process.cwd(), 'bench', 'seed.sql'), 'utf8');
    expect(seedSql).not.toMatch(/\[1 \+ \(g % \d+\)\]/);

    // Critical #2: scoreBenchmark uses TP / (TP + FN) over Truth SEQ_SCAN Cat. E queries (not all 10)
    const skipScanPairs = makePassingPairs();
    skipScanPairs.find((p) => p.id === 'E04')!.truthScanClass = 'INDEX_SCAN';
    skipScanPairs.find((p) => p.id === 'E04')!.shadowScanClass = 'INDEX_SCAN';
    skipScanPairs.find((p) => p.id === 'E05')!.truthScanClass = 'INDEX_SCAN';
    skipScanPairs.find((p) => p.id === 'E05')!.shadowScanClass = 'INDEX_SCAN';
    const skipScore = scoreBenchmark(skipScanPairs, makePassingHypoChecks(), [], 44_957_696);
    expect(skipScore.catETotal).toBe(8);
    expect(skipScore.catERecallRate).toBe(1);
    expect(skipScore.gate1Passed).toBe(true);

    // Critical #2: E04 and E05 in bench/queries.json must target unindexed columns (immune to PG 18 skip scan)
    const queries = JSON.parse(
      readFileSync(resolve(process.cwd(), 'bench', 'queries.json'), 'utf8')
    ) as BenchmarkQuerySpec[];
    const e04 = queries.find((q) => q.id === 'E04')!;
    const e05 = queries.find((q) => q.id === 'E05')!;
    expect(e04.sql).toContain('unit_price_cents');
    expect(e05.sql).toContain('ip_address');

    // Important #1: E08 rewritten SQL uses tight 1-hour window + LIMIT for unambiguous HypoPG gain
    const e08 = queries.find((q) => q.id === 'E08')!;
    expect(e08.hypopg_rewritten_sql).toContain('LIMIT');

    // Important #2: rlsWarningVerified === false must fail Gate 1
    const rlsFail = scoreBenchmark(
      makePassingPairs(),
      makePassingHypoChecks(),
      [],
      44_957_696,
      [],
      false
    );
    expect(rlsFail.gate1Passed).toBe(false);
    expect(rlsFail.failureReasons.some((r) => r.toLowerCase().includes('rls'))).toBe(true);

    // Important #3: structural PII leak scan catches non-sentinel raw email/SKU/IP and low int8 org_id
    const leakyNonSentinel = makeCleanShape();
    leakyNonSentinel.relations[0].attributes[0].most_common_vals = ['user42@tenant1.example'];
    const structuralLeaks = auditZeroPiiLeaks(leakyNonSentinel, []);
    expect(structuralLeaks.length).toBeGreaterThan(0);
  });
});
