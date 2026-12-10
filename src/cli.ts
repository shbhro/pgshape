import { readFileSync, writeFileSync } from 'node:fs';
import { Client } from 'pg';
import { formatScorecardMarkdown, runBenchmark } from './benchmark';
import { collectPgShape } from './collector';
import { explainDualPass } from './explainer';
import { hydrateShadow } from './hydrator';
import type { PgShapeV1 } from './schema';

function parseFlags(args: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return flags;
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

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const shape = await collectPgShape(client, schemas);
    writeFileSync(out, JSON.stringify(shape, null, 2), 'utf8');
    console.log(
      `Collected .pgshape v${shape.version} (${shape.relations.length} relations, ${shape.warnings.length} warnings) -> ${out}`
    );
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
    if (report.warnings.length > 0) {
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
    default:
      console.error(
        'Usage: tsx src/cli.ts <collect|hydrate|explain|bench> [--url ...] [--truth ...] [--shadow ...]'
      );
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
