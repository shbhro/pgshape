# PGShape

**Catch production-scale PostgreSQL query regressions on every Pull Request — using 0 rows of data and 0 bytes of customer PII.**

Your CI database has 50 seed rows, so a missing index passes every test — then triggers a full table scan on 1.5M production rows after deploy. PGShape hydrates a **0-row** version-matched PostgreSQL container (`PG 16 | 17 | 18`) with scrubbed production catalog statistics (`~50 KB` JSON you can audit in 60 seconds), replays your PR's SQL migrations, and verifies PR queries (raw SQL, Prisma, Drizzle) before merge with `HypoPG`-verified `CREATE INDEX CONCURRENTLY` fixes.

**[Overview Page](https://shbhro.github.io/pgshape/)** · **[5-Minute Setup Kit](docs/DESIGN_PARTNER_KIT.md)** · **[10-Second Local Demo PR](examples/demo-pr/README.md)** · **[Technical Launch Notes](docs/OUTREACH_AND_LAUNCH.md)**

---

## What PGShape Posts on Your Pull Request

When a PR adds an unindexed query (or drops an index still used elsewhere in your codebase), PGShape posts one sticky comment with physical facts and a `HypoPG` index suggestion where Postgres chose the hypothetical index on the 0-row shadow database:

> ### PGShape Query Plan Check — Action Required (Production-Scale Seq Scan Detected)
>
> | Queries Checked | Plan Regressions | New Large Seq Scans | Hot-Tenant Skew Flips | Unresolvable Dynamic |
> | :---: | :---: | :---: | :---: | :---: |
> | 2 | 0 | 1 | 0 | 0 |
>
> #### [CRITICAL] `examples/demo-pr/after/orders.repo.ts:13` (prisma) — NEW_SEQ_SCAN
> - **Plan:** `SEQ_SCAN` | **Planner Cost:** 40701.60 | **Confidence:** `HIGH`
> - **Production Table Scale:** `public.orders` — **1,500,000 rows** / 31,889 pages (**249.13 MB** heap)
>
> **HypoPG Index Suggestion** (Postgres chose hypothetical index on 0-row shadow DB; planner cost **40701.60 → 2.27**, **-99.99%**, estimated index size **56.06 MB**):
> ```sql
> CREATE INDEX CONCURRENTLY idx_pgshape_orders_order_number ON public.orders (order_number);
> ```

Commit that index in a PR migration (`prisma/migrations`, `drizzle/`, `supabase/migrations`, or `db/migrations`) and PGShape replays it automatically and flips the check to **GREEN**.

---

## Do You Actually Need PGShape?

| You **DO** need PGShape if… | You **DON'T** need PGShape yet if… |
| :--- | :--- |
| You run **PostgreSQL 16, 17, or 18** in production (RDS, Aurora, Supabase, Neon, Cloud SQL, or self-hosted). | You use MySQL, MongoDB, or SQLite instead of PostgreSQL. |
| Your production tables have **100K – 10M+ rows**, while CI tests run on tiny seed databases. | Your largest production tables are under **~10,000 rows** (a `Seq Scan` is already optimal). |
| You cannot copy production customer data / PII into GitHub Actions for compliance or speed reasons. | You already spin up full production-sized anonymized database clones on every Pull Request. |
| Your team ships queries via **raw SQL, Prisma, or Drizzle** (or AI coding agents) and wants index regressions caught before deploy. | You have a dedicated DBA manually running `EXPLAIN` on every PR against a production replica. |

---

## Verified Benchmark Results (5.5M Rows → 0-Row Shadow)

Measured across a 50-query multi-tenant SaaS benchmark (35% whale-tenant skew, 95%/0.5% status skew, partial & covering indexes, joins, JSONB, RLS, and 10 regression traps) comparing real 5.5M-row PostgreSQL plans against 0-row Zero-PII shadow plans:

| PostgreSQL Version | Plan-Class Match (All 50) | `HIGH`-Confidence Match | False-Positive `Seq Scan` | Cat. E Regression Recall | `HypoPG` Fix Agreement (vs Real Index) | 0-Row Virtual Index Size | PII Leaks / PG Warnings | Median `\|log10(cost_ratio)\|` |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **PostgreSQL 18** | **100.0% (50/50)** | **100.0% (46/46)** | **0.0% (0/39)** | **100.0% (10/10)** | **100.0% (5/5)** | **56.06 MiB (58.78 MB)** | **0 / 0** | **0.022** |
| **PostgreSQL 17** | **100.0% (50/50)** | **100.0% (46/46)** | **0.0% (0/38)** | **100.0% (10/10)** | **100.0% (5/5)** | **56.06 MiB (58.78 MB)** | **0 / 0** | **0.022** |
| **PostgreSQL 16** | **100.0% (50/50)** | **100.0% (46/46)** | **0.0% (0/38)** | **100.0% (10/10)** | **100.0% (5/5)** | **56.06 MiB (58.78 MB)** | **0 / 0** | **0.022** |

---

## Zero-PII Guarantee

`pgshape collect` runs inside `BEGIN TRANSACTION READ ONLY` with `statement_timeout = 10s` and `lock_timeout = 1s`, **never** runs `SELECT` against user tables, and **never** queries raw `pg_statistic`. Every column goes through Type-Tiered scrubbing before leaving your VPC:

- **Tier 1 Exact (Strict Opt-In):** Under the strict Zero-PII default, **only `bool` (`true`/`false`)** values are retained verbatim. `pg_enum` labels are dropped (`tier3_dropped`) and low-cardinality `int2`/`int4` columns are scrubbed (`tier2_synthetic`) unless you explicitly opt in via `--allow-exact-columns orders.status,users.role` or `--allow-exact-enums`. Sensitive column names (`/(?:^id$|_id$|ssn|pin|age|dob|score|zip|year|birth|cvv|last4|salary|income|tax|phone|account|tenant|org|user|customer)/i` or camelCase `*Id`) are always forced into Tier 2 even if allowlisted.
- **Tier 1 Coarsened (`date`, `timestamp`, `timestamptz`):** Histogram bounds coarsened to hour/day buckets, deduplicated strictly ascending (`infinity`/`-infinity` handled safely).
- **Tier 2 Synthetic (`text`, `varchar(N)`, `uuid`, `bigint`, `int4`, `int2`, `numeric`, `inet`, `bytea`, `time`, `timetz`, `interval`, `macaddr`, `money`, `oid`, `bit`, `varbit`):** 100% of raw values are stripped and replaced with PG-type-valid, `atttypmod`-bounded, collation-safe MCV-disjoint ascending tokens (`__pgshape_mcv_001`, `1000001`, `00000000-0000-0000-0000-000000000001`, `192.0.2.1`) while preserving exact `most_common_freqs`, `n_distinct`, `null_frac`, `avg_width`, and `correlation`.
- **Tier 3 Dropped (`jsonb`, `json`, `vector`, `tsvector`, `xml`, arrays, ranges, composites, checked domains, unknown UDTs):** MCVs and histograms dropped completely; scalar column width/null fraction retained.
- **Predicate-Free Index Metadata:** Exports only structured index metadata (`method`, `key_columns`, `include_columns`, `is_partial`, `is_expression`) — never calls `pg_get_indexdef()`, so partial-index `WHERE` literals cannot enter `.pgshape`.
- **RLS Self-Check:** Checks `row_security_active(c.oid)` and emits `MISSING_STATS_DUE_TO_RLS` + `LOW` confidence whenever a non-`BYPASSRLS` role cannot see `pg_stats`.
- **Two Artifacts Leave Your VPC:** Remember that CI receives both `db/prod.pgshape` (collected by PGShape) and `db/schema.sql` (`pg_dump --schema-only`, which includes DDL-level literals such as enum labels or partial-index `WHERE` clauses). Review both using the [60-Second CTO Zero-PII Audit Protocol](docs/DESIGN_PARTNER_KIT.md#3-cto--security-team-60-second-zero-pii-audit-protocol-both-artifacts).

---

## Quickstart (5 Minutes)

### 1. Collect a Zero-PII `.pgshape` snapshot inside your VPC

```bash
npm ci && npm run build

# Runs read-only catalog queries only — inspect prod.pgshape before committing/uploading
node dist/cli.js collect \
  --url "$PROD_READONLY_DATABASE_URL" \
  --schemas auto \
  --ssl-ca /path/to/ca-bundle.pem \
  --out db/prod.pgshape
```

### 2. Add the Drop-In GitHub Action to Your Repo

```yaml
name: PGShape PR Query Check
on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  pgshape:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: shbhro/pgshape@main
        with:
          pgshape-file: db/prod.pgshape
          schema-file: db/schema.sql
          pg-major: '18'
          base-ref: origin/${{ github.base_ref }}
          fail-on-critical: 'false'   # Start warn-only for Week 1; flip to 'true' once calibrated
          post-comment: 'true'
```

### 3. Local MCP Server (for Claude Code / Cursor / Codex)

Hydrate a local shadow container (`docker compose -f docker/docker-compose.yml up -d shadow`), then register `pgshape mcp` in your MCP client:

```json
{
  "mcpServers": {
    "pgshape": {
      "command": "node",
      "args": [
        "dist/cli.js",
        "mcp",
        "--url",
        "postgresql://postgres:postgres@127.0.0.1:54322/pgshape_bench",
        "--shape",
        "db/prod.pgshape"
      ]
    }
  }
}
```

Tools exposed:
- `explain_query` — Dual-Pass (`GENERIC_PLAN` + hot-tenant synthetic MCV) production-scale `EXPLAIN` with confidence badges.
- `suggest_verified_index` — Synthesizes 1–2 column B-tree candidates and returns the `HypoPG`-verified `CREATE INDEX CONCURRENTLY` winner with before/after planner cost and estimated virtual index size.

---

## CLI Commands

```bash
pgshape collect  --url <prod_url> --out <file.pgshape> [--schemas auto|public,billing] [--allow-exact-columns t.c,...] [--allow-exact-enums] [--ssl-ca <pem>] [--ssl-no-verify]
pgshape hydrate  --url <shadow_url> --schema <schema.sql> --shape <file.pgshape> [--verify-hook]
pgshape explain  --url <shadow_url> --shape <file.pgshape> --sql "<query>" [--mode typical|hot_tenant]
pgshape pr-check --url <shadow_url> --shape <file.pgshape> [--schema <schema.sql>] [--base-ref origin/main] [--migrations-dir <dir>] [--no-replay-migrations] [--fail-on-critical] [--post-comment]
pgshape diff     --url <shadow_url> --shape <file.pgshape> --pr-files <a.ts,b.sql> [--base-files <...>]
pgshape mcp      --url <shadow_url> --shape <file.pgshape>
pgshape bench    --truth <truth_url> --shadow <shadow_url> --schema bench/schema.sql --queries bench/queries.json
```

---

## License

Apache-2.0 — Copyright 2026 Muza.
