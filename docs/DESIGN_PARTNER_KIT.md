# PGShape Design-Partner Onboarding Kit (5-Minute Setup)

PGShape verifies Pull Request query plans (raw SQL, Prisma, Drizzle) against a **0-row, version-matched PostgreSQL shadow container** hydrated with your production catalog statistics — using **0 bytes of customer PII** and **zero production traffic impact**.

---

## 1. Create a Least-Privilege Read-Only Role (1 Minute)

PGShape **never** runs `SELECT` on user tables and **never** queries raw `pg_statistic`. Every collector call runs inside `BEGIN TRANSACTION READ ONLY` with `statement_timeout = 10s` and `lock_timeout = 1s`, followed by `ROLLBACK`.

Run this once on your primary or read replica:

```sql
-- 1. Create a non-superuser read-only role
CREATE ROLE pgshape_ro LOGIN PASSWORD '<strong-random-password>';

-- 2. Allow connection to your application database
GRANT CONNECT ON DATABASE <your_db> TO pgshape_ro;

-- 3. Allow visibility into catalog metadata + pg_stats for your application schemas
GRANT USAGE ON SCHEMA public TO pgshape_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO pgshape_ro;
-- Optional: if you have additional schemas (e.g. billing, analytics)
-- GRANT USAGE ON SCHEMA billing TO pgshape_ro;
-- GRANT SELECT ON ALL TABLES IN SCHEMA billing TO pgshape_ro;
```

### Managed PostgreSQL Provider Matrix (SSL & RLS)

| Provider | SSL / TLS Flags for `pgshape collect` | RLS Behavior & Recommendation |
| :--- | :--- | :--- |
| **AWS RDS / Aurora** | `--ssl-ca /path/to/rds-global-bundle.pem` (strips `?sslmode=` conflict automatically) | Tables with `ENABLE ROW LEVEL SECURITY` hide `pg_stats` from non-`BYPASSRLS` roles. Grant `ALTER ROLE pgshape_ro BYPASSRLS;` (requires `rds_superuser`) OR accept PGShape's `MISSING_STATS_DUE_TO_RLS` + `LOW` confidence badge on RLS tables. |
| **Supabase** | Use the **direct** (port `5432`) or **session pooler** URL with `--ssl-ca prod-ca-2021.crt` (avoid PgBouncer transaction-mode port `6543` for catalog collection) | `postgres` role has `BYPASSRLS`; custom `pgshape_ro` roles are `NOBYPASSRLS`. On RLS-protected tables, either run collection from your CI/bastion as a `BYPASSRLS` read-only role or let PGShape flag RLS tables as `LOW` confidence. |
| **Neon** | Direct endpoint URL (`?sslmode=require` works out of the box) | Same PostgreSQL `pg_stats` visibility rule: `BYPASSRLS` sees stats on RLS tables; `NOBYPASSRLS` triggers `MISSING_STATS_DUE_TO_RLS` + `LOW` confidence without failing the run. |
| **Google Cloud SQL** | Cloud SQL Auth Proxy (`127.0.0.1`) or `--ssl-ca server-ca.pem` | Standard PostgreSQL `pg_stats` visibility rules. |
| **Self-Hosted / Docker** | Direct TCP or `--ssl-ca` if TLS is enabled | Standard PostgreSQL `pg_stats` visibility rules. |

> **Important:** Even with `GRANT SELECT`, `pgshape collect` only reads `pg_catalog.pg_class`, `pg_catalog.pg_index`, `pg_catalog.pg_attribute`, `pg_catalog.pg_type`, `pg_catalog.pg_constraint`, `pg_catalog.pg_statistic_ext`, `pg_catalog.pg_stats`, and 12 planner GUCs (`pg_settings`). PostgreSQL enforces `SELECT` privilege on a relation before exposing its rows in the `pg_stats` system view.

---

## 2. Export Schema DDL + Collect `.pgshape` Inside Your VPC (2 Minutes)

Run these commands from your VPC bastion, CI runner with replica access, or laptop over VPN (requires Node 24):

