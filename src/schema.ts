export type ScrubTier =
  | 'tier1_exact'
  | 'tier1_coarsened'
  | 'tier2_synthetic'
  | 'tier3_dropped';

export const PLANNER_GUC_KEYS = [
  'random_page_cost',
  'seq_page_cost',
  'effective_cache_size',
  'work_mem',
  'cpu_tuple_cost',
  'cpu_index_tuple_cost',
  'cpu_operator_cost',
  'max_parallel_workers_per_gather',
  'parallel_tuple_cost',
  'parallel_setup_cost',
  'default_statistics_target',
  'jit',
] as const;

export type PlannerGucKey = (typeof PLANNER_GUC_KEYS)[number];

export type PlannerGucs = Record<PlannerGucKey, string>;

export interface McvTokenMapHint {
  hot_top1: string | null;
  cold_synthetic: string | null;
  top1_freq: number;
}

export interface RawPgStatRow {
  schemaname: string;
  tablename: string;
  attname: string;
  data_type: string;
  udt_name: string;
  typtype: string;
  atttypmod: number;
  base_udt_name?: string | null;
  base_typtype?: string | null;
  domain_typmod?: number | null;
  domain_has_check?: boolean;
  type_schema?: string;
  inherited?: boolean;
  attgenerated?: string;
  attnum?: number;
  enum_labels?: string[];
  null_frac: number;
  avg_width: number;
  n_distinct: number;
  most_common_vals: string[] | null;
  most_common_freqs: number[] | null;
  histogram_bounds: string[] | null;
  correlation: number | null;
}

export interface AttributeStats {
  attname: string;
  data_type: string;
  udt_name: string;
  typtype: string;
  atttypmod: number;
  base_udt_name?: string | null;
  base_typtype?: string | null;
  inherited?: boolean;
  type_schema?: string;
  attgenerated?: string;
  attnum?: number;
  scrub_tier: ScrubTier;
  null_frac: number;
  avg_width: number;
  n_distinct: number;
  most_common_vals: string[] | null;
  most_common_freqs: number[] | null;
  histogram_bounds: string[] | null;
  correlation: number | null;
  mcv_token_map_hint: McvTokenMapHint;
}

export interface IndexStats {
  indexname: string;
  relpages: number;
  reltuples: number;
  relallvisible: number;
  indisunique: boolean;
  indisprimary: boolean;
  method?: string;
  key_columns?: string[];
  include_columns?: string[];
  is_partial?: boolean;
  is_expression?: boolean;
  /** @deprecated Omitted by collector (v0.1.2+) so partial-index WHERE literals cannot enter .pgshape. */
  indexdef?: string;
  expression_attributes?: AttributeStats[];
}

export interface RelationStats {
  schemaname: string;
  relname: string;
  relkind?: 'r' | 'p' | 'm';
  relpages: number;
  reltuples: number;
  relallvisible: number;
  rls_enabled: boolean;
  rls_blocked_stats: boolean;
  extended_stats_present: string[];
  indexes: IndexStats[];
  attributes: AttributeStats[];
}

export type ExtractionWarningCode =
  | 'MISSING_STATS_DUE_TO_RLS'
  | 'EXTENDED_STATS_UNSUPPORTED_IN_PG18'
  | 'ANALYZE_MISSING'
  | 'UNSUPPORTED_TYPE_DROPPED';

export interface ExtractionWarning {
  code: ExtractionWarningCode;
  schema: string;
  table: string;
  detail: string;
}

export interface PgShapeV1 {
  version: '1.0';
  captured_at: string;
  pg_major_version: number;
  pg_server_version: string;
  planner_gucs: PlannerGucs;
  relations: RelationStats[];
  warnings: ExtractionWarning[];
}

const INTEGER_UDTS = new Set(['int2', 'int4', 'int8', 'oid']);
const DECIMAL_UDTS = new Set(['numeric', 'float4', 'float8', 'money']);
const TEMPORAL_UDTS = new Set(['date', 'timestamp', 'timestamptz']);
const NETWORK_UDTS = new Set(['inet', 'cidr']);
const BOUNDED_CHAR_UDTS = new Set(['varchar', 'bpchar']);

export function parsePgTimestampToEpochMs(raw: string): number {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === '-infinity') {
    return -Infinity;
  }
  if (lower === 'infinity' || lower === '+infinity') {
    return Infinity;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return Date.parse(`${trimmed}T00:00:00Z`);
  }

  let normalized = trimmed.replace(
    /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}(?:\.\d+)?)/,
    '$1T$2'
  );

  if (/[+-]\d{2}$/.test(normalized)) {
    normalized = `${normalized}:00`;
  } else if (/[+-]\d{4}$/.test(normalized)) {
    normalized = `${normalized.slice(0, -2)}:${normalized.slice(-2)}`;
  } else if (!/(?:[Zz]|[+-]\d{2}:\d{2})$/.test(normalized)) {
    normalized = `${normalized}Z`;
  }

  return Date.parse(normalized);
}

