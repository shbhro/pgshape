# PGShape Design-Partner Outreach & Technical Launch Playbook

This document captures concrete, no-hype outreach templates, Gate-2 design-partner tracking, and the technical launch outline built strictly around **verified physical benchmarks** (never synthetic cloud cost guesses).

---

## 1. Verified Facts You Can Cite Honestly

- **Triple-Version Gate-1 Benchmark (PG 16, 17, 18 on 5.5M-row multi-tenant SaaS dataset -> 0-row shadow):**
  - **100.0% (50/50)** plan-class match across all 3 versions (150/150 total)
  - **100.0% (46/46)** HIGH-confidence plan match
  - **0.0% (0/38–39)** false-positive `Seq Scan` alerts
  - **100.0% (10/10)** Category-E regression trap recall
  - **100.0% (5/5)** `HypoPG` virtual index agreement against real materialized indexes
  - **56.06 MiB (58.78 MB)** virtual index size on a 0-row table via our 7-line `HypoPG 1.4.6` + `pg_regresql` C-hook patch (vs. broken 8 KB / 1-page stock behavior)
  - **0** PII leaks and **0** PostgreSQL stat-restore warnings
  - **0.022** median `|log10(shadow_cost / truth_cost)|`
- **Price & Hosting:** Apache-2.0 open-core CLI + GitHub Action + MCP server; \$0 to self-host in standard GitHub Actions runners.

---

## 2. Outreach Templates

### Template A — Dhaka Engineering Lead / CTO (Warm WhatsApp / LinkedIn DM)

> Hey [Name] — quick technical question. Are you still running PostgreSQL in prod for [Company]?
>
> I built an Apache-2.0 GitHub Action called **PGShape** that catches production-scale `Seq Scan` regressions on PRs (raw SQL, Prisma, Drizzle) using a **0-row shadow Postgres container** hydrated with scrubbed catalog stats — **0 bytes of customer PII** ever leave your VPC, and it verifies `CREATE INDEX CONCURRENTLY` fixes with `HypoPG` before merge.
>
> We benchmarked it against a 5.5M-row PG 16/17/18 dataset: 50/50 plan-class match, 0% false positives, 0 PII leaks.
>
> I'm looking for 3–5 Postgres engineering teams to run it in **warn-only mode** for 2 weeks (takes ~5 minutes to set up with a read-only catalog role + 60-second `jq` PII audit). Would you be open to trying it on one repo next week? Happy to pair on setup in 15 mins.

### Template B — Global Postgres / Backend Staff Engineer (Cold Email / X / Discord)

> **Subject:** Catching prod-scale Postgres Seq Scans in PRs with 0 rows of data (Apache-2.0)
>
> Hi [Name],
>
> Saw your post on [specific Postgres / Prisma / Drizzle scaling thread].
>
> One problem that kept biting us: CI runs against a 50-row seed DB where every query looks fast, and then a missing index or bad `ORDER BY` triggers a full table scan on a multi-million-row table after deploy. Staging clones help, but cloning PII into CI is a compliance headache and slow.
>
> I built **PGShape** (Apache-2.0) to solve this with Postgres's own planner statistics:
> 1. `pgshape collect` reads only `pg_stats` / `pg_class` / `pg_index` (read-only transaction, zero table `SELECT`s) and replaces all text/UUID/ID values with synthetic ascending tokens (`~50 KB` JSON you can audit with `grep`/`jq` in 60 seconds).
> 2. In GitHub Actions, it hydrates a **0-row PG 16/17/18 shadow container** (`pg_regresql` + patched `HypoPG 1.4.6`), replays any PR migrations, compares `main` vs PR plans, and outputs a `HypoPG`-verified `CREATE INDEX CONCURRENTLY` fix.
>
> Benchmarked at 150/150 (100%) plan-class match across PG 16, 17, and 18 against a real 5.5M-row DB with 0% false positives.
>
> Would you be willing to test it in warn-only mode on one PR workflow and tell me where it breaks on your real schema? Onboarding kit is 5 minutes: `docs/DESIGN_PARTNER_KIT.md`.
>
> — Muza

---

## 3. Gate-2 Design-Partner Validation Tracker

**Gate-2 Success Bar (before building any paid cloud dashboard or SaaS billing):**
- **5 active repos** running PGShape in CI on real PRs (at least 2 weeks)
- **>= 3 real production-scale query regressions** caught before merge
- **< 10% false-positive / noisy comment rate** reported by partner engineers
- **>= 2 teams** explicitly asking for hosted PR tracking, multi-repo drift alerts, or team SSO

