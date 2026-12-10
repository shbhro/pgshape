import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectBaseAndPrQueriesFromGit,
  collectRepoQueriesForTables,
  upsertStickyPrComment,
} from '../src/git_diff';
import { PR_COMMENT_MARKER } from '../src/reporter';
import type { PgShapeV1, PlannerGucs } from '../src/schema';

const SAMPLE_GUCS: PlannerGucs = {
  random_page_cost: '1.1',
  seq_page_cost: '1',
  effective_cache_size: '4GB',
  work_mem: '16MB',
  cpu_tuple_cost: '0.01',
  cpu_index_tuple_cost: '0.005',
  cpu_operator_cost: '0.0025',
  max_parallel_workers_per_gather: '2',
  parallel_tuple_cost: '0.1',
  parallel_setup_cost: '1000',
  default_statistics_target: '100',
  jit: 'off',
};

const FIXTURE_SHAPE: PgShapeV1 = {
  version: '1.0',
  captured_at: '2026-12-10T00:00:00Z',
  pg_major_version: 18,
  pg_server_version: '18.1',
  planner_gucs: SAMPLE_GUCS,
  warnings: [],
  relations: [
    {
      schemaname: 'public',
      relname: 'orders',
      relpages: 31889,
      reltuples: 1500000,
      relallvisible: 31889,
      rls_enabled: false,
      rls_blocked_stats: false,
      extended_stats_present: [],
      indexes: [],
      attributes: [
        {
          attname: 'org_id',
          data_type: 'bigint',
          udt_name: 'int8',
          typtype: 'b',
          atttypmod: -1,
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 8,
          n_distinct: 500,
          most_common_vals: ['1000001'],
          most_common_freqs: [0.35],
          histogram_bounds: ['2000001', '2000002'],
          correlation: 0.4,
          mcv_token_map_hint: { hot_top1: '1000001', cold_synthetic: '9000001', top1_freq: 0.35 },
        },
        {
          attname: 'order_number',
          data_type: 'character varying(32)',
          udt_name: 'varchar',
          typtype: 'b',
          atttypmod: 36,
          scrub_tier: 'tier2_synthetic',
          null_frac: 0,
          avg_width: 16,
          n_distinct: -1,
          most_common_vals: null,
          most_common_freqs: null,
          histogram_bounds: ['__pgshape_hb_0001', '__pgshape_hb_0002'],
          correlation: 0.01,
          mcv_token_map_hint: { hot_top1: null, cold_synthetic: '__pgshape_cold_0001', top1_freq: 0 },
        },
      ],
    },
  ],
};