interface ParsedNetwork {
  family: 4 | 6;
  value: bigint;
  prefix: number;
}

function parsePgNetwork(raw: string): ParsedNetwork | null {
  const trimmed = raw.trim();
  const slashIdx = trimmed.indexOf('/');
  const addrPart = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
  const prefixPart = slashIdx === -1 ? null : trimmed.slice(slashIdx + 1);

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addrPart);
  if (ipv4Match) {
    const octets = [
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4]),
    ];
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return null;
    }
    const prefix = prefixPart === null ? 32 : Number(prefixPart);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
      return null;
    }
    const value =
      (BigInt(octets[0]) << 24n) |
      (BigInt(octets[1]) << 16n) |
      (BigInt(octets[2]) << 8n) |
      BigInt(octets[3]);
    return { family: 4, value, prefix };
  }

  if (addrPart.includes(':')) {
    const doubleColonParts = addrPart.split('::');
    if (doubleColonParts.length > 2) {
      return null;
    }
    const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
    const right =
      doubleColonParts.length === 2 && doubleColonParts[1]
        ? doubleColonParts[1].split(':')
        : [];
    const missing = 8 - (left.length + right.length);
    if (doubleColonParts.length === 1 && missing !== 0) {
      return null;
    }
    if (doubleColonParts.length === 2 && missing < 0) {
      return null;
    }
    const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
    if (groups.length !== 8) {
      return null;
    }
    let value = 0n;
    for (const g of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) {
        return null;
      }
      value = (value << 16n) | BigInt(parseInt(g, 16));
    }
    const prefix = prefixPart === null ? 128 : Number(prefixPart);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
      return null;
    }
    return { family: 6, value, prefix };
  }

  return null;
}

function compareDecimalStrings(a: string, b: string): number | null {
  const re = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))$/;
  const ma = re.exec(a.trim());
  const mb = re.exec(b.trim());
  if (!ma || !mb) {
    const na = Number(a);
    const nb = Number(b);
    if (!Number.isFinite(na) || !Number.isFinite(nb)) {
      return null;
    }
    return na < nb ? -1 : na > nb ? 1 : 0;
  }

  const normalize = (m: RegExpExecArray): { neg: boolean; intPart: string; fracPart: string } => {
    const neg = m[1] === '-';
    const rawInt = (m[2] ?? '0').replace(/^0+/, '') || '0';
    const rawFrac = (m[3] ?? m[4] ?? '').replace(/0+$/, '');
    const isZero = rawInt === '0' && rawFrac === '';
    return { neg: isZero ? false : neg, intPart: rawInt, fracPart: rawFrac };
  };

  const pa = normalize(ma);
  const pb = normalize(mb);

  if (pa.neg !== pb.neg) {
    return pa.neg ? -1 : 1;
  }

  let magCmp = 0;
  if (pa.intPart.length !== pb.intPart.length) {
    magCmp = pa.intPart.length < pb.intPart.length ? -1 : 1;
  } else if (pa.intPart !== pb.intPart) {
    magCmp = pa.intPart < pb.intPart ? -1 : 1;
  } else if (pa.fracPart !== pb.fracPart) {
    magCmp = pa.fracPart < pb.fracPart ? -1 : 1;
  }

  return pa.neg ? -magCmp : magCmp;
}

function parsePgIntervalToSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let totalSeconds = 0;
  let matched = false;
  let idx = 0;

  while (idx < trimmed.length) {
    while (idx < trimmed.length && /\s/.test(trimmed[idx])) {
      idx++;
    }
    if (idx >= trimmed.length) {
      break;
    }

    const rest = trimmed.slice(idx);

    // Match HH:MM:SS(.fff) or HH:MM
    const hmsMatch = /^([+-]?)(\d+):(\d{2})(?::(\d{2}(?:\.\d+)?))?(?=\s|$)/.exec(rest);
    if (hmsMatch) {
      const sign = hmsMatch[1] === '-' ? -1 : 1;
      const hours = Number(hmsMatch[2]);
      const mins = Number(hmsMatch[3]);
      const secs = hmsMatch[4] ? Number(hmsMatch[4]) : 0;
      totalSeconds += sign * (hours * 3600 + mins * 60 + secs);
      idx += hmsMatch[0].length;
      matched = true;
      continue;
    }

    // Match "<num> <unit>" (e.g. "000001 seconds", "2 days", "-5 mins")
    const unitMatch =
      /^([+-]?\d+(?:\.\d+)?)\s*(years?|yrs?|y|months?|mons?|weeks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s|milliseconds?|ms|microseconds?|us)\b/i.exec(
        rest
      );
    if (unitMatch) {
      const val = Number(unitMatch[1]);
      const unit = unitMatch[2].toLowerCase();
      let mult = 1;
      if (unit === 'y' || unit.startsWith('yr') || unit.startsWith('year')) {
        mult = 360 * 86400; // PG interval_cmp_value uses 12 months * 30 days
      } else if (unit.startsWith('mon')) {
        mult = 30 * 86400;
      } else if (unit === 'w' || unit.startsWith('week')) {
        mult = 7 * 86400;
      } else if (unit === 'd' || unit.startsWith('day')) {
        mult = 86400;
      } else if (unit === 'h' || unit.startsWith('hr') || unit.startsWith('hour')) {
        mult = 3600;
      } else if (unit === 'm' || unit.startsWith('min')) {
        mult = 60;
      } else if (unit === 'ms' || unit.startsWith('milli')) {
        mult = 1e-3;
      } else if (unit === 'us' || unit.startsWith('micro')) {
        mult = 1e-6;
      } else {
        mult = 1;
      }
      totalSeconds += val * mult;
      idx += unitMatch[0].length;
      matched = true;
      continue;
    }

    return null;
  }

  return matched && Number.isFinite(totalSeconds) ? totalSeconds : null;
}

export function comparePgValues(udtName: string, a: string, b: string): number | null {
  if (INTEGER_UDTS.has(udtName)) {
    const intRe = /^[+-]?\d+$/;
    if (!intRe.test(a.trim()) || !intRe.test(b.trim())) {
      return null;
    }
    const ba = BigInt(a.trim());
    const bb = BigInt(b.trim());
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  }

  if (DECIMAL_UDTS.has(udtName)) {
    return compareDecimalStrings(a, b);
  }

  if (TEMPORAL_UDTS.has(udtName)) {
    const ea = parsePgTimestampToEpochMs(a);
    const eb = parsePgTimestampToEpochMs(b);
    if (Number.isNaN(ea) || Number.isNaN(eb)) {
      return null;
    }
    return ea < eb ? -1 : ea > eb ? 1 : 0;
  }

  if (udtName === 'interval') {
    const sa = parsePgIntervalToSeconds(a);
    const sb = parsePgIntervalToSeconds(b);
    if (sa === null || sb === null) {
      return null;
    }
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }

  if (NETWORK_UDTS.has(udtName)) {
    const na = parsePgNetwork(a);
    const nb = parsePgNetwork(b);
    if (!na || !nb) {
      return null;
    }
    if (na.family !== nb.family) {
      return na.family < nb.family ? -1 : 1;
    }
    if (na.value !== nb.value) {
      return na.value < nb.value ? -1 : 1;
    }
    return na.prefix < nb.prefix ? -1 : na.prefix > nb.prefix ? 1 : 0;
  }

  if (udtName === 'uuid') {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    return la < lb ? -1 : la > lb ? 1 : 0;
  }

  return a < b ? -1 : a > b ? 1 : 0;
}

