# PGShape 10-Second Demo PR

This self-contained example reproduces a real production-scale PostgreSQL query regression using **0 rows of customer data**:

- **`db/schema.sql`**: Multi-tenant `orders` table (1.5M rows in production) with `idx_orders_org_created (org_id, created_at DESC)`, but **no index on `order_number`**.
- **`db/prod.pgshape`**: Scrubbed Zero-PII catalog snapshot (~5 KB) representing 1,500,000 rows (`31,889` heap pages / `249.13 MiB`) and 35% whale-tenant skew on `org_id`.
- **`before/orders.repo.ts`**: `main` branch query filtering on indexed `(org_id, created_at DESC)`.
- **`after/orders.repo.ts`**: PR branch adds `findOrderByNumber(orderNumber)` filtering on unindexed `orders.order_number` (causing a full 1.5M-row `Seq Scan`).
- **`expected-pr-comment.md`**: Sample PR comment output matching `formatPrCommentMarkdown()` on PG 18 (`40701.60 → 2.27` planner cost, with Postgres choosing the hypothetical `CREATE INDEX CONCURRENTLY` index on the 0-row shadow DB). Note: file paths in local runs reflect your local checkout path.

## Run Locally (Requires Docker + Node 24)

```bash
# From repository root:
npm ci && npm run build
bash examples/demo-pr/run-demo.sh
```

What happens in ~10 seconds:
1. Starts an ephemeral 0-row PG 18 shadow container in RAM (`--tmpfs /var/lib/postgresql:rw,size=512m`).
2. Hydrates `db/schema.sql` + `db/prod.pgshape` (0 rows, 1.5M-row planner stats).
3. Runs `pgshape diff` comparing `before/orders.repo.ts` vs `after/orders.repo.ts`.
4. Reports the CRITICAL `Seq Scan` on `orders.order_number` with a `HypoPG`-verified `CREATE INDEX CONCURRENTLY` fix (>99.9% planner cost reduction), then cleans up the container automatically.