describe('Week-3 Module 1: Git-Diff PR Collector & Sticky Comment Upserter', () => {
  it('1. collects base and PR queries from a real temporary git repo diff', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pgshape-git-test-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'safe.directory=*', ...args], {
        cwd: dir,
        encoding: 'utf8',
        stdio: 'pipe',
      });

    try {
      git('init', '-b', 'main');
      git('config', 'user.name', 'Muza');
      git('config', 'user.email', 'test@example.com');

      writeFileSync(
        join(dir, 'orders.ts'),
        `export function listOrders(orgId: number) {\n  return prisma.order.findMany({ where: { orgId }, take: 20 });\n}\n`,
        'utf8'
      );
      git('add', 'orders.ts');
      git('commit', '-m', 'base');

      git('checkout', '-b', 'pr-branch');
      writeFileSync(
        join(dir, 'orders.ts'),
        `export function listOrders(orderNumber: string) {\n  return prisma.order.findFirst({ where: { orderNumber } });\n}\n`,
        'utf8'
      );
      writeFileSync(
        join(dir, 'report.sql'),
        `SELECT id FROM orders WHERE order_number = 'ORD-1';\n`,
        'utf8'
      );
      writeFileSync(join(dir, 'NOTES.md'), '# unrelated docs\n', 'utf8');
      git('add', '.');
      git('commit', '-m', 'pr change');

      const collected = collectBaseAndPrQueriesFromGit({
        cwd: dir,
        baseRef: 'main',
        headRef: 'HEAD',
        shape: FIXTURE_SHAPE,
      });

      expect(collected.changedFiles).toEqual(['orders.ts', 'report.sql']);
      expect(collected.baseQueries).toHaveLength(1);
      expect(collected.baseQueries[0].sql).toContain('org_id =');
      expect(collected.prQueries).toHaveLength(2);
      expect(collected.prQueries.some((q) => q.file === 'orders.ts' && q.sql.includes('order_number ='))).toBe(true);
      expect(collected.prQueries.some((q) => q.file === 'report.sql' && q.sql.includes('order_number ='))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. upsertStickyPrComment posts a new comment when missing and patches existing sticky comment when present', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];

    const mockFetchCreate = async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? String(init.body) : undefined });
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify([{ id: 101, body: 'unrelated human comment' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: 202, html_url: 'https://github.com/o/r/pull/7#issuecomment-202' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    };

    const created = await upsertStickyPrComment({
      owner: 'shbhro',
      repo: 'demo',
      prNumber: 7,
      token: 'ghp_test',
      body: `${PR_COMMENT_MARKER}\n## Check 1`,
      fetchImpl: mockFetchCreate as typeof fetch,
    });
    expect(created.action).toBe('created');
    expect(created.commentId).toBe(202);
    expect(calls[1].method).toBe('POST');
    expect(calls[1].url).toContain('/repos/shbhro/demo/issues/7/comments');

    calls.length = 0;
    const mockFetchUpdate = async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? String(init.body) : undefined });
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(
          JSON.stringify([{ id: 303, body: `${PR_COMMENT_MARKER}\n## Old check` }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ id: 303, html_url: 'https://github.com/o/r/pull/7#issuecomment-303' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const updated = await upsertStickyPrComment({
      owner: 'shbhro',
      repo: 'demo',
      prNumber: 7,
      token: 'ghp_test',
      body: `${PR_COMMENT_MARKER}\n## New check`,
      fetchImpl: mockFetchUpdate as typeof fetch,
    });
    expect(updated.action).toBe('updated');
    expect(updated.commentId).toBe(303);
    expect(calls[1].method).toBe('PATCH');
    expect(calls[1].url).toContain('/repos/shbhro/demo/issues/comments/303');
  });

  it('3. routes PR migration SQL into migrationFiles and scans untouched repo queries for DROP INDEX tables', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pgshape-git-mig-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'safe.directory=*', ...args], {
        cwd: dir,
        encoding: 'utf8',
        stdio: 'pipe',
      });

    try {
      git('init', '-b', 'main');
      git('config', 'user.name', 'Muza');
      git('config', 'user.email', 'test@example.com');

      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'src/orders.repo.ts'),
        `export function listOrders(orgId: number) {\n  return prisma.order.findMany({ where: { orgId }, take: 20 });\n}\n`,
        'utf8'
      );
      git('add', '.');
      git('commit', '-m', 'base');

      git('checkout', '-b', 'drop-index-pr');
      mkdirSync(join(dir, 'prisma/migrations/20261210_drop_idx'), { recursive: true });
      writeFileSync(
        join(dir, 'prisma/migrations/20261210_drop_idx/migration.sql'),
        'DROP INDEX CONCURRENTLY IF EXISTS public.idx_orders_org;\n',
        'utf8'
      );
      git('add', '.');
      git('commit', '-m', 'drop index migration');

      const collected = collectBaseAndPrQueriesFromGit({
        cwd: dir,
        baseRef: 'main',
        headRef: 'HEAD',
        shape: FIXTURE_SHAPE,
      });

      expect(collected.migrationFiles).toHaveLength(1);
      expect(collected.migrationFiles[0].path).toBe(
        'prisma/migrations/20261210_drop_idx/migration.sql'
      );
      // Migration SQL must NOT also be parsed as query files
      expect(collected.prQueries).toHaveLength(0);

      const impacted = collectRepoQueriesForTables({
        cwd: dir,
        headRef: 'HEAD',
        tables: ['orders'],
        shape: FIXTURE_SHAPE,
      });
      expect(impacted).toHaveLength(1);
      expect(impacted[0].file).toBe('src/orders.repo.ts');
      expect(impacted[0].sql).toContain('org_id =');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
