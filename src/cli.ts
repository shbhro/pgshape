#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { Client, type ClientConfig } from 'pg';
import { formatScorecardMarkdown, runBenchmark } from './benchmark.js';
import { collectPgShape } from './collector.js';
import { diffPrAgainstMain } from './diff.js';
import { explainDualPass } from './explainer.js';
import { extractQueriesFromSource, type ExtractedQuery } from './extractor.js';
import {
  collectBaseAndPrQueriesFromGit,
  collectRepoQueriesForTables,
  upsertStickyPrComment,
} from './git_diff.js';
import { hydrateShadow } from './hydrator.js';
import { runMcpStdioServer } from './mcp.js';
import {
  resolveDroppedIndexTables,
  sanitizeMigrationSqlForShadow,
} from './migrations.js';
import { formatPrCommentMarkdown } from './reporter.js';
import type { PgShapeV1 } from './schema.js';

function parseFlags(args: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) continue;
    const body = arg.slice(2);
    const eqIdx = body.indexOf('=');
    if (eqIdx > 0) {
      flags[body.slice(0, eqIdx)] = body.slice(eqIdx + 1);
      continue;
    }
    const next = args[i + 1];
    if (next && !next.startsWith('--')) {
      flags[body] = next;
      i++;
    } else {
      flags[body] = true;
    }
  }
  return flags;
}

function buildPgClientConfig(
  url: string,
  sslCaPath?: string,
  sslNoVerify?: boolean
): ClientConfig {
  if (!sslCaPath && !sslNoVerify) {
    return { connectionString: url };
  }
  // Strip pg-connection-string SSL query params so explicit ssl config is never overwritten
  const parsed = new URL(url);
  for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey']) {
    parsed.searchParams.delete(key);
  }
  if (sslCaPath) {
    return {
      connectionString: parsed.toString(),
      ssl: {
        ca: readFileSync(sslCaPath, 'utf8'),
        rejectUnauthorized: true,
      },
    };
  }
  return {
    connectionString: parsed.toString(),
    ssl: { rejectUnauthorized: false },
  };
}

function requireStringFlag(flags: Record<string, string | boolean>, name: string): string {
  const val = flags[name];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new Error(`Missing required flag --${name}`);
  }
  return val;
}

async function cmdCollect(flags: Record<string, string | boolean>): Promise<void> {
  const url = requireStringFlag(flags, 'url');
  const out = requireStringFlag(flags, 'out');
  const schemasRaw = typeof flags.schemas === 'string' ? flags.schemas : 'public';
  const schemas = schemasRaw.split(',').map((s) => s.trim()).filter(Boolean);
  const sslCa = typeof flags['ssl-ca'] === 'string' ? flags['ssl-ca'] : undefined;
  const sslNoVerify = Boolean(flags['ssl-no-verify']);
  const allowExactColumns =
    typeof flags['allow-exact-columns'] === 'string'
      ? flags['allow-exact-columns'].split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
  const allowExactEnums = Boolean(flags['allow-exact-enums']);

  const client = new Client(buildPgClientConfig(url, sslCa, sslNoVerify));
  await client.connect();
  try {
    const shape = await collectPgShape(client, schemas, {
      allowExactColumns,
      allowExactEnums,
    });
    writeFileSync(out, JSON.stringify(shape, null, 2), 'utf8');
    const retainedExact: string[] = [];
    for (const rel of shape.relations) {
      for (const attr of rel.attributes) {
        if (attr.scrub_tier === 'tier1_exact' && attr.udt_name !== 'bool') {
          retainedExact.push(`${rel.schemaname}.${rel.relname}.${attr.attname}`);
        }
      }
    }
    console.log(
      `Collected .pgshape v${shape.version} (${shape.relations.length} relations, ${shape.warnings.length} warnings) -> ${out}`
    );
    if (retainedExact.length > 0) {
      console.log(`Retained non-boolean tier1_exact columns (opt-in): ${retainedExact.join(', ')}`);
    } else {
      console.log('Retained non-boolean tier1_exact columns: none (strict Zero-PII default)');
    }
  } finally {
    await client.end();
  }
}

async function cmdHydrate(flags: Record<string, string | boolean>): Promise<void> {
  const url = requireStringFlag(flags, 'url');
  const schemaPath = requireStringFlag(flags, 'schema');
  const shapePath = requireStringFlag(flags, 'shape');
  const verifyHookOrder = Boolean(flags['verify-hook']);

  const ddlSql = readFileSync(schemaPath, 'utf8');
  const shape = JSON.parse(readFileSync(shapePath, 'utf8')) as PgShapeV1;

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const report = await hydrateShadow(client, ddlSql, shape, { verifyHookOrder });
    console.log(JSON.stringify(report, null, 2));
    if (report.statRestoreWarnings.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await client.end();
  }
}

