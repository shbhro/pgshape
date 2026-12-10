# PGShape Week-1 Accuracy Benchmark (Gate 1) Implementation Plan

**Goal:** Build and verify the \$0 Week-1 Gate-1 Accuracy Benchmark proving whether Zero-PII Type-Tiered `.pgshape` stats restored into a 0-row shadow Postgres container (`pg_regresql` + `HypoPG 1.4.6`) achieve **≥85% plan-class match**, **<10% false-positive `Seq Scan` rate**, **≥90% Cat. E regression recall**, **≥90% `HypoPG` fix agreement**, and **0 PII leaks** across 50 real-world SaaS queries — executable both locally and for \$0 on GitHub Actions Linux runners.

**Architecture:** TypeScript/Node 24 CLI (`pgshape-spike`) extracts read-only catalog metadata (`pg_class`, `pg_index`, `pg_stats`, 12 `pg_settings` planner GUCs) from a populated 5.5M-row ground-truth Postgres container, scrubs PII via a Type-Tiered algorithm into `.pgshape` v1 JSON, hydrates a 0-row shadow container built with a parameterized multi-stage Dockerfile (`PG 16|17|18` + `pg_regresql` + `HypoPG 1.4.6` + `pgvector`), and executes a 50-query dual-pass (`GENERIC_PLAN` + hot-tenant synthetic MCV) benchmark & `HypoPG` scorer via `.github/workflows/gate1-benchmark.yml`.

**Tech Stack:** Node 24, TypeScript, `pg`, `pgsql-ast-parser`, `vitest`, `tsx`, Docker Compose, PostgreSQL 16/17/18 (`postgres:${PG_MAJOR}-bookworm`), `pg_regresql` (PGXN, BSD-2/PG License), `HypoPG` v1.4.6 (PG License), GitHub Actions.

## Global Constraints

- Zero raw customer rows (`SELECT` on user tables) may EVER be executed by `collectPgShape`.
- Shadow Postgres `session_preload_libraries` MUST strictly be `'pg_regresql, hypopg'` (`pg_regresql` BEFORE `hypopg`), with `autovacuum = off`, `track_counts = off`, `fsync = off`, `synchronous_commit = off`, `full_page_writes = off`, `jit = off`.
- `HypoPG` MUST be pinned to tag `1.4.6` (never unpinned `main`).
- Every Tier-2 synthetic token for `varchar(N)` / `bpchar(N)` MUST respect `char_length <= N`, and `histogram_bounds` MUST be strictly ascending and disjoint from `most_common_vals` under the column's PG type.
- `pg_restore_attribute_stats()` MUST execute with zero PostgreSQL `WARNING` notices during hydration.
- All 12 core planner GUCs (`random_page_cost`, `seq_page_cost`, `effective_cache_size`, `work_mem`, `cpu_tuple_cost`, `cpu_index_tuple_cost`, `cpu_operator_cost`, `max_parallel_workers_per_gather`, `parallel_tuple_cost`, `parallel_setup_cost`, `default_statistics_target`, `jit`) MUST be captured and applied via `SET LOCAL` before running `EXPLAIN`.
- Hard Gate 1 Pass Thresholds: Plan-Class Match ≥85% (≥90% on `HIGH`), FP `Seq Scan` <10%, Cat. E Recall ≥90% (≥9/10), `HypoPG` Fix Agreement ≥90% + `hypopg_relation_size > 1048576` on 0-row table, PII Leaks = 0.

## Review Focus

- `smgrnblocks()` silent zero-override: `hydrateShadow` + CI test asserts `hypopg_relation_size > 1048576` on a 0-row shadow table with `reltuples = 2_000_000`.
- `varchar(N)` short-length overflow: Tier-2 synthetic MCV/histogram tokens respect `atttypmod` (e.g., `varchar(8)` emits `char_length <= 8`).
- RLS-blocked `pg_stats`: non-`BYPASSRLS` role collecting `rls_secrets` emits `MISSING_STATS_DUE_TO_RLS` warning and `LOW` confidence.
- Tier-1 vs Tier-2 AST parameterization: `WHERE org_id = 42 AND status = 'pending'` keeps `'pending'` verbatim (Tier 1 enum) while rewriting `org_id` to `$1::bigint` (Pass 1) and synthetic hot MCV `1000001::bigint` (Pass 2) without breaking `LIMIT`/`OFFSET`.
- Zero-PII leak guarantee: automated scanner asserts zero raw emails, SKUs, IPs, JSON payload keys/values, or real org/user IDs anywhere in `.pgshape` JSON.

