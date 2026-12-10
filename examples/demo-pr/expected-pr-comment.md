<!-- pgshape-pr-comment -->
## PGShape Query Plan Check — Action Required (Production-Scale Seq Scan Detected)

| Queries Checked | Plan Regressions | New Large Seq Scans | Hot-Tenant Skew Flips | Unresolvable Dynamic |
| :---: | :---: | :---: | :---: | :---: |
| 2 | 0 | 1 | 0 | 0 |

### [CRITICAL] `examples/demo-pr/after/orders.repo.ts:13` (prisma) — NEW_SEQ_SCAN

- **Plan:** `SEQ_SCAN` | **Planner Cost:** 40701.60 | **Confidence:** `HIGH`
- **Production Table Scale:** `public.orders` — **1,500,000 rows** / 31,889 pages (**249.13 MB** heap)

```sql
SELECT * FROM orders WHERE order_number = '__pgshape_cold_0001' LIMIT 1
```

**HypoPG Index Suggestion** (Postgres chose hypothetical index on 0-row shadow DB; planner cost **40701.60 → 2.27**, **-99.99%**, estimated index size **56.06 MB**):
```sql
CREATE INDEX CONCURRENTLY idx_pgshape_orders_order_number ON public.orders (order_number);
```
