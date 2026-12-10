import { describe, expect, it } from 'vitest';
import {
  PLANNER_GUC_KEYS,
  validatePgShape,
  type AttributeStats,
  type PgShapeV1,
  type PlannerGucs,
  type RawPgStatRow,
} from '../src/schema';
import { SENSITIVE_COLUMN_DENY_REGEX, scrubAttribute } from '../src/scrubber';

function makeValidGucs(): PlannerGucs {
  return {
    random_page_cost: '1.1',
    seq_page_cost: '1',
    effective_cache_size: '4GB',
    work_mem: '4MB',
    cpu_tuple_cost: '0.01',
    cpu_index_tuple_cost: '0.005',
    cpu_operator_cost: '0.0025',
    max_parallel_workers_per_gather: '2',
    parallel_tuple_cost: '0.1',
    parallel_setup_cost: '1000',
    default_statistics_target: '100',
    jit: 'on',
  };
}

function makeShape(attributes: AttributeStats[]): PgShapeV1 {
  return {
    version: '1.0',
    captured_at: '2026-01-15T12:00:00Z',
    pg_major_version: 18,
    pg_server_version: '18.1',
    planner_gucs: makeValidGucs(),
    relations: [
      {
        schemaname: 'public',
        relname: 'orders',
        relpages: 1000,
        reltuples: 50000,
        relallvisible: 900,
        rls_enabled: false,
        rls_blocked_stats: false,
        extended_stats_present: [],
        indexes: [],
        attributes,
      },
    ],
    warnings: [],
  };
}

function makeRawRow(overrides: Partial<RawPgStatRow>): RawPgStatRow {
  return {
    schemaname: 'public',
    tablename: 'test_table',
    attname: 'col',
    data_type: 'text',
    udt_name: 'text',
    typtype: 'b',
    atttypmod: -1,
    null_frac: 0,
    avg_width: 16,
    n_distinct: 100,
    most_common_vals: null,
    most_common_freqs: null,
    histogram_bounds: null,
    correlation: 0.1,
    ...overrides,
  };
}

