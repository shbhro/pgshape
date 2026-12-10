import { describe, expect, it } from 'vitest';
import { auditZeroPiiLeaks } from '../src/benchmark';
import {
  PLANNER_GUC_KEYS,
  comparePgValues,
  validatePgShape,
  type AttributeStats,
  type PgShapeV1,
  type PlannerGucs,
  type RawPgStatRow,
} from '../src/schema';
import {
  SENSITIVE_COLUMN_DENY_REGEX,
  isSensitiveColumnName,
  normalizeMcvFreqs,
  scrubAttribute,
} from '../src/scrubber';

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
    it('drops pg_enum labels by default (strict Zero-PII, even if an email is stored in an enum) and retains them only on explicit opt-in', () => {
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

      // Strict default: drops enum labels completely (0 verbatim enum labels exported)
      const strictDefault = scrubAttribute(raw);
      expect(strictDefault.scrub_tier).toBe('tier3_dropped');
      expect(strictDefault.most_common_vals).toBeNull();
      expect(strictDefault.histogram_bounds).toBeNull();
      expect(validatePgShape(makeShape([strictDefault]))).toEqual([]);

      // Reproduces real-world enum-with-email leak vector: must NOT export verbatim by default
      const emailEnum = scrubAttribute(
        makeRawRow({
          tablename: 'contacts',
          attname: 'contact_label',
          data_type: 'USER-DEFINED',
          udt_name: 'contact_enum',
          typtype: 'e',
          most_common_vals: ['alice.secret@acmecorp.invalid'],
          most_common_freqs: [0.9],
          histogram_bounds: null,
        })
      );
      expect(emailEnum.scrub_tier).toBe('tier3_dropped');
      expect(JSON.stringify(emailEnum)).not.toContain('alice.secret@acmecorp.invalid');
      expect(auditZeroPiiLeaks(makeShape([emailEnum]), ['alice.secret@acmecorp.invalid'])).toEqual([]);

      // Explicit per-column opt-in retains exact enum labels
      const optedIn = scrubAttribute(raw, { allowExactColumns: ['orders.status'] });
      expect(optedIn.scrub_tier).toBe('tier1_exact');
      expect(optedIn.most_common_vals).toEqual([
        'delivered',
        'paid',
        'pending',
        'shipped',
        'cancelled',
        'refunded',
      ]);
      expect(optedIn.most_common_freqs).toEqual([0.45, 0.25, 0.12, 0.1, 0.05, 0.03]);
      expect(optedIn.histogram_bounds).toBeNull();
      expect(optedIn.mcv_token_map_hint).toEqual({
        hot_top1: 'delivered',
        cold_synthetic: null,
        top1_freq: 0.45,
      });
      expect(validatePgShape(makeShape([optedIn]))).toEqual([]);

      // Explicit allowExactEnums opt-in also retains exact enum labels
      const optedInAllEnums = scrubAttribute(raw, { allowExactEnums: true });
      expect(optedInAllEnums.scrub_tier).toBe('tier1_exact');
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

      const statusCodeDefault = scrubAttribute(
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

      // Strict default: even non-sensitive low-card int4 scrubs to tier2_synthetic
      expect(statusCodeDefault.scrub_tier).toBe('tier2_synthetic');
      expect(validatePgShape(makeShape([statusCodeDefault]))).toEqual([]);

      // Explicit per-column opt-in retains non-sensitive status_code verbatim (while user_pin stays blocked)
      const statusCodeOptIn = scrubAttribute(
        makeRawRow({
          tablename: 'orders',
          attname: 'status_code',
          data_type: 'integer',
          udt_name: 'int4',
          n_distinct: 10,
          most_common_vals: ['1', '2', '3'],
          most_common_freqs: [0.5, 0.3, 0.1],
          histogram_bounds: ['4', '7', '10'],
        }),
        { allowExactColumns: ['orders.status_code'] }
      );
      expect(statusCodeOptIn.scrub_tier).toBe('tier1_exact');
      expect(statusCodeOptIn.most_common_vals).toEqual(['1', '2', '3']);
      expect(statusCodeOptIn.histogram_bounds).toEqual(['4', '7', '10']);
      expect(validatePgShape(makeShape([statusCodeOptIn]))).toEqual([]);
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

  describe('8. Week-4 Hardening: B2B IDs, infinity, negative scale, collation, domains, specialized UDTs & normalization', () => {
    it('forces small B2B org_id / orgId / userId / id to tier2_synthetic while keeping is_valid / paid / grid / status_code in tier1_exact', () => {
      expect(isSensitiveColumnName('org_id')).toBe(true);
      expect(isSensitiveColumnName('orgId')).toBe(true);
      expect(isSensitiveColumnName('userId')).toBe(true);
      expect(isSensitiveColumnName('companyId')).toBe(true);
      expect(isSensitiveColumnName('id')).toBe(true);
      expect(isSensitiveColumnName('tenant_id')).toBe(true);
      expect(isSensitiveColumnName('user_pin')).toBe(true);

      expect(isSensitiveColumnName('is_valid')).toBe(false);
      expect(isSensitiveColumnName('paid')).toBe(false);
      expect(isSensitiveColumnName('grid')).toBe(false);
      expect(isSensitiveColumnName('status_code')).toBe(false);

      for (const colName of ['org_id', 'orgId', 'userId', 'id']) {
        const scrubbed = scrubAttribute(
          makeRawRow({
            attname: colName,
            data_type: 'integer',
            udt_name: 'int4',
            n_distinct: 10,
            most_common_vals: ['1', '2', '3'],
            most_common_freqs: [0.5, 0.3, 0.1],
            histogram_bounds: ['4', '7', '10'],
          })
        );
        expect(scrubbed.scrub_tier).toBe('tier2_synthetic');
        expect(scrubbed.most_common_vals).toEqual(['100001', '100002', '100003']);
        expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);
      }

      for (const safeCol of ['is_valid', 'paid', 'grid', 'status_code']) {
        const scrubbed = scrubAttribute(
          makeRawRow({
            attname: safeCol,
            data_type: 'integer',
            udt_name: 'int4',
            n_distinct: 10,
            most_common_vals: ['1', '2'],
            most_common_freqs: [0.6, 0.3],
            histogram_bounds: ['3', '5', '9'],
          }),
          { allowExactColumns: [`test_table.${safeCol}`] }
        );
        expect(scrubbed.scrub_tier).toBe('tier1_exact');
        expect(scrubbed.most_common_vals).toEqual(['1', '2']);
        expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);
      }
    });

    it('preserves -infinity and infinity on timestamptz/date and passes validatePgShape', () => {
      const scrubbed = scrubAttribute(
        makeRawRow({
          attname: 'expires_at',
          data_type: 'timestamp with time zone',
          udt_name: 'timestamptz',
          most_common_vals: ['Infinity'],
          most_common_freqs: [0.2],
          histogram_bounds: [
            '-INFINITY',
            '2026-01-10 08:14:22+00',
            '2026-06-15 14:40:00+00',
          ],
        })
      );

      expect(scrubbed.scrub_tier).toBe('tier1_coarsened');
      expect(scrubbed.most_common_vals).toEqual(['infinity']);
      expect(scrubbed.histogram_bounds).toEqual([
        '-infinity',
        '2026-01-10T08:00:00Z',
        '2026-06-15T15:00:00Z',
      ]);
      expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);

      const withBothInf = scrubAttribute(
        makeRawRow({
          attname: 'valid_until',
          data_type: 'date',
          udt_name: 'date',
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: ['-infinity', '2026-01-01', 'infinity'],
        })
      );
      expect(withBothInf.histogram_bounds).toEqual(['-infinity', '2026-01-01', 'infinity']);
      expect(validatePgShape(makeShape([withBothInf]))).toEqual([]);
    });

    it('handles numeric(5, -2) negative scale with strictly ascending multiples of 100', () => {
      // PG encodes scale = -2 in signed 16-bit as 0xFFFE
      const negScaleTypmod = ((5 << 16) | ((-2) & 0xffff)) + 4;
      const scrubbed = scrubAttribute(
        makeRawRow({
          attname: 'rounded_cents',
          data_type: 'numeric(5,-2)',
          udt_name: 'numeric',
          atttypmod: negScaleTypmod,
          most_common_vals: ['100', '500', '1200'],
          most_common_freqs: [0.3, 0.2, 0.1],
          histogram_bounds: ['200', '800', '1500'],
        })
      );

      expect(scrubbed.scrub_tier).toBe('tier2_synthetic');
      expect(scrubbed.most_common_vals).toEqual(['100', '200', '300']);
      expect(scrubbed.histogram_bounds).toEqual(['400', '500', '600']);
      expect(scrubbed.mcv_token_map_hint.cold_synthetic).toBe('9999900');
      expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);
    });

    it('emits strictly lowercase+digits (0-9a-z) ascending tokens for varchar(2) with 50 bounds (en_US.utf8/citext safe)', () => {
      const mcvs = Array.from({ length: 40 }, (_, i) => `M${i}`);
      const freqs = Array.from({ length: 40 }, () => 0.01);
      const bounds = Array.from({ length: 50 }, (_, i) => `B${i}`);
      const scrubbed = scrubAttribute(
        makeRawRow({
          attname: 'state_code',
          data_type: 'character varying(2)',
          udt_name: 'varchar',
          atttypmod: 6, // 2 + 4
          most_common_vals: mcvs,
          most_common_freqs: freqs,
          histogram_bounds: bounds,
        })
      );

      expect(scrubbed.scrub_tier).toBe('tier2_synthetic');
      expect(scrubbed.most_common_vals).toHaveLength(40);
      expect(scrubbed.histogram_bounds).toHaveLength(50);
      expect(scrubbed.mcv_token_map_hint.cold_synthetic).toBe('00');

      const allTokens = [
        ...scrubbed.most_common_vals!,
        ...scrubbed.histogram_bounds!,
        scrubbed.mcv_token_map_hint.cold_synthetic!,
      ];
      for (const tok of allTokens) {
        expect(tok).toMatch(/^[0-9a-z]{2}$/);
      }
      expect(scrubbed.most_common_vals![0]).toBe('01');
      expect(scrubbed.histogram_bounds![0]).toBe('a0');
      for (let i = 1; i < scrubbed.histogram_bounds!.length; i++) {
        expect(scrubbed.histogram_bounds![i - 1] < scrubbed.histogram_bounds![i]).toBe(true);
      }
      expect(new Set(allTokens).size).toBe(allTokens.length);
      expect(validatePgShape(makeShape([scrubbed]))).toEqual([]);

      // Also check single-char varchar(1): digits only for MCVs (max 9), lowercase for HBs, '0' cold
      const singleChar = scrubAttribute(
        makeRawRow({
          attname: 'flag_char',
          data_type: 'character varying(1)',
          udt_name: 'varchar',
          atttypmod: 5, // 1 + 4
          most_common_vals: Array.from({ length: 12 }, (_, i) => String.fromCharCode(65 + i)),
          most_common_freqs: Array.from({ length: 12 }, () => 0.05),
          histogram_bounds: ['A', 'B', 'C', 'D'],
        })
      );
      expect(singleChar.most_common_vals).toHaveLength(9);
      expect(singleChar.most_common_vals!.every((v) => /^[1-9]$/.test(v))).toBe(true);
      expect(singleChar.histogram_bounds!.every((v) => /^[a-z]$/.test(v))).toBe(true);
      expect(singleChar.mcv_token_map_hint.cold_synthetic).toBe('0');
      expect(validatePgShape(makeShape([singleChar]))).toEqual([]);
    });

    it('routes checked domains, composites, ranges, multiranges, and unknown UDTs to tier3_dropped, while scrubbing unchecked domains via base type', () => {
      const checkedDomain = scrubAttribute(
        makeRawRow({
          attname: 'email_dom',
          data_type: 'email_address',
          udt_name: 'email_address',
          typtype: 'd',
          base_udt_name: 'text',
          base_typtype: 'b',
          domain_has_check: true,
          most_common_vals: ['alice@example.com'],
          most_common_freqs: [0.2],
          histogram_bounds: ['a@b.com', 'z@b.com'],
        })
      );
      expect(checkedDomain.scrub_tier).toBe('tier3_dropped');
      expect(checkedDomain.most_common_vals).toBeNull();
      expect(checkedDomain.histogram_bounds).toBeNull();

      const uncheckedIntDomain = scrubAttribute(
        makeRawRow({
          attname: 'account_ref',
          data_type: 'ref_id',
          udt_name: 'ref_id',
          typtype: 'd',
          base_udt_name: 'int4',
          base_typtype: 'b',
          domain_has_check: false,
          most_common_vals: ['42', '99'],
          most_common_freqs: [0.3, 0.2],
          histogram_bounds: ['1', '50', '100'],
        })
      );
      expect(uncheckedIntDomain.scrub_tier).toBe('tier2_synthetic');
      expect(uncheckedIntDomain.typtype).toBe('d');
      expect(uncheckedIntDomain.udt_name).toBe('ref_id');
      expect(uncheckedIntDomain.base_udt_name).toBe('int4');
      expect(uncheckedIntDomain.base_typtype).toBe('b');
      expect(uncheckedIntDomain.most_common_vals).toEqual(['100001', '100002']);
      expect(uncheckedIntDomain.histogram_bounds).toEqual(['200001', '200002', '200003']);
      expect(validatePgShape(makeShape([uncheckedIntDomain]))).toEqual([]);

      const compositeCol = scrubAttribute(
        makeRawRow({
          attname: 'addr',
          data_type: 'address_t',
          udt_name: 'address_t',
          typtype: 'c',
          most_common_vals: ['(123 Main,NYC)'],
          most_common_freqs: [0.1],
        })
      );
      expect(compositeCol.scrub_tier).toBe('tier3_dropped');
      expect(compositeCol.most_common_vals).toBeNull();

      const rangeCol = scrubAttribute(
        makeRawRow({
          attname: 'active_period',
          data_type: 'tstzrange',
          udt_name: 'tstzrange',
          typtype: 'r',
          most_common_vals: ['[2026-01-01,2026-02-01)'],
          most_common_freqs: [0.1],
        })
      );
      expect(rangeCol.scrub_tier).toBe('tier3_dropped');
      expect(rangeCol.most_common_vals).toBeNull();

      const unknownUdt = scrubAttribute(
        makeRawRow({
          attname: 'location',
          data_type: 'geometry',
          udt_name: 'geometry',
          typtype: 'b',
          most_common_vals: ['010100000000000000000000000000000000000000'],
          most_common_freqs: [0.1],
          histogram_bounds: ['0101', '0102'],
        })
      );
      expect(unknownUdt.scrub_tier).toBe('tier3_dropped');
      expect(unknownUdt.most_common_vals).toBeNull();
      expect(JSON.stringify(unknownUdt)).not.toContain('__pgshape_mcv_');
      expect(validatePgShape(makeShape([checkedDomain, uncheckedIntDomain, compositeCol, rangeCol, unknownUdt]))).toEqual([]);
    });

    it('scrubs bit(4), interval, oid, money, macaddr, time, timetz into PG-valid ascending disjoint tokens', () => {
      const bit4 = scrubAttribute(
        makeRawRow({
          attname: 'flags',
          data_type: 'bit(4)',
          udt_name: 'bit',
          atttypmod: 4, // PG stores N directly for bit(N), NOT N + 4!
          most_common_vals: ['1010', '1100'],
          most_common_freqs: [0.4, 0.2],
          histogram_bounds: ['0001', '0110', '1111'],
        })
      );
      expect(bit4.scrub_tier).toBe('tier2_synthetic');
      expect(bit4.most_common_vals).toHaveLength(2);
      expect(bit4.histogram_bounds).toHaveLength(3);
      for (const v of [...bit4.most_common_vals!, ...bit4.histogram_bounds!, bit4.mcv_token_map_hint.cold_synthetic!]) {
        expect(v).toMatch(/^[01]{4}$/);
      }

      const intervalCol = scrubAttribute(
        makeRawRow({
          attname: 'duration',
          data_type: 'interval',
          udt_name: 'interval',
          most_common_vals: ['00:05:00', '01:00:00'],
          most_common_freqs: [0.3, 0.2],
          histogram_bounds: ['00:01:00', '00:30:00', '02:00:00'],
        })
      );
      expect(intervalCol.scrub_tier).toBe('tier2_synthetic');
      expect(intervalCol.most_common_vals).toEqual(['000001 seconds', '000002 seconds']);
      expect(intervalCol.histogram_bounds).toEqual(['100001 seconds', '100002 seconds', '100003 seconds']);
      expect(intervalCol.mcv_token_map_hint.cold_synthetic).toBe('900001 seconds');
      expect(comparePgValues('interval', '2 seconds', '10 seconds')).toBe(-1);

      const oidCol = scrubAttribute(
        makeRawRow({
          attname: 'blob_oid',
          data_type: 'oid',
          udt_name: 'oid',
          most_common_vals: ['16384', '16385'],
          most_common_freqs: [0.25, 0.15],
          histogram_bounds: ['16400', '16500', '16600'],
        })
      );
      expect(oidCol.most_common_vals).toEqual(['100001', '100002']);
      expect(oidCol.histogram_bounds).toEqual(['200001', '200002', '200003']);
      expect(oidCol.mcv_token_map_hint.cold_synthetic).toBe('900001');

      const moneyCol = scrubAttribute(
        makeRawRow({
          attname: 'balance',
          data_type: 'money',
          udt_name: 'money',
          most_common_vals: ['$19.99', '$49.99'],
          most_common_freqs: [0.2, 0.1],
          histogram_bounds: ['$1.00', '$50.00', '$99.00'],
        })
      );
      expect(moneyCol.most_common_vals).toEqual(['1000.01', '1000.02']);
      expect(moneyCol.histogram_bounds).toEqual(['2000.01', '2000.02', '2000.03']);
      expect(moneyCol.mcv_token_map_hint.cold_synthetic).toBe('9000.01');
      expect(JSON.stringify(moneyCol)).not.toContain('$');

      const macCol = scrubAttribute(
        makeRawRow({
          attname: 'device_mac',
          data_type: 'macaddr',
          udt_name: 'macaddr',
          most_common_vals: ['aa:bb:cc:dd:ee:ff'],
          most_common_freqs: [0.1],
          histogram_bounds: ['00:11:22:33:44:55', 'ff:ee:dd:cc:bb:aa'],
        })
      );
      expect(macCol.most_common_vals).toEqual(['02:00:00:00:00:01']);
      expect(macCol.histogram_bounds).toEqual(['02:00:00:01:00:01', '02:00:00:01:00:02']);
      expect(macCol.mcv_token_map_hint.cold_synthetic).toBe('02:00:00:ff:00:01');

      const timeCol = scrubAttribute(
        makeRawRow({
          attname: 'open_time',
          data_type: 'time without time zone',
          udt_name: 'time',
          most_common_vals: ['09:00:00'],
          most_common_freqs: [0.3],
          histogram_bounds: ['08:00:00', '17:00:00'],
        })
      );
      expect(timeCol.most_common_vals).toEqual(['00:00:01']);
      expect(timeCol.histogram_bounds).toEqual(['12:00:01', '12:00:02']);
      expect(timeCol.mcv_token_map_hint.cold_synthetic).toBe('23:59:59');

      const timetzCol = scrubAttribute(
        makeRawRow({
          attname: 'cutoff_time',
          data_type: 'time with time zone',
          udt_name: 'timetz',
          most_common_vals: ['09:00:00+06'],
          most_common_freqs: [0.3],
          histogram_bounds: ['08:00:00+00', '17:00:00+00'],
        })
      );
      expect(timetzCol.most_common_vals).toEqual(['00:00:01+00']);
      expect(timetzCol.histogram_bounds).toEqual(['12:00:01+00', '12:00:02+00']);
      expect(timetzCol.mcv_token_map_hint.cold_synthetic).toBe('23:59:59+00');

      expect(
        validatePgShape(
          makeShape([bit4, intervalCol, oidCol, moneyCol, macCol, timeCol, timetzCol])
        )
      ).toEqual([]);
    });

    it('normalizes float4 MCV freq sums exceeding 1.0 across all 3 tiers before computing top1_freq', () => {
      const scaled = normalizeMcvFreqs([0.6, 0.45], 0.05);
      expect(scaled).not.toBeNull();
      const sumScaled = scaled!.reduce((a, b) => a + b, 0);
      expect(sumScaled + 0.05).toBeLessThanOrEqual(1.0);

      // Tier-1 exact
      const tier1Exact = scrubAttribute(
        makeRawRow({
          attname: 'is_active',
          data_type: 'boolean',
          udt_name: 'bool',
          null_frac: 0.05,
          most_common_vals: ['t', 'f'],
          most_common_freqs: [0.6005, 0.4005],
        })
      );
      const t1Sum = tier1Exact.most_common_freqs!.reduce((a, b) => a + b, 0);
      expect(t1Sum + tier1Exact.null_frac).toBeLessThanOrEqual(1.0);
      expect(tier1Exact.mcv_token_map_hint.top1_freq).toBeCloseTo(tier1Exact.most_common_freqs![0], 10);

      // Tier-1 coarsened
      const tier1Coarsened = scrubAttribute(
        makeRawRow({
          attname: 'created_at',
          data_type: 'timestamp with time zone',
          udt_name: 'timestamptz',
          null_frac: 0.02,
          most_common_vals: ['2026-01-10 08:05:00+00', '2026-01-10 08:15:00+00'],
          most_common_freqs: [0.55, 0.45],
        })
      );
      expect(tier1Coarsened.most_common_freqs).not.toBeNull();
      const t1cSum = tier1Coarsened.most_common_freqs!.reduce((a, b) => a + b, 0);
      expect(t1cSum + tier1Coarsened.null_frac).toBeLessThanOrEqual(1.0);
      expect(tier1Coarsened.mcv_token_map_hint.top1_freq).toBeCloseTo(
        tier1Coarsened.most_common_freqs![0],
        10
      );

      // Tier-2 synthetic
      const tier2 = scrubAttribute(
        makeRawRow({
          attname: 'email',
          data_type: 'text',
          udt_name: 'text',
          null_frac: 0.01,
          most_common_vals: ['a@x.com', 'b@x.com'],
          most_common_freqs: [0.6, 0.41],
        })
      );
      const t2Sum = tier2.most_common_freqs!.reduce((a, b) => a + b, 0);
      expect(t2Sum + tier2.null_frac).toBeLessThanOrEqual(1.0);
      expect(tier2.mcv_token_map_hint.top1_freq).toBeCloseTo(tier2.most_common_freqs![0], 10);

      expect(validatePgShape(makeShape([tier1Exact, tier1Coarsened, tier2]))).toEqual([]);
    });

    it('validates and PII-audits expression_attributes on indexes', () => {
      const shape = makeShape([]);
      shape.relations[0].indexes.push({
        indexname: 'idx_users_lower_email',
        relpages: 100,
        reltuples: 50000,
        relallvisible: 0,
        indisunique: false,
        indisprimary: false,
        expression_attributes: [
          {
            attname: 'lower',
            attnum: 1,
            data_type: 'text',
            udt_name: 'text',
            typtype: 'b',
            atttypmod: -1,
            scrub_tier: 'tier2_synthetic',
            null_frac: 0,
            avg_width: 20,
            n_distinct: -1,
            most_common_vals: ['alice@acme.com'],
            most_common_freqs: [0.5],
            histogram_bounds: ['z_val', 'a_val'], // intentionally non-ascending!
            correlation: 0,
            mcv_token_map_hint: { hot_top1: 'alice@acme.com', cold_synthetic: '__pgshape_cold_0001', top1_freq: 0.5 },
          },
        ],
      });

      const validationErrors = validatePgShape(shape);
      expect(validationErrors.some((e) => e.includes('idx_users_lower_email') && /ascending/i.test(e))).toBe(true);

      const leaks = auditZeroPiiLeaks(shape, []);
      expect(leaks.some((l) => l.includes('idx_users_lower_email') && l.includes('raw email'))).toBe(true);
    });
  });
});