async function cmdExplain(flags: Record<string, string | boolean>): Promise<void> {
  const url = requireStringFlag(flags, 'url');
  const shapePath = requireStringFlag(flags, 'shape');
  const sql = requireStringFlag(flags, 'sql');
  const mode = flags.mode === 'hot_tenant' ? 'hot_tenant' : 'typical';

  const shape = JSON.parse(readFileSync(shapePath, 'utf8')) as PgShapeV1;
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const res = await explainDualPass(client, sql, shape, { mode });
    console.log(
      JSON.stringify(
        {
          confidence: res.parameterized.confidence,
          pass1Sql: res.parameterized.pass1Sql,
          pass1: {
            scan: res.pass1.primaryScanClass,
            join: res.pass1.primaryJoinClass,
            totalCost: res.pass1.totalCost,
            planRows: res.pass1.planRows,
          },
          pass2: res.pass2
            ? {
                scan: res.pass2.primaryScanClass,
                join: res.pass2.primaryJoinClass,
                totalCost: res.pass2.totalCost,
                planRows: res.pass2.planRows,
              }
            : null,
          pass2Error: res.pass2Error,
          hotTenantFlip: res.hotTenantFlip,
        },
        null,
        2
      )
    );
  } finally {
    await client.end();
  }
}

async function cmdBench(flags: Record<string, string | boolean>): Promise<void> {
  const truthUrl = requireStringFlag(flags, 'truth');
  const shadowUrl = requireStringFlag(flags, 'shadow');
  const readerUrl = typeof flags.reader === 'string' ? flags.reader : undefined;
  const schemaPath = typeof flags.schema === 'string' ? flags.schema : 'bench/schema.sql';
  const queriesPath = typeof flags.queries === 'string' ? flags.queries : 'bench/queries.json';
  const reportOutPath = typeof flags.out === 'string' ? flags.out : 'bench_report.json';
  const shapeOutPath = typeof flags['shape-out'] === 'string' ? flags['shape-out'] : 'out.pgshape';
  const summaryOutPath =
    typeof flags['summary-out'] === 'string' ? flags['summary-out'] : 'summary.md';

  const report = await runBenchmark({
    truthUrl,
    shadowUrl,
    readerUrl,
    schemaPath,
    queriesPath,
    reportOutPath,
    shapeOutPath,
    summaryOutPath,
  });

  console.log(formatScorecardMarkdown(report.scorecard));

  if (!report.scorecard.gate1Passed) {
    process.exitCode = 1;
  }
}

async function cmdDiff(flags: Record<string, string | boolean>): Promise<void> {
  const url = requireStringFlag(flags, 'url');
  const shapePath = requireStringFlag(flags, 'shape');
  const prFilesRaw = requireStringFlag(flags, 'pr-files');
  const baseFilesRaw = typeof flags['base-files'] === 'string' ? flags['base-files'] : '';
  const commentOut = typeof flags['comment-out'] === 'string' ? flags['comment-out'] : undefined;
  const jsonOut = typeof flags['json-out'] === 'string' ? flags['json-out'] : undefined;
  const failOnCritical = Boolean(flags['fail-on-critical']);

  const shape = JSON.parse(readFileSync(shapePath, 'utf8')) as PgShapeV1;

  const extractList = (csv: string): ExtractedQuery[] => {
    const out: ExtractedQuery[] = [];
    for (const filePath of csv.split(',').map((s) => s.trim()).filter(Boolean)) {
      const content = readFileSync(filePath, 'utf8');
      out.push(...extractQueriesFromSource(filePath, content, shape));
    }
    return out;
  };

  const baseQueries = extractList(baseFilesRaw);
  const prQueries = extractList(prFilesRaw);

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const report = await diffPrAgainstMain(client, shape, baseQueries, prQueries);
    const markdown = formatPrCommentMarkdown(report);
    if (commentOut) {
      writeFileSync(commentOut, markdown, 'utf8');
    }
    if (jsonOut) {
      writeFileSync(jsonOut, JSON.stringify(report, null, 2), 'utf8');
    }
    console.log(markdown);
    if (failOnCritical && report.shouldFailCheck) {
      process.exitCode = 1;
    }
  } finally {
    await client.end();
  }
}

