<!-- pgshape-pr-comment -->
## PGShape Query Plan Check — Production-Scale Regression Detected

| Queries Checked | Plan Regressions | New Large Seq Scans | Hot-Tenant Skew Flips | Unresolvable Dynamic |
| :---: | :---: | :---: | :---: | :---: |
| 2 | 0 | 1 | 0 | 0 |

### 1. CRITICAL — `examples/demo-pr/after/orders.repo.ts:13` (`prisma`) · Confidence: `HIGH`

- **Status:** `NEW_SEQ_SCAN`
- **Table Physical Stats:** `public.orders` — **1,500,000** rows, **31,889** pages (**249.13 MB** heap)
- **PR Plan:** `SEQ_SCAN` (planner cost **~31,889+**)

**HypoPG-Verified Fix (Mathematically Verified on 0-Row Shadow DB):**
```sql
CREATE INDEX CONCURRENTLY idx_pgshape_orders_order_number ON public.orders (order_number);
```
- **Plan Improvement:** `SEQ_SCAN` → `INDEX_SCAN` (**99.99%** cost reduction)
- **Estimated Virtual Index Size:** **~56.06 MB** (`58.78 MB` decimal)
