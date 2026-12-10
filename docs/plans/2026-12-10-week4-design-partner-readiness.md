# PGShape Week-4 Design-Partner Readiness & Production-Hardening Plan (Gap-Audited Final)

**Goal:** Harden PGShape from a passing benchmark/MVP into a Day-1 production-ready, <25s CI tool that our first 10 design partners (Dhaka & global teams on AWS RDS, Aurora, Supabase, Neon, Prisma, and Drizzle) can onboard in 5 minutes with zero crashes, zero PII leaks, full PR migration replay, and prebuilt GHCR shadow images (`PG 16 | 17 | 18`) — at **\$0.00 cash spend**.

**Author:** Muza

---

## Global Non-Negotiable Constraints (Hardened Post Independent E2E Review)

1. **Zero raw customer rows & DBA safety:** `collectPgShape` MUST run inside `BEGIN TRANSACTION READ ONLY` with `SET LOCAL statement_timeout = '30s'`, `SET LOCAL lock_timeout = '2s'`, `SET LOCAL DateStyle = 'ISO, MDY'`, `SET LOCAL TimeZone = 'UTC'`, querying `pg_catalog.*` views exclusively (never raw `pg_statistic` or user tables). When `--ssl-ca` or `--ssl-no-verify` is provided, strip `sslmode`/`sslrootcert`/`sslcert`/`sslkey` from `URL.searchParams` so `pg-connection-string` never overwrites the explicit `ssl` config.
2. **Zero PII leaks (including small B2B DBs & expression indexes):** Check `SENSITIVE_COLUMN_DENY_REGEX` (`/(?:^id$|_id$|ssn|pin|age|dob|score|zip|year|birth|cvv|last4|salary|income|tax|phone|account|tenant|org|user|customer)/i`) + case-sensitive `/[a-z0-9]Id$/` (so `orgId`/`tenant_id` scrub without false-matching `is_valid`/`paid`/`grid`). Both `validatePgShape()` and `auditZeroPiiLeaks()` MUST inspect `idx.expression_attributes` in addition to `rel.attributes`.
3. **Zero `pg_restore_*_stats` warnings across PG 16, 17, 18:**
   - Unrecognized/domain-with-CHECK/composite/range types MUST degrade to `tier3_dropped` (never emitting `'__pgshape_mcv_001'` for non-text types).
   - `varchar(N)`/`bpchar(N)` MUST use collation-safe lowercase+digits (`0-9a-z`, `SINGLE_CHAR_MCV_POOL = '123456789'`) so `en_US.utf8` / `citext` never reject histogram order.
   - `bit(N)`/`varbit(N)` uses `atttypmod = N` directly (NOT `N - 4`); `interval` uses zero-padded `'000001 seconds'` + numeric comparison in `comparePgValues`; `oid` is in `INTEGER_UDTS`, `money` is in `DECIMAL_UDTS` (emitted without currency symbol); `normalizeMcvFreqs` applies across all 3 tiers.
   - Domains store `base_udt_name` / `base_typtype` on `AttributeStats` so `validatePgShape()` and `parameterizer.ts` resolve the underlying type cleanly.
   - Expression-index `'attnum', $3::smallint` restoration is gated on `serverVersionNum >= 180000` (avoiding PG 16/17 `pg_regresql` warnings).
4. **Full `pg_dump --schema-only` compatibility:**
   - Lexer-based `sanitizeDdlForShadow` strips `\restrict`/`\unrestrict`, cloud `OWNER TO`/`GRANT`/`REVOKE`/`CREATE POLICY`/`PUBLICATION`/`SUBSCRIPTION`/`EVENT TRIGGER`, `SET transaction_timeout`, non-empty `SET default_tablespace`, and orphaned `COMMENT ON EXTENSION <stripped>`.
   - Never prepends `CREATE SCHEMA IF NOT EXISTS` for `public`, `pg_catalog`, or `pg_*`.
   - Resets `SET search_path TO public, "$user";` immediately after DDL replay (and after PR migration replay); installs & qualifies `public.hypopg_*` in BOTH `hydrator.ts` and `explainer.ts`, while keeping `pg_restore_relation_stats`/`pg_restore_attribute_stats` unqualified for PG 16/17 compatibility.
   - Handles partitioned tables (`relkind = 'p'`, `inherited = true`, skipping `pg_restore_relation_stats` on `p`/`I`), schema drift (`skippedDrift: string[]`), and smart B-tree-safe `verifyHookOrder` with dynamic threshold.
5. **Two-phase PR migration replay:**
   - Before Phase 1, parse PR `migrationFiles` for `droppedIndexNames`, resolve against `baseShape.relations[].indexes`, and run `collectRepoQueriesForTables` BEFORE Phase 1 so `DROP INDEX` regressions compare Phase 1 (`INDEX_SCAN`) → Phase 3 (`SEQ_SCAN`).
   - Route `isMigrationFile()` exclusively to `migrationFiles` (never `prQueries`).
   - Phase 2 replays sanitized DDL (`CONCURRENTLY` stripped), discovers new indexes from `pg_catalog.pg_index`, re-restores `pg_restore_relation_stats` for non-partitioned tables & surviving indexes (fixing `index_build()` zeroing `reltuples`), restores estimated B-tree pages on newly created indexes, resets `search_path`, and updates `prShape`.
   - Per-query `EXPLAIN` errors inside `diffPrAgainstMain` degrade to `UNRESOLVABLE` (`EXPLAIN_ERROR`) instead of aborting the PR check.