```bash
# 1. Export schema-only DDL (0 rows, 0 data)
pg_dump --schema-only --no-owner --no-privileges \
  "$PROD_READONLY_DATABASE_URL" > db/schema.sql

# 2. Clone & build PGShape CLI locally
git clone https://github.com/shbhro/pgshape.git /tmp/pgshape
npm --prefix /tmp/pgshape ci && npm --prefix /tmp/pgshape run build

# 3. Collect scrubbed Zero-PII statistics (~50 KB JSON, strict default)
node /tmp/pgshape/dist/cli.js collect \
  --url "$PROD_READONLY_DATABASE_URL" \
  --schemas auto \
  --ssl-ca /path/to/ca-bundle.pem \
  --out db/prod.pgshape
```

- **Strict Zero-PII Default:** By default, **only boolean (`true`/`false`)** values are retained verbatim. All `pg_enum` labels are dropped (`tier3_dropped`) and all `int2`/`int4` columns are replaced with synthetic integers (`tier2_synthetic`) so an email, slug, or sensitive label stored in an enum can never leak.
- **Optional Explicit Opt-In:** If you want exact selectivity on audited non-sensitive status columns (e.g., `orders.status`), pass `--allow-exact-columns orders.status,users.role` (or `--allow-exact-enums` if every enum in your schema contains only non-sensitive labels). `pgshape collect` prints every non-boolean `tier1_exact` column retained at the end of the run.
- `--schemas auto` automatically discovers every non-system schema in your database (excluding `pg_*`, `information_schema`, `auth`, `storage`, `realtime`, `supabase_*`, `extensions`, `vault`, `graphql*`, `pgbouncer`, `pgsodium`, `cron`, `net`, `tiger`, `topology`). Use `--schemas public,billing` for an explicit allowlist.

---

## 3. CTO / Security Team 60-Second Zero-PII Audit Protocol (Both Artifacts)

**Two files leave your VPC for CI:** `db/prod.pgshape` (collected by PGShape) and `db/schema.sql` (exported by `pg_dump --schema-only`). Review **both** before committing or uploading:

### A. Audit `db/prod.pgshape` (PGShape catalog snapshot)

```bash
# 1. Confirm file size is tiny (typically 20 KB - 150 KB, zero row payloads)
ls -lh db/prod.pgshape

# 2. Primary audit: inspect EVERY tier1_exact column (under strict default, only booleans appear)
jq '[.relations[] | .relname as $t | .attributes[] | select(.scrub_tier == "tier1_exact") | {table: $t, col: .attname, type: .udt_name, vals: .most_common_vals}]' db/prod.pgshape

# 3. Confirm indexes contain structured metadata only (no raw indexdef / WHERE SQL)
jq '[.relations[].indexes[] | has("indexdef")] | any' db/prod.pgshape
# Must print: false

# 4. Inspect scrub tier breakdown across all columns
jq '[.relations[].attributes[].scrub_tier] | group_by(.) | map({tier: .[0], count: length})' db/prod.pgshape

# 5. Spot check: search for known email domains, phones, or IDs (must return exit code 1 / 0 matches)
grep -iE '(@gmail\.com|@yourcustomer\.com|\+880|\+1-[0-9]{3}|[0-9]{3}-[0-9]{2}-[0-9]{4})' db/prod.pgshape
```

### B. Audit `db/schema.sql` (`pg_dump --schema-only` output)

PGShape never copies table rows, **but `pg_dump --schema-only` includes schema-level literals** written into your DDL (such as `CREATE TYPE ... AS ENUM (...)`, partial-index `WHERE` clauses, `CHECK`/`DEFAULT` constants, and `CREATE POLICY` rules). Review `db/schema.sql` before it leaves your VPC:

```bash
# Inspect all schema-level literals in db/schema.sql (enums, partial-index WHEREs, CHECKs, DEFAULTs, RLS policies)
grep -niE '(CREATE TYPE .+ AS ENUM|WHERE |CHECK \(|DEFAULT '\''|CREATE POLICY)' db/schema.sql
```