---

## File Structure

```text
pgshape-spike/
├── docker/
│   ├── Dockerfile.shadow            # Parameterized multi-stage PG 16/17/18 + pg_regresql + HypoPG 1.4.6 + pgvector
│   └── docker-compose.yml           # truth (54321) + shadow (54322)
├── bench/
│   ├── schema.sql                   # 6-table multi-tenant SaaS DDL + rls_secrets table
│   ├── seed.sql                     # Deterministic (setseed 0.42) 5.5M-row Zipf-skewed seed + ANALYZE
│   └── queries.json                 # Exact 50-query suite (Categories A-E) + HypoPG candidate fixes
├── .github/workflows/
│   └── gate1-benchmark.yml          # Free Ubuntu GitHub Actions workflow: unit tests + Docker 5.5M Gate-1 benchmark
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── src/
│   ├── schema.ts                    # .pgshape v1 TypeScript types + validatePgShape()
│   ├── scrubber.ts                  # Type-Tiered Zero-PII scrubber (Tier 1/2/3 + atttypmod + monotonicity)
│   ├── collector.ts                 # Read-only pg_class/pg_index/pg_stats/pg_settings/RLS extractor
│   ├── hydrator.ts                  # DDL replay + pg_restore_relation_stats/attribute_stats + notice capture
│   ├── parameterizer.ts             # 4-Rule AST parameterizer (Pass 1 generic + Pass 2 hot MCV)
│   ├── explainer.ts                 # Dual-Pass EXPLAIN (FORMAT JSON) + HypoPG verifier + confidence badges
│   ├── benchmark.ts                 # 50-query Truth vs Shadow runner + PII leak auditor + Gate 1 scorer
│   └── cli.ts                       # CLI entrypoint: collect | hydrate | explain | bench
└── tests/
    ├── scrubber.test.ts             # Unit tests for Tier 1/2/3 scrubbing, varchar(N), monotonicity, deny-regex
    ├── collector_hydrator.test.ts   # Unit tests for SQL builders, RLS warnings, restore SQL generation & notice checks
    ├── parameterizer.test.ts        # Unit tests for 4-Rule AST rewriting + enum/UUID/LIMIT/confidence edge cases
    └── benchmark_scoring.test.ts    # Unit tests for plan-class normalization, Gate 1 metrics, and PII leak detector
```

---

### Task 1: Parameterized Multi-Stage Shadow Dockerfile (`PG 16|17|18`), Compose Harness & Benchmark Schema

**Files:**
- Create: `docker/Dockerfile.shadow`
- Create: `docker/docker-compose.yml`
- Create: `bench/schema.sql`

**Interfaces:**
- Produces:
  - `docker/Dockerfile.shadow` parameterized on `ARG PG_MAJOR=18` and `ARG HYPOPG_VERSION=1.4.6` bundling `pg_regresql`, `hypopg 1.4.6`, `postgresql-${PG_MAJOR}-pgvector`, and `/usr/share/postgresql/${PG_MAJOR}/postgresql.conf.pgshape` with `session_preload_libraries = 'pg_regresql, hypopg'`, `autovacuum = off`, `track_counts = off`, `fsync = off`, `synchronous_commit = off`, `full_page_writes = off`, `jit = off`.
  - `docker/docker-compose.yml` exposing `truth` (`postgres:18-bookworm`, port `54321`, `random_page_cost=1.1`, `effective_cache_size=4GB`, `work_mem=16MB`) and `shadow` (port `54322`, built from `Dockerfile.shadow`).
  - `bench/schema.sql` with all 6 SaaS tables (`organizations`, `users`, `orders`, `order_items`, `events`, `audit_logs`), enums (`plan_tier`, `user_role`, `order_status`, `event_type`), exact indexes & deliberate traps, plus `rls_secrets` (with `ENABLE ROW LEVEL SECURITY`) and a read-only `pgshape_reader` role setup block.

