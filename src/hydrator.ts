import type { PgQueryClient } from './collector.js';
import type { AttributeStats, PgShapeV1, RelationStats } from './schema.js';

export interface PgNoticeMessage {
  severity?: string;
  message?: string;
}

export interface PgNoticeClient extends PgQueryClient {
  on?(event: 'notice', listener: (msg: PgNoticeMessage) => void): unknown;
  off?(event: 'notice', listener: (msg: PgNoticeMessage) => void): unknown;
  removeListener?(event: 'notice', listener: (msg: PgNoticeMessage) => void): unknown;
}

export interface HydrateOptions {
  verifyHookOrder?: boolean;
  hookCheckTable?: {
    schema: string;
    table: string;
    indexColumn: string;
  };
}

export interface HydrationReport {
  relationsRestored: number;
  indexesRestored: number;
  attributesRestored: number;
  strippedExtensions: string[];
  warnings: string[];
  hypopgHookSizeBytes: number | null;
  hookOrderVerified: boolean;
}

const SUPPORTED_EXTENSIONS = new Set([
  'vector',
  'pgvector',
  'pg_trgm',
  'citext',
  'uuid-ossp',
  'pgcrypto',
  'btree_gin',
  'btree_gist',
  'hstore',
  'unaccent',
  'pg_regresql',
  'hypopg',
  'plpgsql',
]);

const HOOK_ORDER_MIN_BYTES = 1_048_576;

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export function formatPgArrayLiteral(values: string[]): string {
  const escaped = values.map((val) => {
    const needsQuotes =
      val.length === 0 ||
      val.toUpperCase() === 'NULL' ||
      /[,"\\{}\s]/.test(val);
    if (!needsQuotes) {
      return val;
    }
    const inner = val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${inner}"`;
  });
  return `{${escaped.join(',')}}`;
}

export function stripUnsupportedExtensions(ddlSql: string): {
  cleanedSql: string;
  stripped: string[];
} {
  const stripped: string[] = [];
  const createExtRe =
    /^\s*CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([a-zA-Z0-9_-]+))[^;]*;[ \t]*(?:\r?\n)?/gim;

  const cleanedSql = ddlSql.replace(createExtRe, (fullMatch, quotedName?: string, bareName?: string) => {
    const extName = (quotedName ?? bareName ?? '').trim();
    if (SUPPORTED_EXTENSIONS.has(extName.toLowerCase())) {
      return fullMatch;
    }
    stripped.push(extName);
    return '';
  });

  return { cleanedSql, stripped };
}

export interface RelationStatsTarget {
  schemaname: string;
  relname: string;
  relpages: number;
  reltuples: number;
  relallvisible: number;
  isIndex?: boolean;
}

export function buildRestoreRelationStatsSql(rel: RelationStats | RelationStatsTarget): {
  text: string;
  values: unknown[];
} {
  const relpages = Math.max(0, Math.trunc(rel.relpages));
  const reltuples = Math.max(0, rel.reltuples);
  const relallvisible = Math.max(0, Math.trunc(rel.relallvisible));
  const isIndex = 'isIndex' in rel && Boolean(rel.isIndex);

  if (isIndex) {
    const text = `
      SELECT pg_restore_relation_stats(
        'schemaname', $1::text,
        'relname', $2::text,
        'relpages', $3::integer,
        'reltuples', $4::real
      )
    `.trim();
    return {
      text,
      values: [rel.schemaname, rel.relname, relpages, reltuples],
    };
  }

  const text = `
    SELECT pg_restore_relation_stats(
      'schemaname', $1::text,
      'relname', $2::text,
      'relpages', $3::integer,
      'reltuples', $4::real,
      'relallvisible', $5::integer
    )
  `.trim();

  return {
    text,
    values: [rel.schemaname, rel.relname, relpages, reltuples, relallvisible],
  };
}

export function buildRestoreAttributeStatsSql(
  schema: string,
  relname: string,
  attr: AttributeStats
): { text: string; values: unknown[] } {
  const pairs: string[] = [];
  const values: unknown[] = [];

  const pushArg = (name: string, value: unknown, pgCast: string): void => {
    values.push(value);
    pairs.push(`'${name}', $${values.length}::${pgCast}`);
  };

  pushArg('schemaname', schema, 'text');
  pushArg('relname', relname, 'text');
  pushArg('attname', attr.attname, 'text');
  pushArg('inherited', false, 'boolean');
  pushArg('null_frac', attr.null_frac, 'real');
  pushArg('avg_width', Math.max(0, Math.trunc(attr.avg_width)), 'integer');
  pushArg('n_distinct', attr.n_distinct, 'real');

  if (
    attr.most_common_vals !== null &&
    attr.most_common_vals.length > 0 &&
    attr.most_common_freqs !== null &&
    attr.most_common_freqs.length > 0
  ) {
    pushArg('most_common_vals', formatPgArrayLiteral(attr.most_common_vals), 'text');
    pushArg('most_common_freqs', attr.most_common_freqs, 'real[]');
  }

  if (attr.histogram_bounds !== null && attr.histogram_bounds.length >= 2) {
    pushArg('histogram_bounds', formatPgArrayLiteral(attr.histogram_bounds), 'text');
  }

  if (attr.correlation !== null && Number.isFinite(attr.correlation)) {
    pushArg('correlation', attr.correlation, 'real');
  }

  const text = `SELECT pg_restore_attribute_stats(\n  ${pairs.join(',\n  ')}\n)`;
  return { text, values };
}

