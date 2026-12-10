import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { extractQueriesFromSource, type ExtractedQuery } from './extractor.js';
import { PR_COMMENT_MARKER } from './reporter.js';
import type { PgShapeV1 } from './schema.js';

export interface GitDiffCollectOptions {
  cwd?: string;
  baseRef: string;
  headRef?: string;
  shape?: PgShapeV1;
}

export interface GitDiffCollectedQueries {
  changedFiles: string[];
  baseQueries: ExtractedQuery[];
  prQueries: ExtractedQuery[];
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

/**
 * Collect changed SQL/TS/JS files between baseRef and headRef and extract both base and PR queries.
 */
export function collectBaseAndPrQueriesFromGit(
  opts: GitDiffCollectOptions
): GitDiffCollectedQueries {
  const cwd = opts.cwd ?? process.cwd();
  const headRef = opts.headRef ?? 'HEAD';

  const diffOut = runGit(
    ['diff', '--name-only', '--diff-filter=AM', `${opts.baseRef}...${headRef}`],
    cwd
  );

  const changedFiles = diffOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && SUPPORTED_EXT_RE.test(line));

  const baseQueries: ExtractedQuery[] = [];
  const prQueries: ExtractedQuery[] = [];

  for (const relPath of changedFiles) {
    const baseContent = tryReadGitFile(opts.baseRef, relPath, cwd);
    if (baseContent !== null) {
      baseQueries.push(...extractQueriesFromSource(relPath, baseContent, opts.shape));
    }

    let prContent: string | null = null;
    if (headRef === 'HEAD') {
      const abs = resolve(cwd, relPath);
      if (existsSync(abs)) {
        prContent = readFileSync(abs, 'utf8');
      }
    }
    if (prContent === null) {
      prContent = tryReadGitFile(headRef, relPath, cwd);
    }
    if (prContent !== null) {
      prQueries.push(...extractQueriesFromSource(relPath, prContent, opts.shape));
    }
  }

  return { changedFiles, baseQueries, prQueries };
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
  const existing = comments.find((c) => typeof c.body === 'string' && c.body.includes(PR_COMMENT_MARKER));

  if (existing) {
    const patchUrl = `${apiBase}/repos/${opts.owner}/${opts.repo}/issues/comments/${existing.id}`;
    const patchRes = await fetchFn(patchUrl, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ body: opts.body }),
    });
    if (!patchRes.ok) {
      throw new Error(`GitHub API update comment failed (${patchRes.status}): ${await patchRes.text()}`);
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
    throw new Error(`GitHub API create comment failed (${createRes.status}): ${await createRes.text()}`);
  }
  const created = (await createRes.json()) as { id: number; html_url?: string };
  return {
    action: 'created',
    commentId: created.id,
    url: created.html_url ?? '',
  };
}
