# PGShape

**Catch production-scale PostgreSQL query regressions in Pull Requests — using 0 bytes of customer PII.**

PGShape extracts read-only catalog statistics (`pg_class`, `pg_index`, `pg_stats`, and 12 core planner GUCs) from production PostgreSQL (RDS, Aurora, Supabase, Neon, Cloud SQL, or self-hosted), strips all PII into a human-auditable ~50 KB `.pgshape` v1 JSON snapshot, restores those statistics into an ephemeral **0-row** version-matched shadow PostgreSQL container (`PG 16 | 17 | 18` + `pg_regresql` + patched `HypoPG 1.4.6`), replays PR SQL migrations, and verifies PR queries (raw SQL, Prisma, Drizzle) before merge with mathematically verified `CREATE INDEX CONCURRENTLY` fixes.

- **[5-Minute Design-Partner Onboarding Kit](docs/DESIGN_PARTNER_KIT.md)** — Least-privilege `pgshape_ro` role, RDS/Supabase/Neon SSL & RLS matrix, and 60-second CTO Zero-PII audit commands.
- **[10-Second Local Demo PR](examples/demo-pr/README.md)** — Reproduce a real 1.5M-row `Seq Scan` regression and HypoPG-verified fix with 0 rows of data.
- **[Outreach & Technical Launch Playbook](docs/OUTREACH_AND_LAUNCH.md)** — Gate-2 tracker and the `HypoPG 1.4.6` + `pg_regresql` C-hook patch writeup.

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

- **Tier 1 Exact (`bool`, `pg_enum`, non-sensitive low-cardinality status `int2`/`int4`):** Preserved for exact selectivity (`status = 'pending'`). Any column matching `/(?:^id$|_id$|ssn|pin|age|dob|score|zip|year|birth|cvv|last4|salary|income|tax|phone|account|tenant|org|user|customer)/i` or camelCase `*Id` is forced into Tier 2.
- **Tier 1 Coarsened (`date`, `timestamp`, `timestamptz`):** Histogram bounds coarsened to hour/day buckets, deduplicated strictly ascending (`infinity`/`-infinity` handled safely).
- **Tier 2 Synthetic (`text`, `varchar(N)`, `uuid`, `bigint`, `int4`, `int2`, `numeric`, `inet`, `bytea`, `time`, `timetz`, `interval`, `macaddr`, `money`, `oid`, `bit`, `varbit`):** 100% of raw values are stripped and replaced with PG-type-valid, `atttypmod`-bounded, collation-safe MCV-disjoint ascending tokens (`__pgshape_mcv_001`, `1000001`, `00000000-0000-0000-0000-000000000001`, `192.0.2.1`) while preserving exact `most_common_freqs`, `n_distinct`, `null_frac`, `avg_width`, and `correlation`.
- **Tier 3 Dropped (`jsonb`, `json`, `vector`, `tsvector`, `xml`, arrays, ranges, composites, checked domains, unknown UDTs):** MCVs and histograms dropped completely; scalar column width/null fraction retained.
- **RLS Self-Check:** Checks `row_security_active(c.oid)` and emits `MISSING_STATS_DUE_TO_RLS` + `LOW` confidence whenever a non-`BYPASSRLS` role cannot see `pg_stats`.

---

## Quickstart

### 1. Collect a Zero-PII `.pgshape` snapshot inside your VPC

```bash
npm ci && npm run build

# Runs read-only catalog queries only — inspect prod.pgshape before committing/uploading
node dist/cli.js collect \
  --url "$PROD_READONLY_DATABASE_URL" \
  --schemas auto \
  --ssl-ca /path/to/ca-bundle.pem \
  --out prod.pgshape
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

      - uses: shbhro/pgshape-spike@main
        with:
          pgshape-file: prod.pgshape
          schema-file: db/schema.sql
          pg-major: '18'
          base-ref: origin/${{ github.base_ref }}
          fail-on-critical: 'true'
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
        "prod.pgshape"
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
pgshape collect  --url <prod_url> --out <file.pgshape> [--schemas auto|public,billing] [--ssl-ca <pem>] [--ssl-no-verify]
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