async function cmdPrCheck(flags: Record<string, string | boolean>): Promise<void> {
  const url = requireStringFlag(flags, 'url');
  const shapePath = requireStringFlag(flags, 'shape');
  const baseRef = typeof flags['base-ref'] === 'string' ? flags['base-ref'] : 'origin/main';
  const headRef = typeof flags['head-ref'] === 'string' ? flags['head-ref'] : 'HEAD';
  const cwd = typeof flags.cwd === 'string' ? flags.cwd : process.cwd();
  const migrationsDir =
    typeof flags['migrations-dir'] === 'string' ? flags['migrations-dir'] : undefined;
  const excludeSchemaFile = typeof flags.schema === 'string' ? flags.schema : undefined;
  const replayMigrations = !Boolean(flags['no-replay-migrations']);
  const commentOut = typeof flags['comment-out'] === 'string' ? flags['comment-out'] : undefined;
  const jsonOut = typeof flags['json-out'] === 'string' ? flags['json-out'] : undefined;
  const failOnCritical = Boolean(flags['fail-on-critical']);
  const postComment = Boolean(flags['post-comment']);

  const shape = JSON.parse(readFileSync(shapePath, 'utf8')) as PgShapeV1;
  const collected = collectBaseAndPrQueriesFromGit({
    cwd,
    baseRef,
    headRef,
    shape,
    migrationsDir,
    excludeSchemaFile,
  });

  const migrationFiles = replayMigrations ? collected.migrationFiles : [];
  const baseQueries = [...collected.baseQueries];
  const prQueries = [...collected.prQueries];

  // Pre-Phase-1 DROP INDEX repo-wide impact scan (must run before Phase 2 drops the index!)
  if (migrationFiles.length > 0) {
    const allDroppedNames: string[] = [];
    for (const m of migrationFiles) {
      allDroppedNames.push(...sanitizeMigrationSqlForShadow(m.sql).droppedIndexNames);
    }
    const droppedTables = resolveDroppedIndexTables(allDroppedNames, shape);
    if (droppedTables.length > 0) {
      const repoImpactQueries = collectRepoQueriesForTables({
        cwd,
        headRef,
        tables: droppedTables,
        shape,
        excludeFiles: new Set(collected.changedFiles),
      });
      baseQueries.push(...repoImpactQueries);
      prQueries.push(...repoImpactQueries);
    }
  }

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const report = await diffPrAgainstMain(client, shape, baseQueries, prQueries, {
      migrationFiles,
    });
    const markdown = formatPrCommentMarkdown(report);
    if (commentOut) {
      writeFileSync(commentOut, markdown, 'utf8');
    }
    if (jsonOut) {
      writeFileSync(jsonOut, JSON.stringify(report, null, 2), 'utf8');
    }
    console.log(markdown);

    if (postComment) {
      const token =
        (typeof flags.token === 'string' ? flags.token : undefined) ?? process.env.GITHUB_TOKEN;
      const repoSlug =
        (typeof flags.repo === 'string' ? flags.repo : undefined) ?? process.env.GITHUB_REPOSITORY;
      const prNumRaw =
        (typeof flags['pr-number'] === 'string' ? flags['pr-number'] : undefined) ??
        process.env.GITHUB_PR_NUMBER;

      if (token && repoSlug && repoSlug.includes('/') && prNumRaw) {
        const [owner, repo] = repoSlug.split('/', 2);
        const prNumber = Number(prNumRaw);
        if (Number.isInteger(prNumber) && prNumber > 0) {
          const res = await upsertStickyPrComment({
            owner,
            repo,
            prNumber,
            token,
            body: markdown,
          });
          console.log(`Sticky PR comment ${res.action} (id=${res.commentId})`);
        }
      }
    }

    if (failOnCritical && report.shouldFailCheck) {
      process.exitCode = 1;
    }
  } finally {
    await client.end();
  }
}

async function cmdMcp(flags: Record<string, string | boolean>): Promise<void> {
  const url = requireStringFlag(flags, 'url');
  const shapePath = requireStringFlag(flags, 'shape');
  const shape = JSON.parse(readFileSync(shapePath, 'utf8')) as PgShapeV1;

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await runMcpStdioServer({ client, shape });
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;
  const flags = parseFlags(rest);

  switch (command) {
    case 'collect':
      await cmdCollect(flags);
      break;
    case 'hydrate':
      await cmdHydrate(flags);
      break;
    case 'explain':
      await cmdExplain(flags);
      break;
    case 'bench':
      await cmdBench(flags);
      break;
    case 'diff':
      await cmdDiff(flags);
      break;
    case 'pr-check':
      await cmdPrCheck(flags);
      break;
    case 'mcp':
      await cmdMcp(flags);
      break;
    default:
      console.error(
        'Usage: pgshape <collect|hydrate|explain|bench|diff|pr-check|mcp> [--url ...] [--shape ...]'
      );
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
