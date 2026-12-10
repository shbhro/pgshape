import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditZeroPiiLeaks, DEFAULT_PII_SENTINELS } from '../src/benchmark';
import { validatePgShape, type PgShapeV1 } from '../src/schema';
import { extractQueriesFromSource } from '../src/extractor';

const DEMO_ROOT = join(process.cwd(), 'examples', 'demo-pr');

describe('Week-4 Task 6: 10-Second Demo PR Asset Integrity (examples/demo-pr)', () => {
  it('1. examples/demo-pr/db/prod.pgshape passes strict PgShapeV1 schema validation and Zero-PII audit', () => {
    const raw = readFileSync(join(DEMO_ROOT, 'db', 'prod.pgshape'), 'utf8');
    const parsed = JSON.parse(raw) as PgShapeV1;
    const errors = validatePgShape(parsed);

    expect(errors).toEqual([]);
    expect(parsed.version).toBe('1.0');
    expect(parsed.pg_major_version).toBe(18);
    expect(parsed.relations).toHaveLength(1);
    expect(parsed.relations[0].relname).toBe('orders');
    expect(parsed.relations[0].reltuples).toBe(1500000);

    const leaks = auditZeroPiiLeaks(parsed, DEFAULT_PII_SENTINELS);
    expect(leaks).toEqual([]);
  });

  it('2. before/orders.repo.ts and after/orders.repo.ts extract expected indexed and regressed Prisma queries', () => {
    const shape = JSON.parse(
      readFileSync(join(DEMO_ROOT, 'db', 'prod.pgshape'), 'utf8')
    ) as PgShapeV1;

    const beforeSrc = readFileSync(join(DEMO_ROOT, 'before', 'orders.repo.ts'), 'utf8');
    const afterSrc = readFileSync(join(DEMO_ROOT, 'after', 'orders.repo.ts'), 'utf8');

    const beforeQueries = extractQueriesFromSource('before/orders.repo.ts', beforeSrc, shape);
    const afterQueries = extractQueriesFromSource('after/orders.repo.ts', afterSrc, shape);

    expect(beforeQueries).toHaveLength(1);
    expect(beforeQueries[0].resolvable).toBe(true);
    expect(beforeQueries[0].enclosingSymbol).toBe('listRecentOrgOrders');
    expect(beforeQueries[0].sql).toContain('org_id =');

    expect(afterQueries).toHaveLength(2);
    expect(afterQueries.every((q) => q.resolvable)).toBe(true);
    const regressed = afterQueries.find((q) => q.enclosingSymbol === 'findOrderByNumber');
    expect(regressed).toBeDefined();
    expect(regressed?.sql).toContain('order_number =');
  });
});