function validateAttribute(colId: string, attr: AttributeStats, errors: string[]): void {
  const effectiveUdtName =
    attr.typtype === 'd' && attr.base_udt_name ? attr.base_udt_name : attr.udt_name;
  const effectiveTyptype =
    attr.typtype === 'd' && attr.base_typtype ? attr.base_typtype : attr.typtype;

  if (!Number.isFinite(attr.null_frac) || attr.null_frac < 0 || attr.null_frac > 1) {
    errors.push(`${colId}: null_frac (${attr.null_frac}) must be in [0, 1].`);
  }

  const hasMcvVals = attr.most_common_vals !== null;
  const hasMcvFreqs = attr.most_common_freqs !== null;
  if (hasMcvVals !== hasMcvFreqs) {
    errors.push(
      `${colId}: most_common_vals and most_common_freqs must both be null or both be non-null.`
    );
  } else if (attr.most_common_vals !== null && attr.most_common_freqs !== null) {
    if (attr.most_common_vals.length !== attr.most_common_freqs.length) {
      errors.push(
        `${colId}: most_common_vals length (${attr.most_common_vals.length}) does not match most_common_freqs length (${attr.most_common_freqs.length}).`
      );
    }

    let freqSum = 0;
    for (let i = 0; i < attr.most_common_freqs.length; i++) {
      const f = attr.most_common_freqs[i];
      if (!Number.isFinite(f) || f < 0 || f > 1) {
        errors.push(`${colId}: most_common_freqs[${i}] (${f}) must be in [0, 1].`);
      } else {
        freqSum += f;
      }
    }
    if (Number.isFinite(attr.null_frac) && freqSum + attr.null_frac > 1.0001) {
      errors.push(
        `${colId}: sum(most_common_freqs) + null_frac (${(freqSum + attr.null_frac).toFixed(6)}) exceeds 1.0001.`
      );
    }
  }

  if (attr.histogram_bounds !== null) {
    const bounds = attr.histogram_bounds;
    if (bounds.length < 2) {
      errors.push(
        `${colId}: histogram_bounds must have length >= 2 when non-null (got ${bounds.length}).`
      );
    } else if (effectiveTyptype === 'e') {
      const seen = new Set<string>();
      for (const b of bounds) {
        if (seen.has(b)) {
          errors.push(`${colId}: enum histogram_bounds contains duplicate value "${b}".`);
          break;
        }
        seen.add(b);
      }
    } else {
      for (let i = 1; i < bounds.length; i++) {
        const cmp = comparePgValues(effectiveUdtName, bounds[i - 1], bounds[i]);
        if (cmp === null) {
          errors.push(
            `${colId}: histogram_bounds contains invalid ${effectiveUdtName} literal at index ${i - 1}..${i} ("${bounds[i - 1]}", "${bounds[i]}").`
          );
          break;
        }
        if (cmp >= 0) {
          errors.push(
            `${colId}: histogram_bounds is not strictly ascending for ${effectiveUdtName} at index ${i - 1}..${i} ("${bounds[i - 1]}" >= "${bounds[i]}").`
          );
          break;
        }
      }
    }

    if (attr.most_common_vals !== null) {
      let overlapFound = false;
      for (const hb of bounds) {
        for (const mcv of attr.most_common_vals) {
          const equal =
            hb === mcv ||
            (effectiveTyptype !== 'e' && comparePgValues(effectiveUdtName, hb, mcv) === 0);
          if (equal) {
            errors.push(
              `${colId}: histogram_bounds and most_common_vals overlap on value "${hb}" (must be disjoint).`
            );
            overlapFound = true;
            break;
          }
        }
        if (overlapFound) {
          break;
        }
      }
    }
  }

  if (BOUNDED_CHAR_UDTS.has(effectiveUdtName) && attr.atttypmod > 4) {
    const maxLen = attr.atttypmod - 4;
    if (attr.most_common_vals !== null) {
      for (let i = 0; i < attr.most_common_vals.length; i++) {
        const val = attr.most_common_vals[i];
        if (val.length > maxLen) {
          errors.push(
            `${colId}: most_common_vals[${i}] ("${val}") length ${val.length} exceeds ${effectiveUdtName}(${maxLen}) limit (atttypmod=${attr.atttypmod}).`
          );
        }
      }
    }
    if (attr.histogram_bounds !== null) {
      for (let i = 0; i < attr.histogram_bounds.length; i++) {
        const val = attr.histogram_bounds[i];
        if (val.length > maxLen) {
          errors.push(
            `${colId}: histogram_bounds[${i}] ("${val}") length ${val.length} exceeds ${effectiveUdtName}(${maxLen}) limit (atttypmod=${attr.atttypmod}).`
          );
        }
      }
    }
  }
}

export function validatePgShape(shape: PgShapeV1): string[] {
  const errors: string[] = [];

  if (shape.version !== '1.0') {
    errors.push(`Invalid .pgshape version "${String(shape.version)}"; expected "1.0".`);
  }

  if (!shape.planner_gucs || typeof shape.planner_gucs !== 'object') {
    errors.push('Missing planner_gucs object.');
  } else {
    for (const key of PLANNER_GUC_KEYS) {
      const value = shape.planner_gucs[key];
      if (typeof value !== 'string' || value.trim().length === 0) {
        errors.push(`Planner GUC "${key}" must be a non-empty string.`);
      }
    }
  }

  for (const rel of shape.relations ?? []) {
    for (const attr of rel.attributes ?? []) {
      validateAttribute(`${rel.schemaname}.${rel.relname}.${attr.attname}`, attr, errors);
    }
    for (const idx of rel.indexes ?? []) {
      for (const exprAttr of idx.expression_attributes ?? []) {
        validateAttribute(`${rel.schemaname}.${idx.indexname}.${exprAttr.attname}`, exprAttr, errors);
      }
    }
  }

  return errors;
}