- [ ] **Step 1: Write `docker/Dockerfile.shadow`** following the exact multi-stage build and Global Constraints.
- [ ] **Step 2: Write `docker/docker-compose.yml`** with healthchecks (`pg_isready`) and exact port/GUC settings.
- [ ] **Step 3: Write `bench/schema.sql`** with all 6 tables, enums, FKs, covering/partial indexes, deliberate missing-index traps, and `rls_secrets`.
- [ ] **Step 4: Validate Dockerfile syntax, compose YAML structure, and SQL syntax via Node/script checks** (since Docker runs on GitHub Actions Linux runners, verify every constraint verbatim via static assertions).
- [ ] **Step 5: Commit** with message `chore: add parameterized PG shadow Dockerfile, compose harness, and benchmark schema`.

---

### Task 2: `.pgshape` v1 Data Model & Type-Tiered Zero-PII Scrubber (TDD)

**Files:**
- Create: `src/schema.ts`
- Create: `src/scrubber.ts`
- Test: `tests/scrubber.test.ts`

**Interfaces:**
- Produces:
  - `PgShapeV1`, `PlannerGucs`, `RelationStats`, `IndexStats`, `AttributeStats`, `ScrubTier`, `ExtractionWarning`, `RawPgStatRow`, `validatePgShape(shape: PgShapeV1): string[]` in `src/schema.ts`
  - `scrubAttribute(raw: RawPgStatRow): AttributeStats` in `src/scrubber.ts`

- [ ] **Step 1: Write failing unit tests in `tests/scrubber.test.ts`** covering:
  1. Tier-1 `pg_enum` and `bool` preserved verbatim.
  2. Tier-1 `timestamptz` histogram coarsened to hour/day and deduplicated to strictly ascending bounds (`len >= 2`).
  3. Tier-2 `text` email stripped completely (`"__pgshape_mcv_001"` / `"__pgshape_hb_0001"`), preserving exact `most_common_freqs` & `n_distinct`.
  4. Tier-2 `varchar(8)` respects `atttypmod` (`char_length <= 8`).
  5. Tier-2 `uuid`, `bigint`, `int2`, `numeric`, `inet`, `bytea`, `jsonb` produce PG type-valid, MCV-disjoint ascending synthetic values (`jsonb` drops MCVs/histograms).
  6. Tier-1 deny-regex (`ssn|pin|age|dob|score|zip`) forces low-card `int4` column `user_pin` into `tier2_synthetic`.
  7. `validatePgShape` rejects mismatched `most_common_vals`/`most_common_freqs` lengths, non-ascending `histogram_bounds`, MCV/histogram overlap, and `sum(freqs) + null_frac > 1.0001`.
- [ ] **Step 2: Run `npm test -- tests/scrubber.test.ts` and verify RED (FAIL).**
- [ ] **Step 3: Implement `src/schema.ts` and `src/scrubber.ts`.**
- [ ] **Step 4: Run `npm test -- tests/scrubber.test.ts` and verify GREEN (PASS).**
- [ ] **Step 5: Commit** with message `feat: add .pgshape v1 schema model and Type-Tiered Zero-PII scrubber`.

---

### Task 3: Read-Only Air-Gapped Collector (`collector.ts`) & Shadow Hydrator (`hydrator.ts`) (TDD)

**Files:**
- Create: `src/collector.ts`
- Create: `src/hydrator.ts`
- Test: `tests/collector_hydrator.test.ts`

**Interfaces:**
- Consumes: `PgShapeV1`, `RawPgStatRow`, `scrubAttribute`, `validatePgShape` from Task 2.
- Produces:
  - `PLANNER_GUC_NAMES` (all 12 exact GUC names), `CATALOG_QUERIES` (read-only system catalog SQL only — zero user-table reads), `collectPgShape(client: PgQueryClient, schemas?: string[]): Promise<PgShapeV1>` in `src/collector.ts`
  - `buildRestoreRelationStatsSql(rel: RelationStats): { text: string; values: unknown[] }`, `buildRestoreAttributeStatsSql(schema: string, relname: string, attr: AttributeStats): { text: string; values: unknown[] }`, `stripUnsupportedExtensions(ddlSql: string): { cleanedSql: string; stripped: string[] }`, `hydrateShadow(client: PgNoticeClient, ddlSql: string, shape: PgShapeV1): Promise<HydrationReport>` in `src/hydrator.ts`

