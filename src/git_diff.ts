import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { extractQueriesFromSource, type ExtractedQuery } from './extractor.js';
import { isMigrationFile, type PrMigrationFile } from './migrations.js';
import { PR_COMMENT_MARKER } from './reporter.js';
import type { PgShapeV1 } from './schema.js';

export interface GitDiffCollectOptions {
  cwd?: string;
  baseRef: string;
  headRef?: string;
  shape?: PgShapeV1;
  migrationsDir?: string;
  excludeSchemaFile?: string;
}

export interface GitDiffCollectedQueries {
  changedFiles: string[];
  baseQueries: ExtractedQuery[];
  prQueries: ExtractedQuery[];
  migrationFiles: PrMigrationFile[];
}

export interface RepoQueryScanOptions {
  cwd?: string;
  headRef?: string;
  tables: string[];
  shape?: PgShapeV1;
  excludeFiles?: Set<string>;
  maxFiles?: number;
}

export interface UpsertPrCommentOptions {
  owner: string;
  repo: string;
  prNumber: number;
  token: string;
  body: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface UpsertPrCommentResult {
  action: 'created' | 'updated';
  commentId: number;
  url: string;
}

const SUPPORTED_EXT_RE = /\.(?:sql|[cm]?ts|tsx|[cm]?js|jsx)$/i;
const SKIP_SCAN_PATH_RE =
  /(?:^|\/)(?:node_modules|dist|build|coverage|\.git|migrations|__tests__|tests)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function runGit(args: string[], cwd: string): string {
  return execFileSync('git', ['-c', 'safe.directory=*', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function tryReadGitFile(ref: string, filePath: string, cwd: string): string | null {
  try {
    return runGit(['show', `${ref}:${filePath}`], cwd);
  } catch {
    return null;
  }
}

function readWorkingOrRefFile(relPath: string, headRef: string, cwd: string): string | null {
  if (headRef === 'HEAD') {
    const abs = resolve(cwd, relPath);
    if (existsSync(abs)) {
      return readFileSync(abs, 'utf8');
    }
  }
  return tryReadGitFile(headRef, relPath, cwd);
}

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Collect changed SQL/TS/JS files between baseRef and headRef, routing migration SQL files
 * exclusively into migrationFiles (sorted lexicographically) and app query files into baseQueries/prQueries.
 */
export function collectBaseAndPrQueriesFromGit(
  opts: GitDiffCollectOptions
): GitDiffCollectedQueries {
  const cwd = opts.cwd ?? process.cwd();
  const headRef = opts.headRef ?? 'HEAD';
  const excludedSchema = opts.excludeSchemaFile ? normalizeRel(opts.excludeSchemaFile) : null;

  const diffOut = runGit(
    ['diff', '--name-only', '--diff-filter=AM', `${opts.baseRef}...${headRef}`],
    cwd
  );

  const changedFiles = diffOut
    .split(/\r?\n/)
    .map((line) => normalizeRel(line.trim()))
    .filter((line) => line.length > 0 && SUPPORTED_EXT_RE.test(line))
    .filter((line) => !excludedSchema || line !== excludedSchema);

  const baseQueries: ExtractedQuery[] = [];
  const prQueries: ExtractedQuery[] = [];
  const migrationFiles: PrMigrationFile[] = [];

  for (const relPath of changedFiles) {
    if (isMigrationFile(relPath, opts.migrationsDir)) {
      const sql = readWorkingOrRefFile(relPath, headRef, cwd);
      if (sql !== null && sql.trim().length > 0) {
        migrationFiles.push({ path: relPath, sql });
      }
      continue;
    }

    const baseContent = tryReadGitFile(opts.baseRef, relPath, cwd);
    if (baseContent !== null) {
      baseQueries.push(...extractQueriesFromSource(relPath, baseContent, opts.shape));
    }

    const prContent = readWorkingOrRefFile(relPath, headRef, cwd);
    if (prContent !== null) {
      prQueries.push(...extractQueriesFromSource(relPath, prContent, opts.shape));
    }
  }

  migrationFiles.sort((a, b) => a.path.localeCompare(b.path));
  return { changedFiles, baseQueries, prQueries, migrationFiles };
}

/**
 * Scan untouched repository files referencing any of `tables` (used BEFORE Phase 1 when a PR drops an index).
 */
export function collectRepoQueriesForTables(opts: RepoQueryScanOptions): ExtractedQuery[] {
  if (opts.tables.length === 0) return [];
  const cwd = opts.cwd ?? process.cwd();
  const headRef = opts.headRef ?? 'HEAD';
  const maxFiles = opts.maxFiles ?? 200;
  const excludeFiles = opts.excludeFiles ?? new Set<string>();

  let trackedRaw = '';
  try {
    trackedRaw = runGit(['ls-files'], cwd);
  } catch {
    return [];
  }

  const tableNeedles = new Set<string>();
  for (const tbl of opts.tables) {
    const lower = tbl.toLowerCase();
    tableNeedles.add(lower);
    if (lower.endsWith('s') && lower.length > 2) {
      tableNeedles.add(lower.slice(0, -1));
    }
    const camel = lower.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
    tableNeedles.add(camel.toLowerCase());
    if (camel.endsWith('s') && camel.length > 2) {
      tableNeedles.add(camel.slice(0, -1).toLowerCase());
    }
  }

  const candidateFiles = trackedRaw
    .split(/\r?\n/)
    .map((line) => normalizeRel(line.trim()))
    .filter(
      (relPath) =>
        relPath.length > 0 &&
        SUPPORTED_EXT_RE.test(relPath) &&
        !SKIP_SCAN_PATH_RE.test(relPath) &&
        !isMigrationFile(relPath) &&
        !excludeFiles.has(relPath)
    )
    .slice(0, maxFiles);

  const queries: ExtractedQuery[] = [];
  const tableLowerSet = new Set(opts.tables.map((t) => t.toLowerCase()));

  for (const relPath of candidateFiles) {
    const content = readWorkingOrRefFile(relPath, headRef, cwd);
    if (!content) continue;
    const lowerContent = content.toLowerCase();
    let mentionsTable = false;
    for (const needle of tableNeedles) {
      if (lowerContent.includes(needle)) {
        mentionsTable = true;
        break;
      }
    }
    if (!mentionsTable) continue;

    const extracted = extractQueriesFromSource(relPath, content, opts.shape);
    for (const q of extracted) {
      if (!q.resolvable) continue;
      const primaryMatch = q.primaryTable && tableLowerSet.has(q.primaryTable.toLowerCase());
      const sqlLower = q.sql.toLowerCase();
      const sqlMatch = [...tableLowerSet].some((t) => sqlLower.includes(t));
      if (primaryMatch || sqlMatch) {
        queries.push(q);
      }
    }
  }

  return queries;
}

/**
 * Create or update the sticky PGShape PR comment (identified by PR_COMMENT_MARKER) via GitHub REST API.
 */
export async function upsertStickyPrComment(
  opts: UpsertPrCommentOptions
): Promise<UpsertPrCommentResult> {
  const apiBase = (opts.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const fetchFn = opts.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'pgshape-cli/0.1.0',
  };

  const listUrl = `${apiBase}/repos/${opts.owner}/${opts.repo}/issues/${opts.prNumber}/comments?per_page=100`;
  const listRes = await fetchFn(listUrl, { method: 'GET', headers });
  if (!listRes.ok) {
    throw new Error(`GitHub API list comments failed (${listRes.status}): ${await listRes.text()}`);
  }
  const comments = (await listRes.json()) as Array<{ id: number; body?: string }>;
  const existing = comments.find(
    (c) => typeof c.body === 'string' && c.body.includes(PR_COMMENT_MARKER)
  );

  if (existing) {
    const patchUrl = `${apiBase}/repos/${opts.owner}/${opts.repo}/issues/comments/${existing.id}`;
    const patchRes = await fetchFn(patchUrl, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ body: opts.body }),
    });
    if (!patchRes.ok) {
      throw new Error(
        `GitHub API update comment failed (${patchRes.status}): ${await patchRes.text()}`
      );
    }
    const updated = (await patchRes.json()) as { id: number; html_url?: string };
    return {
      action: 'updated',
      commentId: updated.id,
      url: updated.html_url ?? '',
    };
  }

  const createUrl = `${apiBase}/repos/${opts.owner}/${opts.repo}/issues/${opts.prNumber}/comments`;
  const createRes = await fetchFn(createUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body: opts.body }),
  });
  if (!createRes.ok) {
    throw new Error(
      `GitHub API create comment failed (${createRes.status}): ${await createRes.text()}`
    );
  }
  const created = (await createRes.json()) as { id: number; html_url?: string };
  return {
    action: 'created',
    commentId: created.id,
    url: created.html_url ?? '',
  };
}