| # | Team / Company | Region | PG Version | ORM / Stack | Setup Date | PRs Checked | Real Regressions Caught | False Positives | Feedback / Blockers |
| :---: | :--- | :---: | :---: | :--- | :---: | :---: | :---: | :---: | :--- |
| 1 | *(Design Partner 1)* | Dhaka / Global | PG 16/17/18 | Prisma / Drizzle / SQL | TBD | 0 | 0 | 0 | |
| 2 | *(Design Partner 2)* | Dhaka / Global | PG 16/17/18 | Prisma / Drizzle / SQL | TBD | 0 | 0 | 0 | |
| 3 | *(Design Partner 3)* | Dhaka / Global | PG 16/17/18 | Prisma / Drizzle / SQL | TBD | 0 | 0 | 0 | |
| 4 | *(Design Partner 4)* | Dhaka / Global | PG 16/17/18 | Prisma / Drizzle / SQL | TBD | 0 | 0 | 0 | |
| 5 | *(Design Partner 5)* | Dhaka / Global | PG 16/17/18 | Prisma / Drizzle / SQL | TBD | 0 | 0 | 0 | |

---

## 4. Technical Launch Post Outline (`r/PostgreSQL` & Hacker News `Show HN`)

**Title Idea:**
- **HN / Show HN:** `Show HN: PGShape – Verify Postgres query plans on 0-row CI DBs (and a 7-line HypoPG C-hook bug)`
- **r/PostgreSQL:** `We got 100% (150/150) plan-class match on 0-row PG 16/17/18 shadow DBs — and found why HypoPG reports 8 KB virtual indexes with restored stats`

### Structure (Engineer-to-Engineer, Zero Marketing Fluff)

1. **The Problem:** Why CI seed DBs lie (50 rows -> Seq Scan is optimal; 1.5M rows -> outage) and why staging clones fail security/speed budgets.
2. **The Core Architecture:**
   - Type-tiered Zero-PII scrubbing (`tier1_exact`, `tier1_coarsened`, `tier2_synthetic`, `tier3_dropped`) preserving exact selectivity, MCV frequencies, correlation, and `atttypmod` bounds.
   - Dual-pass `EXPLAIN`: `GENERIC_PLAN` for typical tenants + synthetic top-1 MCV pass to detect whale-tenant plan flips (`INDEX_SCAN -> SEQ_SCAN`).
   - Two-phase PR migration replay (`CREATE INDEX` on a 0-row table zeroes `pg_class.reltuples` via `index_update_stats()` unless you immediately re-hydrate heap + estimated B-tree index pages).
3. **The C-Internals Discovery (The Hook Readers Will Bookmark):**
   - When combining `pg_regresql` + `HypoPG 1.4.6` on a 0-row hydrated table, **both** `session_preload_libraries` orders fail silently on stock `HypoPG`!
   - Why: `HypoPG`'s `hypo_get_relation_info_hook` injects hypothetical indexes **before** calling `prev_get_relation_info_hook`, while `pg_regresql` calls `prev_hook` **before** `override_relation_stats()`. Worse, `hypopg_relation_size()` calls `estimate_rel_size()` directly, reading `0` physical pages on disk and bypassing planner hooks entirely.
   - Result on stock `HypoPG`: every hypothetical index on a 0-row hydrated table is sized at **8,192 bytes (1 page)** — making every virtual index look artificially free.
   - Our 7-line patch (`docker/hypopg-shadow-stats.patch` in `hypopg_index.c:2149`) checks `rel->rd_rel->relpages` / `reltuples` when physical relation size is 0: virtual index size jumps from **8,192 bytes -> 58,785,792 bytes (56.06 MiB)**, matching real 5.5M-row index sizing and achieving 5/5 `HypoPG` vs real-index agreement across PG 16, 17, and 18.
4. **Honest Limitations:**
   - Dynamic ORM filters (`where: dynamicObj`) are flagged `UNRESOLVABLE_DYNAMIC` instead of guessed.
   - RLS tables without `BYPASSRLS` emit `MISSING_STATS_DUE_TO_RLS` + `LOW` confidence.
   - Multi-column extended statistics (`CREATE STATISTICS`) are flagged `LOW` confidence rather than fabricated.
5. **Try It in 10 Seconds:** Link directly to `examples/demo-pr/` and `docs/DESIGN_PARTNER_KIT.md`.