describe('PGShape v1 Data Model & Type-Tiered Zero-PII Scrubber', () => {
  describe('1. Tier-1 Exact: pg_enum and bool preserved verbatim', () => {
    it('preserves pg_enum (order_status) MCVs and freqs verbatim with tier1_exact', () => {
      const raw = makeRawRow({
        tablename: 'orders',
        attname: 'status',
        data_type: 'USER-DEFINED',
        udt_name: 'order_status',
        typtype: 'e',
        enum_labels: ['pending', 'paid', 'shipped', 'delivered', 'cancelled', 'refunded'],
        null_frac: 0,
        avg_width: 4,
        n_distinct: 6,
        most_common_vals: ['delivered', 'paid', 'pending', 'shipped', 'cancelled', 'refunded'],
        most_common_freqs: [0.45, 0.25, 0.12, 0.1, 0.05, 0.03],
        histogram_bounds: null,
        correlation: 0.2,
      });

      const scrubbed = scrubAttribute(raw);

      expect(scrubbed.scrub_tier).toBe('tier1_exact');
      expect(scrubbed.most_common_vals).toEqual([
        'delivered',
        'paid',
        'pending',
        'shipped',
        'cancelled',
        'refunded',
      ]);
      expect(scrubbed.most_common_freqs).toEqual([0.45, 0.25, 0.12, 0.1, 0.05, 0.03]);
      expect(scrubbed.histogram_bounds).toBeNull();
      expect(scrubbed.mcv_token_map_hint).toEqual({
        hot_top1: 'delivered',
        cold_synthetic: null,
        top1_freq: 0.45,
      });
      expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);
    });

    it('preserves bool columns verbatim with tier1_exact', () => {
      const raw = makeRawRow({
        tablename: 'users',
        attname: 'is_verified',
        data_type: 'boolean',
        udt_name: 'bool',
        typtype: 'b',
        null_frac: 0.01,
        avg_width: 1,
        n_distinct: 2,
        most_common_vals: ['t', 'f'],
        most_common_freqs: [0.85, 0.14],
        histogram_bounds: null,
        correlation: 0.72,
      });

      const scrubbed = scrubAttribute(raw);

      expect(scrubbed.scrub_tier).toBe('tier1_exact');
      expect(scrubbed.most_common_vals).toEqual(['t', 'f']);
      expect(scrubbed.most_common_freqs).toEqual([0.85, 0.14]);
      expect(scrubbed.mcv_token_map_hint).toEqual({
        hot_top1: 't',
        cold_synthetic: null,
        top1_freq: 0.85,
      });
      expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);
    });
  });

  describe('2. Tier-1 Coarsened: timestamptz / timestamp / date', () => {
    it('coarsens timestamptz histogram to hour, deduplicates strictly ascending bounds, and passes validatePgShape', () => {
      const raw = makeRawRow({
        tablename: 'events',
        attname: 'occurred_at',
        data_type: 'timestamp with time zone',
        udt_name: 'timestamptz',
        null_frac: 0.02,
        avg_width: 8,
        n_distinct: -0.95,
        most_common_vals: ['2026-01-10 08:14:22.123456+00'],
        most_common_freqs: [0.05],
        histogram_bounds: [
          '2026-01-10 08:05:11+00',
          '2026-01-10 08:22:45+00', // collapses into same hour as MCV 08:00 -> excluded
          '2026-01-10 09:11:03+00',
          '2026-01-10 09:20:55+00', // duplicate hour 09:00 -> deduplicated
          '2026-01-10 11:45:12+00', // rounds to 12:00
          '2026-01-11 03:10:00+00',
        ],
        correlation: 0.98,
      });

      const scrubbed = scrubAttribute(raw);

      expect(scrubbed.scrub_tier).toBe('tier1_coarsened');
      expect(scrubbed.histogram_bounds).not.toBeNull();
      expect(scrubbed.histogram_bounds!.length).toBeGreaterThanOrEqual(2);
      for (const bound of scrubbed.histogram_bounds!) {
        expect(bound).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/);
      }
      // Strictly ascending
      for (let i = 1; i < scrubbed.histogram_bounds!.length; i++) {
        expect(Date.parse(scrubbed.histogram_bounds![i - 1])).toBeLessThan(
          Date.parse(scrubbed.histogram_bounds![i])
        );
      }
      // Disjoint from MCVs
      if (scrubbed.most_common_vals) {
        const mcvSet = new Set(scrubbed.most_common_vals);
        for (const bound of scrubbed.histogram_bounds!) {
          expect(mcvSet.has(bound)).toBe(false);
        }
      }
      expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);
    });

    it('coarsens date columns to YYYY-MM-DD and sets histogram_bounds to null if < 2 distinct bounds remain', () => {
      const raw = makeRawRow({
        attname: 'birth_date',
        data_type: 'date',
        udt_name: 'date',
        histogram_bounds: ['2026-01-10', '2026-01-10'],
      });

      const scrubbed = scrubAttribute(raw);
      expect(scrubbed.scrub_tier).toBe('tier1_coarsened');
      expect(scrubbed.histogram_bounds).toBeNull();
      expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);
    });
  });

  describe('3. Tier-2 Synthetic: text email completely stripped while preserving stats', () => {
    it('replaces email values with synthetic tokens, preserves freqs/n_distinct, and leaks zero raw substrings', () => {
      const rawEmails = ['alice@acme-corp.io', 'bob.smith@secretbank.com', 'vip@megacorp.net'];
      const rawHistogram = [
        'aaron@alpha.org',
        'charlie@delta.io',
        'mallory@omega.net',
        'zoe@zeta.co',
      ];
      const raw = makeRawRow({
        tablename: 'users',
        attname: 'email',
        data_type: 'text',
        udt_name: 'text',
        null_frac: 0.005,
        avg_width: 28,
        n_distinct: -0.99,
        most_common_vals: rawEmails,
        most_common_freqs: [0.004, 0.003, 0.002],
        histogram_bounds: rawHistogram,
        correlation: -0.04,
      });

      const scrubbed = scrubAttribute(raw);

      expect(scrubbed.scrub_tier).toBe('tier2_synthetic');
      expect(scrubbed.most_common_vals).toEqual([
        '__pgshape_mcv_001',
        '__pgshape_mcv_002',
        '__pgshape_mcv_003',
      ]);
      expect(scrubbed.histogram_bounds).toEqual([
        '__pgshape_hb_0001',
        '__pgshape_hb_0002',
        '__pgshape_hb_0003',
        '__pgshape_hb_0004',
      ]);
      expect(scrubbed.most_common_freqs).toEqual([0.004, 0.003, 0.002]);
      expect(scrubbed.n_distinct).toBe(-0.99);
      expect(scrubbed.null_frac).toBe(0.005);
      expect(scrubbed.avg_width).toBe(28);
      expect(scrubbed.correlation).toBe(-0.04);
      expect(scrubbed.mcv_token_map_hint).toEqual({
        hot_top1: '__pgshape_mcv_001',
        cold_synthetic: '__pgshape_cold_0001',
        top1_freq: 0.004,
      });

      const serialized = JSON.stringify(scrubbed);
      for (const leak of ['alice', 'acme', 'bob', 'secretbank', 'megacorp', 'aaron', 'mallory', 'zoe', '@']) {
        expect(serialized).not.toContain(leak);
      }
      expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);
    });
  });

  describe('4. Tier-2 Synthetic: varchar(8) respects atttypmod = 12 (char_length <= 8)', () => {
    it('emits compact, strictly ascending, disjoint tokens with length <= 8 for varchar(8)', () => {
      const raw = makeRawRow({
        tablename: 'organizations',
        attname: 'country_code',
        data_type: 'character varying',
        udt_name: 'varchar',
        atttypmod: 12, // 8 + 4
        null_frac: 0,
        avg_width: 3,
        n_distinct: 40,
        most_common_vals: ['US', 'GB', 'DE', 'FR'],
        most_common_freqs: [0.4, 0.2, 0.1, 0.05],
        histogram_bounds: ['AU', 'BR', 'CA', 'JP', 'SG'],
        correlation: 0.05,
      });

      const scrubbed = scrubAttribute(raw);

      expect(scrubbed.scrub_tier).toBe('tier2_synthetic');
      expect(scrubbed.most_common_vals).toHaveLength(4);
      expect(scrubbed.histogram_bounds).toHaveLength(5);
      expect(scrubbed.mcv_token_map_hint.cold_synthetic).not.toBeNull();

      const allTokens = [
        ...scrubbed.most_common_vals!,
        ...scrubbed.histogram_bounds!,
        scrubbed.mcv_token_map_hint.cold_synthetic!,
      ];
      for (const token of allTokens) {
        expect(token.length).toBeLessThanOrEqual(8);
      }

      // Strictly ascending histogram bounds
      for (let i = 1; i < scrubbed.histogram_bounds!.length; i++) {
        expect(scrubbed.histogram_bounds![i - 1] < scrubbed.histogram_bounds![i]).toBe(true);
      }

      // Pairwise disjoint across MCVs, histogram bounds, and cold_synthetic
      expect(new Set(allTokens).size).toBe(allTokens.length);
      expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);
    });

    it('handles tight bpchar(3) (atttypmod = 7) without overflowing maxLen', () => {
      const raw = makeRawRow({
        attname: 'iso3',
        data_type: 'character',
        udt_name: 'bpchar',
        atttypmod: 7, // 3 + 4
        most_common_vals: ['USD', 'EUR'],
        most_common_freqs: [0.7, 0.2],
        histogram_bounds: ['AUD', 'CAD', 'GBP'],
      });

      const scrubbed = scrubAttribute(raw);
      expect(scrubbed.scrub_tier).toBe('tier2_synthetic');
      const allTokens = [
        ...scrubbed.most_common_vals!,
        ...scrubbed.histogram_bounds!,
        scrubbed.mcv_token_map_hint.cold_synthetic!,
      ];
      for (const token of allTokens) {
        expect(token.length).toBeLessThanOrEqual(3);
      }
      expect(new Set(allTokens).size).toBe(allTokens.length);
      expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);
    });
  });

  describe('5. Tier-2 multi-type coverage & Tier-3 jsonb dropped', () => {
    it('scrubs uuid, int8, int2, numeric, inet, bytea into PG type-valid, ascending, disjoint tokens and drops jsonb', () => {
      const uuidScrubbed = scrubAttribute(
        makeRawRow({
          attname: 'external_id',
          data_type: 'uuid',
          udt_name: 'uuid',
          most_common_vals: ['550e8400-e29b-41d4-a716-446655440000'],
          most_common_freqs: [0.01],
          histogram_bounds: [
            '11111111-1111-1111-1111-111111111111',
            '99999999-9999-9999-9999-999999999999',
          ],
        })
      );
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      expect(uuidScrubbed.scrub_tier).toBe('tier2_synthetic');
      expect(uuidScrubbed.most_common_vals![0]).toMatch(uuidRegex);
      expect(uuidScrubbed.histogram_bounds![0]).toMatch(uuidRegex);
      expect(uuidScrubbed.mcv_token_map_hint.cold_synthetic).toMatch(uuidRegex);
      expect(JSON.stringify(uuidScrubbed)).not.toContain('550e8400');

      const int8Scrubbed = scrubAttribute(
        makeRawRow({
          attname: 'org_id',
          data_type: 'bigint',
          udt_name: 'int8',
          most_common_vals: ['9876543210123'],
          most_common_freqs: [0.3],
          histogram_bounds: ['100', '5000000000', '9999999999999'],
        })
      );
      expect(int8Scrubbed.scrub_tier).toBe('tier2_synthetic');
      expect(int8Scrubbed.most_common_vals).toEqual(['1000001']);
      expect(int8Scrubbed.histogram_bounds).toEqual(['2000001', '2000002', '2000003']);
      expect(int8Scrubbed.mcv_token_map_hint.cold_synthetic).toBe('9000001');

      const int2Scrubbed = scrubAttribute(
        makeRawRow({
          attname: 'quantity',
          data_type: 'smallint',
          udt_name: 'int2',
          n_distinct: 120, // > 50 -> tier2_synthetic
          most_common_vals: ['1', '2', '5'],
          most_common_freqs: [0.5, 0.2, 0.1],
          histogram_bounds: ['3', '10', '200', '500'],
        })
      );
      expect(int2Scrubbed.scrub_tier).toBe('tier2_synthetic');
      for (const v of [
        ...int2Scrubbed.most_common_vals!,
        ...int2Scrubbed.histogram_bounds!,
        int2Scrubbed.mcv_token_map_hint.cold_synthetic!,
      ]) {
        const n = Number(v);
        expect(Number.isInteger(n)).toBe(true);
        expect(n).toBeLessThanOrEqual(32767);
        expect(n).toBeGreaterThanOrEqual(-32768);
      }

      const numericScrubbed = scrubAttribute(
        makeRawRow({
          attname: 'amount',
          data_type: 'numeric',
          udt_name: 'numeric',
          atttypmod: ((5 << 16) | 2) + 4, // numeric(5, 2) -> max 999.99
          most_common_vals: ['19.99', '49.99'],
          most_common_freqs: [0.25, 0.15],
          histogram_bounds: ['1.00', '25.50', '500.00'],
        })
      );
      expect(numericScrubbed.scrub_tier).toBe('tier2_synthetic');
      for (const v of [
        ...numericScrubbed.most_common_vals!,
        ...numericScrubbed.histogram_bounds!,
        numericScrubbed.mcv_token_map_hint.cold_synthetic!,
      ]) {
        expect(v).toMatch(/^-?\d+\.\d{2}$/);
        expect(Math.abs(Number(v))).toBeLessThanOrEqual(999.99);
      }

      const inetScrubbed = scrubAttribute(
        makeRawRow({
          attname: 'ip_address',
          data_type: 'inet',
          udt_name: 'inet',
          most_common_vals: ['203.111.222.10', '10.0.0.5'],
          most_common_freqs: [0.1, 0.05],
          histogram_bounds: ['1.2.3.4', '55.66.77.88', '199.199.199.199'],
        })
      );
      expect(inetScrubbed.scrub_tier).toBe('tier2_synthetic');
      expect(inetScrubbed.most_common_vals).toEqual(['192.0.2.1', '192.0.2.2']);
      expect(inetScrubbed.histogram_bounds).toEqual(['203.0.113.1', '203.0.113.2', '203.0.113.3']);
      expect(inetScrubbed.mcv_token_map_hint.cold_synthetic).toBe('198.51.100.250');
      expect(JSON.stringify(inetScrubbed)).not.toContain('203.111.222.10');

      const byteaScrubbed = scrubAttribute(
        makeRawRow({
          attname: 'token_bytes',
          data_type: 'bytea',
          udt_name: 'bytea',
          most_common_vals: ['\\xdeadbeef'],
          most_common_freqs: [0.05],
          histogram_bounds: ['\\x001122', '\\xaabbcc'],
        })
      );
      expect(byteaScrubbed.scrub_tier).toBe('tier2_synthetic');
      expect(byteaScrubbed.most_common_vals).toEqual(['\\x010001']);
      expect(byteaScrubbed.histogram_bounds).toEqual(['\\x020001', '\\x020002']);
      expect(byteaScrubbed.mcv_token_map_hint.cold_synthetic).toBe('\\x090001');
      expect(JSON.stringify(byteaScrubbed)).not.toContain('deadbeef');

      const jsonbScrubbed = scrubAttribute(
        makeRawRow({
          attname: 'metadata',
          data_type: 'jsonb',
          udt_name: 'jsonb',
          null_frac: 0.1,
          avg_width: 240,
          n_distinct: 5000,
          most_common_vals: ['{"secret":"hunter2"}'],
          most_common_freqs: [0.02],
          histogram_bounds: ['{"a":1}', '{"z":9}'],
          correlation: 0.01,
        })
      );
      expect(jsonbScrubbed.scrub_tier).toBe('tier3_dropped');
      expect(jsonbScrubbed.most_common_vals).toBeNull();
      expect(jsonbScrubbed.most_common_freqs).toBeNull();
      expect(jsonbScrubbed.histogram_bounds).toBeNull();
      expect(jsonbScrubbed.mcv_token_map_hint).toEqual({
        hot_top1: null,
        cold_synthetic: null,
        top1_freq: 0,
      });
      expect(jsonbScrubbed.null_frac).toBe(0.1);
      expect(jsonbScrubbed.avg_width).toBe(240);
      expect(jsonbScrubbed.n_distinct).toBe(5000);
      expect(JSON.stringify(jsonbScrubbed)).not.toContain('hunter2');

      const arrayScrubbed = scrubAttribute(
        makeRawRow({
          attname: 'tags',
          data_type: 'ARRAY',
          udt_name: '_text',
          most_common_vals: ['{vip,internal}'],
          most_common_freqs: [0.2],
          histogram_bounds: null,
        })
      );
      expect(arrayScrubbed.scrub_tier).toBe('tier3_dropped');
      expect(arrayScrubbed.most_common_vals).toBeNull();

      expect(
        validatePgShape(
          makeShape([
            uuidScrubbed,
            int8Scrubbed,
            int2Scrubbed,
            numericScrubbed,
            inetScrubbed,
            byteaScrubbed,
            jsonbScrubbed,
            arrayScrubbed,
          ])
        )
      ).toEqual([]);
    });
  });

  describe('6. Tier-1 deny-regex forces sensitive low-card int4 into tier2_synthetic', () => {
    it('routes user_pin (n_distinct = 10) to tier2_synthetic while keeping status_code (n_distinct = 10) in tier1_exact', () => {
      expect(SENSITIVE_COLUMN_DENY_REGEX.test('user_pin')).toBe(true);
      expect(SENSITIVE_COLUMN_DENY_REGEX.test('customer_ssn')).toBe(true);
      expect(SENSITIVE_COLUMN_DENY_REGEX.test('member_age')).toBe(true);
      expect(SENSITIVE_COLUMN_DENY_REGEX.test('dob_year')).toBe(true);
      expect(SENSITIVE_COLUMN_DENY_REGEX.test('credit_score')).toBe(true);
      expect(SENSITIVE_COLUMN_DENY_REGEX.test('billing_zip')).toBe(true);
      expect(SENSITIVE_COLUMN_DENY_REGEX.test('status_code')).toBe(false);

      const userPin = scrubAttribute(
        makeRawRow({
          tablename: 'users',
          attname: 'user_pin',
          data_type: 'integer',
          udt_name: 'int4',
          n_distinct: 10,
          most_common_vals: ['1234', '4321', '9999'],
          most_common_freqs: [0.3, 0.2, 0.1],
          histogram_bounds: ['1000', '5000', '9000'],
        })
      );

      expect(userPin.scrub_tier).toBe('tier2_synthetic');
      expect(userPin.most_common_vals).toEqual(['100001', '100002', '100003']);
      expect(userPin.histogram_bounds).toEqual(['200001', '200002', '200003']);
      expect(userPin.most_common_freqs).toEqual([0.3, 0.2, 0.1]);
      expect(JSON.stringify(userPin)).not.toContain('1234');
      expect(JSON.stringify(userPin)).not.toContain('4321');
      expect(validatePgShape(makeShape([userPin]))).toEqual([]);

      const statusCode = scrubAttribute(
        makeRawRow({
          tablename: 'orders',
          attname: 'status_code',
          data_type: 'integer',
          udt_name: 'int4',
          n_distinct: 10,
          most_common_vals: ['1', '2', '3'],
          most_common_freqs: [0.5, 0.3, 0.1],
          histogram_bounds: ['4', '7', '10'],
        })
      );

      expect(statusCode.scrub_tier).toBe('tier1_exact');
      expect(statusCode.most_common_vals).toEqual(['1', '2', '3']);
      expect(statusCode.histogram_bounds).toEqual(['4', '7', '10']);
      expect(validatePgShape(makeShape([statusCode]))).toEqual([]);
    });
  });

  describe('7. validatePgShape structural and statistical invariants', () => {
    it('exports all 12 required PLANNER_GUC_KEYS and rejects missing/empty GUCs or wrong version', () => {
      expect(PLANNER_GUC_KEYS).toHaveLength(12);
      const badShape = makeShape([]);
      (badShape as { version: string }).version = '2.0';
      badShape.planner_gucs.random_page_cost = '';

      const errors = validatePgShape(badShape);
      expect(errors.length).toBeGreaterThanOrEqual(2);
      expect(errors.some((e) => /version/i.test(e))).toBe(true);
      expect(errors.some((e) => /random_page_cost/i.test(e))).toBe(true);
    });

    it('rejects mismatched most_common_vals / most_common_freqs lengths', () => {
      const attr: AttributeStats = {
        attname: 'status',
        data_type: 'text',
        udt_name: 'text',
        typtype: 'b',
        atttypmod: -1,
        scrub_tier: 'tier2_synthetic',
        null_frac: 0,
        avg_width: 8,
        n_distinct: 5,
        most_common_vals: ['__pgshape_mcv_001', '__pgshape_mcv_002'],
        most_common_freqs: [0.5],
        histogram_bounds: null,
        correlation: 0,
        mcv_token_map_hint: {
          hot_top1: '__pgshape_mcv_001',
          cold_synthetic: '__pgshape_cold_0001',
          top1_freq: 0.5,
        },
      };

      const errors = validatePgShape(makeShape([attr]));
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => /most_common/i.test(e))).toBe(true);
    });

    it('rejects non-ascending histogram_bounds including numeric "10" before "2" and accepts numeric "2" before "10"', () => {
      const badNumericAttr: AttributeStats = {
        attname: 'total_cents',
        data_type: 'integer',
        udt_name: 'int4',
        typtype: 'b',
        atttypmod: -1,
        scrub_tier: 'tier2_synthetic',
        null_frac: 0,
        avg_width: 4,
        n_distinct: 100,
        most_common_vals: null,
        most_common_freqs: null,
        histogram_bounds: ['10', '2'], // lexicographically '10' < '2', but numerically 10 > 2!
        correlation: 0,
        mcv_token_map_hint: { hot_top1: null, cold_synthetic: '900001', top1_freq: 0 },
      };

      const badErrors = validatePgShape(makeShape([badNumericAttr]));
      expect(badErrors.length).toBeGreaterThan(0);
      expect(badErrors.some((e) => /ascending/i.test(e))).toBe(true);

      const goodNumericAttr: AttributeStats = {
        ...badNumericAttr,
        histogram_bounds: ['2', '10', '100'],
      };
      expect(validatePgShape(makeShape([goodNumericAttr]))).toEqual([]);
    });

    it('rejects MCV / histogram_bounds overlap', () => {
      const attr: AttributeStats = {
        attname: 'email',
        data_type: 'text',
        udt_name: 'text',
        typtype: 'b',
        atttypmod: -1,
        scrub_tier: 'tier2_synthetic',
        null_frac: 0,
        avg_width: 20,
        n_distinct: 100,
        most_common_vals: ['__pgshape_mcv_001', '__pgshape_mcv_002'],
        most_common_freqs: [0.3, 0.2],
        histogram_bounds: ['__pgshape_hb_0001', '__pgshape_mcv_002'],
        correlation: 0,
        mcv_token_map_hint: {
          hot_top1: '__pgshape_mcv_001',
          cold_synthetic: '__pgshape_cold_0001',
          top1_freq: 0.3,
        },
      };

      const errors = validatePgShape(makeShape([attr]));
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => /disjoint|overlap/i.test(e))).toBe(true);
    });

    it('rejects sum(most_common_freqs) + null_frac > 1.0001', () => {
      const attr: AttributeStats = {
        attname: 'status',
        data_type: 'text',
        udt_name: 'text',
        typtype: 'b',
        atttypmod: -1,
        scrub_tier: 'tier2_synthetic',
        null_frac: 0.25,
        avg_width: 10,
        n_distinct: 3,
        most_common_vals: ['__pgshape_mcv_001', '__pgshape_mcv_002'],
        most_common_freqs: [0.5, 0.3], // 0.5 + 0.3 + 0.25 = 1.05 > 1.0001
        histogram_bounds: null,
        correlation: 0,
        mcv_token_map_hint: {
          hot_top1: '__pgshape_mcv_001',
          cold_synthetic: '__pgshape_cold_0001',
          top1_freq: 0.5,
        },
      };

      const errors = validatePgShape(makeShape([attr]));
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => /1\.0001|sum|freq/i.test(e))).toBe(true);
    });

    it('rejects varchar(8) token exceeding length 8', () => {
      const attr: AttributeStats = {
        attname: 'currency',
        data_type: 'character varying',
        udt_name: 'varchar',
        typtype: 'b',
        atttypmod: 12, // maxLen = 8
        scrub_tier: 'tier2_synthetic',
        null_frac: 0,
        avg_width: 3,
        n_distinct: 5,
        most_common_vals: ['__pgshape_mcv_001'], // length 17 > 8
        most_common_freqs: [0.6],
        histogram_bounds: ['h000001', 'h000002'],
        correlation: 0,
        mcv_token_map_hint: {
          hot_top1: '__pgshape_mcv_001',
          cold_synthetic: 'c000001',
          top1_freq: 0.6,
        },
      };

      const errors = validatePgShape(makeShape([attr]));
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => /length|maxLen|atttypmod|8/i.test(e))).toBe(true);
    });

    it('validates >250 inet entries across octets and rejects non-ascending IPv4 histogram_bounds', () => {
      const manyIps = Array.from({ length: 300 }, (_, i) => `10.1.${Math.floor(i / 256)}.${i % 256}`);
      const manyFreqs = Array.from({ length: 300 }, () => 0.001);
      const manyBounds = Array.from({ length: 300 }, (_, i) => `172.16.${Math.floor(i / 256)}.${i % 256}`);

      const scrubbed = scrubAttribute(
        makeRawRow({
          attname: 'client_ip',
          data_type: 'inet',
          udt_name: 'inet',
          most_common_vals: manyIps,
          most_common_freqs: manyFreqs,
          histogram_bounds: manyBounds,
        })
      );

      expect(scrubbed.most_common_vals).toHaveLength(300);
      expect(scrubbed.histogram_bounds).toHaveLength(300);
      expect(scrubbed.most_common_vals![0]).toBe('192.0.2.1');
      expect(scrubbed.histogram_bounds![0]).toBe('203.0.113.1');
      expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);

      const badInet: AttributeStats = {
        ...scrubbed,
        most_common_vals: null,
        most_common_freqs: null,
        histogram_bounds: ['203.0.113.10', '203.0.113.2'], // lexicographically '10' < '2', numerically 10 > 2!
      };
      const errors = validatePgShape(makeShape([badInet]));
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((e) => /ascending/i.test(e))).toBe(true);
    });

    it('rejects null_frac outside [0, 1] and histogram_bounds with length < 2', () => {
      const badNullFrac: AttributeStats = {
        attname: 'score_raw',
        data_type: 'double precision',
        udt_name: 'float8',
        typtype: 'b',
        atttypmod: -1,
        scrub_tier: 'tier2_synthetic',
        null_frac: 1.2,
        avg_width: 8,
        n_distinct: 10,
        most_common_vals: null,
        most_common_freqs: null,
        histogram_bounds: ['1000.01'],
        correlation: 0,
        mcv_token_map_hint: { hot_top1: null, cold_synthetic: '9000.01', top1_freq: 0 },
      };

      const errors = validatePgShape(makeShape([badNullFrac]));
      expect(errors.some((e) => /null_frac/i.test(e))).toBe(true);
      expect(errors.some((e) => /length >= 2/i.test(e))).toBe(true);
    });
  });
});