If your schema contains sensitive literal values inside an enum or partial-index `WHERE` clause, redact or replace those literals in the CI copy of `db/schema.sql` (or keep both files in a private repo/artifact) before pushing.

**What you will see in `db/prod.pgshape` (under strict default):**
- **Only `bool` columns** appear in `tier1_exact` unless you explicitly opted in via `--allow-exact-columns` / `--allow-exact-enums`.
- **Indexes contain structured metadata only** (`method`, `key_columns`, `include_columns`, `is_partial`, `is_expression`) — `pg_get_indexdef()` is never queried or exported, so partial-index `WHERE` literals cannot enter `prod.pgshape`.
- Every `text`, `varchar`, `uuid`, `bigint`, `int2`, `int4`, `numeric`, `inet`, `bytea`, and sensitive column (`id`, `*_id`, `*Id`, `ssn`, `pin`, `age`, `dob`, `score`, `zip`, `year`, `birth`, `cvv`, `last4`, `salary`, `income`, `tax`, `phone`, `account`, `tenant`, `org`, `user`, `customer`) is `tier2_synthetic` — replaced with synthetic ascending tokens (`__pgshape_mcv_001`, `1000001`, `00000000-0000-0000-0000-000000000001`, `192.0.2.1`).
- Every `pg_enum` (unless opted in), `jsonb`, `json`, `vector`, `tsvector`, `xml`, array, range, composite, or checked-domain column is `tier3_dropped` — `most_common_vals` and `histogram_bounds` are `null`.

---

## 4. Drop-In GitHub Action Workflow (2 Minutes)

Create `.github/workflows/pgshape-pr-check.yml`:

```yaml
name: PGShape Query Plan Check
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
        continue-on-error: true           # Optional during Week 1 so setup/infra errors never block merges either
        with:
          pgshape-file: db/prod.pgshape
          schema-file: db/schema.sql
          pg-major: '18'                  # '16', '17', or '18' matching production
          base-ref: origin/${{ github.base_ref }}
          fail-on-critical: 'false'       # Query findings won't fail the check; flip to 'true' once calibrated
          post-comment: 'true'
```

### How PR Migrations Are Handled Automatically

If a Pull Request introduces a SQL migration (`prisma/migrations/**/migration.sql`, `drizzle/**/*.sql`, `supabase/migrations/*.sql`, `db/migrations/*.sql`, or a custom `--migrations-dir`):
1. **Phase 1:** PGShape explains `main` base queries against the pre-migration shadow DB.
2. **Phase 2:** PGShape sanitizes and replays the PR's DDL (`CREATE INDEX CONCURRENTLY` -> `CREATE INDEX`, skipping DML/transactions/`ANALYZE`), then re-hydrates parent table row counts and estimates realistic B-tree pages for newly added indexes.
3. **Phase 3:** PGShape explains the PR's queries (plus any untouched repo queries referencing a table whose index was dropped by `DROP INDEX`) against the post-migration shadow DB.
4. Adding the missing index in a PR migration immediately flips the check from **CRITICAL** to **GREEN**.

---

## 5. Recommended Snapshot Refresh Cadence & Local MCP

- **Refresh Cadence:** Re-run `pgshape collect` + `pg_dump --schema-only` **weekly** (or after major table growth / schema migrations) via a scheduled read-only job inside your VPC. Plan shapes remain stable even across minor schema drift — PGShape skips missing/dropped columns gracefully (`skippedDrift`) instead of failing.
- **Local Coding-Agent MCP:** Developers can point Claude Code, Cursor, or Codex at a local 0-row shadow container (`pgshape mcp --url ... --shape db/prod.pgshape`) so queries get verified with `explain_query` and `suggest_verified_index` **before** opening a PR.

---

## Support & Feedback

- Repository: `https://github.com/shbhro/pgshape`
- Issues / Design-Partner Feedback: Open a GitHub issue or contact **Muza** directly.
