import type { PrDiffReport, QueryRegressionFinding } from './diff.js';

export const PR_COMMENT_MARKER = '<!-- pgshape-pr-comment -->';

function formatBytesMb(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return 'n/a';
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatFinding(f: QueryRegressionFinding): string {
  const lines: string[] = [];
  const badge =
    f.severity === 'CRITICAL'
      ? 'CRITICAL'
      : f.severity === 'WARNING'
        ? 'WARNING'
        : f.severity;

  lines.push(`### [${badge}] \`${f.file}:${f.line}\` (${f.sourceKind}) — ${f.status}`);
  lines.push('');

  if (f.status === 'UNRESOLVABLE') {
    lines.push(
      `- **Reason:** \`${f.unresolvableReason ?? 'UNRESOLVABLE_DYNAMIC'}\` — dynamic query builder could not be statically resolved (skipped instead of guessing).`
    );
    return lines.join('\n');
  }

  const scanDesc = f.basePlan
    ? `\`${f.basePlan.primaryScanClass}\` → \`${f.prPlan?.primaryScanClass ?? 'UNKNOWN'}\``
    : `\`${f.prPlan?.primaryScanClass ?? 'UNKNOWN'}\``;
  const costDesc =
    f.basePlan && f.prPlan
      ? `${f.basePlan.totalCost.toFixed(2)} → ${f.prPlan.totalCost.toFixed(2)}${
          f.costMultiplier !== null ? ` (${f.costMultiplier.toFixed(1)}x)` : ''
        }`
      : `${f.prPlan?.totalCost.toFixed(2) ?? 'n/a'}`;

  lines.push(`- **Plan:** ${scanDesc} | **Planner Cost:** ${costDesc} | **Confidence:** \`${f.confidence}\``);

  if (f.tableStats) {
    lines.push(
      `- **Production Table Scale:** \`${f.tableStats.table}\` — **${Math.round(f.tableStats.reltuples).toLocaleString('en-US')} rows** / ${f.tableStats.relpages.toLocaleString('en-US')} pages (**${f.tableStats.heapMb.toFixed(2)} MB** heap)`
    );
  }

  if (f.hotTenantFlip && f.pass2ScanClass) {
    lines.push(
      `- **Hot-Tenant Skew Advisory:** Indexed for typical tenants, flips to \`${f.pass2ScanClass}\` for top-1 skewed tenant.`
    );
  }

  lines.push('', '```sql', f.sql, '```');

  if (f.verifiedFix) {
    const fix = f.verifiedFix;
    lines.push(
      '',
      `**HypoPG Index Suggestion** (Postgres chose hypothetical index on 0-row shadow DB; planner cost **${fix.result.before.totalCost.toFixed(2)} → ${fix.result.after.totalCost.toFixed(2)}**, **-${fix.result.costReductionPct.toFixed(2)}%**, estimated index size **${formatBytesMb(fix.result.hypopgSizeBytes)}**):`,
      '```sql',
      `${fix.candidate.ddl};`,
      '```'
    );
  }

  return lines.join('\n');
}

/**
 * Render a sticky GitHub PR comment reporting verifiable physical facts only (zero fake cloud dollar guesses).
 */
export function formatPrCommentMarkdown(report: PrDiffReport): string {
  const statusLabel = report.shouldFailCheck
    ? 'Action Required (Production-Scale Seq Scan Detected)'
    : report.hotTenantFlips > 0 || report.regressions > 0
      ? 'Warnings Detected'
      : 'No Production-Scale Query Regressions Detected';

  const lines: string[] = [
    PR_COMMENT_MARKER,
    `## PGShape Query Plan Check — ${statusLabel}`,
    '',
    '| Queries Checked | Plan Regressions | New Large Seq Scans | Hot-Tenant Skew Flips | Unresolvable Dynamic |',
    '| :---: | :---: | :---: | :---: | :---: |',
    `| ${report.totalQueries} | ${report.regressions} | ${report.newSeqScans} | ${report.hotTenantFlips} | ${report.unresolvable} |`,
  ];

  const actionable = report.findings.filter(
    (f) => f.severity === 'CRITICAL' || f.severity === 'WARNING' || f.status === 'UNRESOLVABLE'
  );
  const improved = report.findings.filter((f) => f.status === 'IMPROVED');

  if (report.migrations && report.migrations.replayedFiles.length > 0) {
    lines.push(
      '',
      `**PR Migrations Replayed (${report.migrations.replayedFiles.length}):** +${report.migrations.addedIndexes.length} index(es), -${report.migrations.droppedIndexes.length} index(es) (${report.migrations.replayedFiles.map((f) => `\`${f}\``).join(', ')})`
    );
    if (report.migrations.warnings.length > 0) {
      lines.push(`- Migration replay warnings: ${report.migrations.warnings.length}`);
    }
  }

  if (actionable.length > 0) {
    lines.push('');
    for (const finding of actionable) {
      lines.push(formatFinding(finding), '');
    }
  } else {
    lines.push('', 'All extracted queries use indexed plans at production scale.');
  }

  if (improved.length > 0) {
    lines.push(
      '',
      `<details><summary>Improved Plans (${improved.length})</summary>`,
      ''
    );
    for (const f of improved) {
      const scanDesc = f.basePlan
        ? `\`${f.basePlan.primaryScanClass}\` → \`${f.prPlan?.primaryScanClass ?? 'UNKNOWN'}\``
        : `\`${f.prPlan?.primaryScanClass ?? 'UNKNOWN'}\``;
      const costDesc =
        f.basePlan && f.prPlan
          ? `${f.basePlan.totalCost.toFixed(2)} → ${f.prPlan.totalCost.toFixed(2)}`
          : `${f.prPlan?.totalCost.toFixed(2) ?? 'n/a'}`;
      lines.push(`- \`${f.file}:${f.line}\` (${f.sourceKind}): ${scanDesc} (cost ${costDesc})`);
    }
    lines.push('', '</details>');
  }

  return lines.join('\n').trimEnd() + '\n';
}