export async function hydrateShadow(
  client: PgNoticeClient,
  ddlSql: string,
  shape: PgShapeV1,
  opts: HydrateOptions = {}
): Promise<HydrationReport> {
  const warnings: string[] = [];
  const noticeListener = (msg: PgNoticeMessage): void => {
    const severity = (msg.severity ?? '').toUpperCase();
    if (severity === 'WARNING' || severity === 'ERROR') {
      warnings.push(`${severity}: ${msg.message ?? ''}`);
    }
  };

  if (typeof client.on === 'function') {
    client.on('notice', noticeListener);
  }

  let relationsRestored = 0;
  let indexesRestored = 0;
  let attributesRestored = 0;
  let hypopgHookSizeBytes: number | null = null;
  let hookOrderVerified = false;

  try {
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_regresql;');
    await client.query('CREATE EXTENSION IF NOT EXISTS hypopg;');

    const { cleanedSql, stripped } = stripUnsupportedExtensions(ddlSql);
    if (cleanedSql.trim().length > 0) {
      await client.query(cleanedSql);
    }

    for (const rel of shape.relations) {
      if (rel.reltuples >= 0) {
        const relSql = buildRestoreRelationStatsSql(rel);
        await client.query(relSql.text, relSql.values);
        relationsRestored++;
      }

      for (const idx of rel.indexes) {
        if (idx.reltuples >= 0) {
          const idxSql = buildRestoreRelationStatsSql({
            schemaname: rel.schemaname,
            relname: idx.indexname,
            relpages: idx.relpages,
            reltuples: idx.reltuples,
            relallvisible: idx.relallvisible,
            isIndex: true,
          });
          await client.query(idxSql.text, idxSql.values);
          indexesRestored++;
        }
      }

      for (const attr of rel.attributes) {
        const attrSql = buildRestoreAttributeStatsSql(rel.schemaname, rel.relname, attr);
        await client.query(attrSql.text, attrSql.values);
        attributesRestored++;
      }
    }

    if (opts.verifyHookOrder) {
      let target = opts.hookCheckTable;
      if (!target) {
        const largest = [...shape.relations]
          .filter((r) => r.reltuples > 0)
          .sort((a, b) => b.reltuples - a.reltuples)[0];
        if (largest) {
          const col = largest.attributes[0]?.attname ?? 'id';
          target = { schema: largest.schemaname, table: largest.relname, indexColumn: col };
        }
      }

      if (target) {
        const ddl = `CREATE INDEX ON ${quoteIdent(target.schema)}.${quoteIdent(target.table)} (${quoteIdent(target.indexColumn)})`;
        try {
          const created = await client.query<{ indexrelid: number | string }>(
            'SELECT indexrelid FROM hypopg_create_index($1::text)',
            [ddl]
          );
          const indexRelId = created.rows[0]?.indexrelid;
          if (indexRelId !== undefined && indexRelId !== null) {
            const sizeRes = await client.query<{ size_bytes: number | string }>(
              'SELECT hypopg_relation_size($1::oid)::bigint AS size_bytes',
              [indexRelId]
            );
            const rawSize = sizeRes.rows[0]?.size_bytes;
            if (rawSize !== undefined && rawSize !== null) {
              hypopgHookSizeBytes = Number(rawSize);
              hookOrderVerified = hypopgHookSizeBytes > HOOK_ORDER_MIN_BYTES;
            }
          }
        } finally {
          await client.query('SELECT hypopg_reset();');
        }
      }
    }

    return {
      relationsRestored,
      indexesRestored,
      attributesRestored,
      strippedExtensions: stripped,
      warnings,
      hypopgHookSizeBytes,
      hookOrderVerified,
    };
  } finally {
    if (typeof client.off === 'function') {
      client.off('notice', noticeListener);
    } else if (typeof client.removeListener === 'function') {
      client.removeListener('notice', noticeListener);
    }
  }
}