6. **Real-world Prisma/Drizzle extraction:**
   - Quoted identifiers (`formatSqlIdent`) for PascalCase/camelCase and PG reserved words; raw unquoted names kept internally for shape lookup; double quotes stripped in `synthesizer.ts:parseLeadingIndexCols`.
   - Drizzle relational queries (`db.query.<table>.findMany|findFirst` with callback `t` + `ops`), RHS property-access bug fixed (`eq(orders.orgId, input.orgId)` emits placeholder unless `isJoinOn` or table in `allowedJoinTables`).
   - Prisma/Drizzle `update`/`updateMany`/`delete`/`deleteMany` + `.$executeRaw` (guarding `.delete()` against `Map.delete()`/`Set.delete()` by requiring `.where()`/`.returning()` + DB receiver or known table; using self-assignment `SET <col> = <col>` on non-generated column for dynamic `data`/`set`).
   - 4-tier `matchPrQueriesToBase` with strict `(!bq.enclosingSymbol && !pq.enclosingSymbol)` guard on Tier-3 proximity matching.
7. **Prebuilt GHCR images & <25s warm CI:**
   - Use `--tmpfs /var/lib/postgresql:rw,size=512m` (works uniformly on PG 16, 17, AND PG 18's `/var/lib/postgresql/18/docker` `PGDATA`!).
   - Compute `sha256sum` of `package-lock.json` in bash for `actions/cache@v4` key (never `hashFiles` on `github.action_path`); unique container name + dynamic port + `psql -c 'SELECT 1'` + base-schema fallback + `if: always()` cleanup.
   - `publish-shadow-images.yml` lowercases `repository_owner` (`tr '[:upper:]' '[:lower:]'`), smoke-tests `pg_regresql` + `hypopg` + `hypopg_relation_size > 1048576` on PG 16, 17, and 18 BEFORE pushing to GHCR.
   - `Dockerfile.shadow` pins `PG_REGRESQL_REF` via `git fetch --depth 1` (compatible with commit SHAs) with safe fallback.
8. **Zero fake cloud dollars & zero repo tool traces:** Every commit authored by `Muza`; zero references to disallowed tools/assistants.

---

## Execution Order (6 Focused Tasks)

1. **Task 1 (`src/schema.ts`, `src/scrubber.ts`, `src/collector.ts`, `tests/scrubber.test.ts`, `tests/collector_hydrator.test.ts`):** Domain/composite/range/interval/bit/oid/money/infinity/negative-scale/en_US.utf8 scrubber hardening, B2B ID deny-regex, `normalizeMcvFreqs`, `READ ONLY` tx + `DateStyle`/`TimeZone`/`timeout`, `--schemas auto`, partitioned parent & expression-index stats, `validatePgShape` & `auditZeroPiiLeaks` expression-attribute coverage.
2. **Task 2 (`src/hydrator.ts`, `src/explainer.ts`, `src/parameterizer.ts`, `tests/collector_hydrator.test.ts`):** Lexer-based `sanitizeDdlForShadow` (`\restrict`, cloud roles, policies, PG17 `transaction_timeout`, dynamic `pg_available_extensions`), `search_path` reset, `public.hypopg_*` qualification in `hydrator.ts` & `explainer.ts`, schema-drift introspection (`skippedDrift`), PG18-gated expression-index restore, smart `verifyHookOrder`, domain cast resolution in `parameterizer.ts`.
3. **Task 3 (`src/extractor.ts`, `src/synthesizer.ts`, `tests/extractor.test.ts`, `tests/synthesizer.test.ts`):** `formatSqlIdent` quoted PascalCase/camelCase + reserved keywords, Drizzle relational queries (`db.query.*.findMany|findFirst` + callback `t` + `ops`), RHS `input.orgId` bugfix, Prisma/Drizzle `update`/`delete` + `$executeRaw` (`Map.delete` guard + `SET col = col`), `enclosingSymbol`/`primaryTable`/`occurrenceIndex`, `synthesizer.ts` quoted-index dedupe & `UPDATE`/`DELETE` support.
4. **Task 4 (`src/migrations.ts`, `src/git_diff.ts`, `src/diff.ts`, `src/reporter.ts`, `src/cli.ts`, `tests/migrations.test.ts`, `tests/diff.test.ts`, `tests/git_diff.test.ts`, `tests/reporter_mcp.test.ts`):** PR migration DDL sanitizer + post-DDL stat re-hydration, pre-Phase-1 `DROP INDEX` repo-wide query scan, 4-tier `matchPrQueriesToBase`, two-phase `diffPrAgainstMain` with per-query error isolation, reporter migration & improved-plan sections, CLI `--flag=value` + `--ssl-ca`/`--ssl-no-verify`/`--schemas auto`/`--migrations-dir`/`--no-replay-migrations`.
5. **Task 5 (`package.json`, `docker/Dockerfile.shadow`, `action.yml`, `.github/workflows/publish-shadow-images.yml`, `.github/workflows/week3-action-e2e.yml`):** `"prepare": "npm run build"`, pinned `PG_REGRESQL_REF`, PG 16–18 `--tmpfs /var/lib/postgresql`, bash-hashed `actions/cache@v4`, GHCR pull-with-fallback, `if: always()` cleanup, lowercased GHCR owner + pre-push smoke test, and 2-stage Action E2E (regressed PR → migration-fixed green PR).
6. **Task 6 (`docs/DESIGN_PARTNER_KIT.md`, `docs/OUTREACH_AND_LAUNCH.md`, `examples/demo-pr/*`, `README.md`, `tests/demo_pr.test.ts`):** 5-min onboarding kit, RDS/Aurora/Supabase/Neon role & RLS matrix, CTO 60-second `jq`/`grep` Zero-PII audit protocol, Dhaka + Global outreach templates, `r/PostgreSQL` & HN `HypoPG` C-hook technical post outline, validated 10-second `examples/demo-pr/`, and live CI + GHCR publish verification.