- [ ] **Step 1: Write failing unit tests in `tests/collector_hydrator.test.ts`** covering:
  1. `CATALOG_QUERIES` references ONLY `pg_catalog` views (`pg_class`, `pg_index`, `pg_stats`, `pg_attribute`, `pg_type`, `pg_enum`, `pg_settings`, `pg_statistic_ext`, `pg_namespace`) and NEVER queries `pg_statistic` or user tables.
  2. `collectPgShape` with mock query client emits `MISSING_STATS_DUE_TO_RLS` when `rls_blocks_stats = true`, emits `EXTENDED_STATS_UNSUPPORTED_IN_PG18` when `pg_statistic_ext` exists, and captures all 12 `planner_gucs`.
  3. `buildRestoreRelationStatsSql` and `buildRestoreAttributeStatsSql` produce valid PG 16–18 `pg_restore_relation_stats` / `pg_restore_attribute_stats` calls (omitting null MCVs/histograms cleanly so PG never warns).
  4. `stripUnsupportedExtensions` removes `timescaledb`/`supabase_vault`/`pg_cron` cleanly while keeping `pgvector`/`pg_trgm`/`citext`/`uuid-ossp`.
  5. `hydrateShadow` creates `pg_regresql` & `hypopg`, replays cleaned DDL, restores all relation/index/attribute stats, captures any PG `WARNING` notices into `HydrationReport.warnings`, and verifies `hypopg_relation_size > 1048576` when `verifyHookOrder: true`.
- [ ] **Step 2: Run `npm test -- tests/collector_hydrator.test.ts` and verify RED (FAIL).**
- [ ] **Step 3: Implement `src/collector.ts` and `src/hydrator.ts`.**
- [ ] **Step 4: Run `npm test -- tests/collector_hydrator.test.ts` and verify GREEN (PASS).**
- [ ] **Step 5: Commit** with message `feat: add read-only catalog collector and shadow PG hydrator`.

---

### Task 4: 4-Rule SQL AST Parameterizer (`parameterizer.ts`) & Dual-Pass Explainer + `HypoPG` Verifier (`explainer.ts`) (TDD)

**Files:**
- Create: `src/parameterizer.ts`
- Create: `src/explainer.ts`
- Test: `tests/parameterizer.test.ts`

**Interfaces:**
- Consumes: `PgShapeV1`, `PLANNER_GUC_NAMES` from Tasks 2–3.
- Produces:
  - `ParameterizedQuery`, `ConfidenceBadge` (`'HIGH' | 'MEDIUM' | 'LOW'`), `parameterizeQuery(sql: string, shape: PgShapeV1): ParameterizedQuery`, `computeConfidence(sql: string, referencedTables: string[], shape: PgShapeV1): { badge: ConfidenceBadge; reasons: string[] }` in `src/parameterizer.ts`
  - `CanonicalScanClass` (`'SEQ_SCAN' | 'INDEX_SCAN' | 'INDEX_ONLY_SCAN'`), `CanonicalJoinClass` (`'NESTED_LOOP' | 'HASH_JOIN' | 'MERGE_JOIN' | null`), `ExplainPlanSummary`, `DualPassResult`, `HypoPgFixResult`, `extractPlanSummary(explainJson: unknown): ExplainPlanSummary`, `explainDualPass(client: PgQueryClient, sql: string, shape: PgShapeV1): Promise<DualPassResult>`, `verifyHypoPgFix(client: PgQueryClient, sql: string, candidateDdl: string, shape: PgShapeV1): Promise<HypoPgFixResult>` in `src/explainer.ts`

- [ ] **Step 1: Write failing unit tests in `tests/parameterizer.test.ts`** covering:
  1. Tier-1 enum literal preserved verbatim while Tier-2 `bigint` literal becomes `$1::bigint` + Pass 2 hot MCV binding `1000001`.
  2. `LIMIT 25 OFFSET 100` and `ORDER BY 1` constants are NEVER rewritten to parameters.
  3. UUID literal on Tier-2 column becomes `$1::uuid` + synthetic UUID MCV binding (`00000000-0000-0000-0000-000000000001`).
  4. Confidence badges: `HIGH` on clean equality/range, `MEDIUM` when `extended_stats_present` covers ≥2 predicate columns or range on Tier-2 column, `LOW` on `rls_blocked_stats` or `jsonb @>` predicate.
  5. `extractPlanSummary` correctly maps `Seq Scan`, `Index Scan`, `Bitmap Heap Scan` -> `INDEX_SCAN`, `Index Only Scan` -> `INDEX_ONLY_SCAN`, and top-level join class (`Nested Loop`, `Hash Join`, `Merge Join`) + total cost.
  6. `explainDualPass` applies all 12 `planner_gucs` via `SET LOCAL` inside `BEGIN ... ROLLBACK`, runs Pass 1 `EXPLAIN (GENERIC_PLAN, FORMAT JSON)`, and wraps Pass 2 hot-tenant `PREPARE/EXECUTE` inside `SAVEPOINT` so cast/domain edge errors degrade gracefully to Pass 1.
- [ ] **Step 2: Run `npm test -- tests/parameterizer.test.ts` and verify RED (FAIL).**
- [ ] **Step 3: Implement `src/parameterizer.ts` (using `pgsql-ast-parser` AST walk + span-safe rewriting) and `src/explainer.ts`.**
- [ ] **Step 4: Run `npm test -- tests/parameterizer.test.ts` and verify GREEN (PASS).**
- [ ] **Step 5: Commit** with message `feat: add 4-rule AST parameterizer, dual-pass explainer, and HypoPG verifier`.

---

### Task 5: 5.5M-Row Deterministic Seed, 50-Query Suite, Gate-1 Scorer, CLI & Free GitHub Actions Workflow (TDD)

**Files:**
- Create: `bench/seed.sql`
- Create: `bench/queries.json`
- Create: `src/benchmark.ts`
- Create: `src/cli.ts`
- Create: `.github/workflows/gate1-benchmark.yml`
- Test: `tests/benchmark_scoring.test.ts`

**Interfaces:**
- Consumes: `collectPgShape`, `hydrateShadow`, `explainDualPass`, `verifyHypoPgFix`, `extractPlanSummary`, `PgShapeV1`.
- Produces:
  - `auditZeroPiiLeaks(shape: PgShapeV1, forbiddenValues: string[]): string[]`, `scoreBenchmark(pairs: QueryComparison[], hypopgChecks: HypoPgComparison[], piiLeaks: string[], hookSizeBytes: number): Gate1Scorecard`, `runBenchmark(opts: BenchOptions): Promise<Gate1Scorecard>` in `src/benchmark.ts`
  - CLI commands in `src/cli.ts`: `collect`, `hydrate`, `explain`, `bench`
  - `.github/workflows/gate1-benchmark.yml` running on free `ubuntu-latest`: `npm ci`, `npm test`, `docker compose up -d --build`, `schema.sql` + `seed.sql` (configurable scale factor `SCALE=1.0` for 5.5M rows on CI!), `npx tsx src/cli.ts bench ...`, uploads `bench_report.json` artifact, and prints Gate-1 scorecard to `$GITHUB_STEP_SUMMARY`.

- [ ] **Step 1: Write failing unit tests in `tests/benchmark_scoring.test.ts`** covering:
  1. `auditZeroPiiLeaks` catches leaked raw email/IP/SKU inside `.pgshape` JSON and passes cleanly with 0 leaks on scrubbed output.
  2. `scoreBenchmark` computes exact Plan-Class Match %, FP `Seq Scan` %, Cat. E Recall %, `HypoPG` Fix Agreement %, median `|log10(cost_ratio)|`, and fails Gate 1 if ANY threshold is missed (including `hookSizeBytes <= 1048576` or `piiLeaks.length > 0`).
  3. `bench/queries.json` schema validation test: exactly 50 queries (10 each in A, B, C, D, E), unique IDs, valid `hypopg_fix_ddl` on `E01`, `E02`, `E03`, `E08` (rewritten), `D05`.
- [ ] **Step 2: Run `npm test -- tests/benchmark_scoring.test.ts` and verify RED (FAIL).**
- [ ] **Step 3: Write `bench/seed.sql` (deterministic `setseed(0.42)` populating 5.5M rows with 35% whale org #1, 95%/0.5% status skew, + `ANALYZE`), `bench/queries.json` (all 50 queries A01–E10), `src/benchmark.ts`, `src/cli.ts`, and `.github/workflows/gate1-benchmark.yml`.**
- [ ] **Step 4: Run full test suite `npm test` + `npx tsc --noEmit` and verify 100% GREEN with zero warnings.**
- [ ] **Step 5: Commit** with message `feat: add 5.5M seed, 50-query benchmark suite, Gate-1 scorer, CLI, and GitHub Actions workflow`.
