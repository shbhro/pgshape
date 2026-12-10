import {
  parsePgTimestampToEpochMs,
  type AttributeStats,
  type McvTokenMapHint,
  type RawPgStatRow,
} from './schema.js';

export const SENSITIVE_COLUMN_DENY_REGEX =
  /(?:^id$|_id$|ssn|pin|age|dob|score|zip|year|birth|cvv|last4|salary|income|tax|phone|account|tenant|org|user|customer)/i;

export function isSensitiveColumnName(name: string): boolean {
  return SENSITIVE_COLUMN_DENY_REGEX.test(name) || /[a-z0-9]Id$/.test(name);
}

const TIER3_DROP_UDTS = new Set(['json', 'jsonb', 'tsvector', 'vector', 'xml']);
const TIER1_COARSENED_UDTS = new Set(['date', 'timestamp', 'timestamptz']);
const SMALL_INT_UDTS = new Set(['int2', 'int4']);
const TEXT_WHITELIST_UDTS = new Set(['text', 'varchar', 'bpchar', 'citext', 'name']);

const SINGLE_CHAR_MCV_POOL = '123456789';
const SINGLE_CHAR_HB_POOL = 'abcdefghijklmnopqrstuvwxyz';

export function normalizeMcvFreqs(
  freqs: number[] | null,
  nullFrac: number
): number[] | null {
  if (!freqs || freqs.length === 0) {
    return freqs;
  }
  const clampedNullFrac = Number.isFinite(nullFrac)
    ? Math.min(1, Math.max(0, nullFrac))
    : 0;
  const sanitized = freqs.map((f) => (Number.isFinite(f) && f > 0 ? f : 0));
  const sum = sanitized.reduce((acc, f) => acc + f, 0);
  if (sum <= 0) {
    return sanitized;
  }
  if (sum + clampedNullFrac > 1.0) {
    const budget = Math.max(0, (1 - clampedNullFrac) * 0.999999);
    const scale = budget / sum;
    return sanitized.map((f) => f * scale);
  }
  return sanitized;
}

type BaseAttributeMeta = Pick<
  AttributeStats,
  'attname' | 'data_type' | 'udt_name' | 'typtype' | 'atttypmod'
> &
  Partial<
    Pick<
      AttributeStats,
      'base_udt_name' | 'base_typtype' | 'inherited' | 'type_schema' | 'attgenerated' | 'attnum'
    >
  >;

function buildBaseMeta(raw: RawPgStatRow): BaseAttributeMeta {
  const meta: BaseAttributeMeta = {
    attname: raw.attname,
    data_type: raw.data_type,
    udt_name: raw.udt_name,
    typtype: raw.typtype,
    atttypmod: raw.atttypmod,
  };
  if (raw.base_udt_name !== undefined) {
    meta.base_udt_name = raw.base_udt_name;
  }
  if (raw.base_typtype !== undefined) {
    meta.base_typtype = raw.base_typtype;
  }
  if (raw.inherited !== undefined) {
    meta.inherited = raw.inherited;
  }
  if (raw.type_schema !== undefined) {
    meta.type_schema = raw.type_schema;
  }
  if (raw.attgenerated !== undefined) {
    meta.attgenerated = raw.attgenerated;
  }
  if (raw.attnum !== undefined) {
    meta.attnum = raw.attnum;
  }
  return meta;
}

function makeTier3Dropped(raw: RawPgStatRow): AttributeStats {
  return {
    ...buildBaseMeta(raw),
    scrub_tier: 'tier3_dropped',
    null_frac: raw.null_frac,
    avg_width: raw.avg_width,
    n_distinct: raw.n_distinct,
    most_common_vals: null,
    most_common_freqs: null,
    histogram_bounds: null,
    correlation: raw.correlation,
    mcv_token_map_hint: {
      hot_top1: null,
      cold_synthetic: null,
      top1_freq: 0,
    },
  };
}

interface SyntheticSeries {
  mcvs: string[] | null;
  freqs: number[] | null;
  histogramBounds: string[] | null;
  coldSynthetic: string;
}

function findTop1Index(freqs: number[] | null): number {
  if (!freqs || freqs.length === 0) {
    return 0;
  }
  let bestIdx = 0;
  let bestFreq = freqs[0];
  for (let i = 1; i < freqs.length; i++) {
    if (freqs[i] > bestFreq) {
      bestFreq = freqs[i];
      bestIdx = i;
    }
  }
  return bestIdx;
}

function buildHint(
  mcvs: string[] | null,
  freqs: number[] | null,
  coldSynthetic: string | null
): McvTokenMapHint {
  if (!mcvs || mcvs.length === 0) {
    return { hot_top1: null, cold_synthetic: coldSynthetic, top1_freq: 0 };
  }
  const top1Idx = findTop1Index(freqs);
  return {
    hot_top1: mcvs[top1Idx] ?? null,
    cold_synthetic: coldSynthetic,
    top1_freq: freqs?.[top1Idx] ?? 0,
  };
}

function coarsenTemporalValue(udtName: string, rawVal: string): string | null {
  const trimmed = rawVal.trim();
  const lower = trimmed.toLowerCase();
  if (lower === '-infinity') {
    return '-infinity';
  }
  if (lower === 'infinity' || lower === '+infinity') {
    return 'infinity';
  }
  if (udtName === 'date') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return trimmed;
    }
    const ms = parsePgTimestampToEpochMs(trimmed);
    if (Number.isNaN(ms)) {
      return null;
    }
    return new Date(ms).toISOString().slice(0, 10);
  }

  const ms = parsePgTimestampToEpochMs(trimmed);
  if (Number.isNaN(ms)) {
    return null;
  }
  const roundedMs = Math.round(ms / 3_600_000) * 3_600_000;
  return new Date(roundedMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function scrubTier1Coarsened(raw: RawPgStatRow, effectiveUdt: string): AttributeStats {
  let coarsenedMcvs: string[] | null = null;
  let coarsenedFreqs: number[] | null = null;

  if (
    raw.most_common_vals !== null &&
    raw.most_common_freqs !== null &&
    raw.most_common_vals.length > 0 &&
    raw.most_common_vals.length === raw.most_common_freqs.length
  ) {
    const bucketFreqs = new Map<string, number>();
    let parseFailed = false;
    for (let i = 0; i < raw.most_common_vals.length; i++) {
      const coarsened = coarsenTemporalValue(effectiveUdt, raw.most_common_vals[i]);
      if (coarsened === null) {
        parseFailed = true;
        break;
      }
      bucketFreqs.set(coarsened, (bucketFreqs.get(coarsened) ?? 0) + raw.most_common_freqs[i]);
    }

    if (!parseFailed && bucketFreqs.size > 0) {
      const entries = [...bucketFreqs.entries()].sort((a, b) => b[1] - a[1]);
      coarsenedMcvs = entries.map(([v]) => v);
      coarsenedFreqs = normalizeMcvFreqs(
        entries.map(([, f]) => f),
        raw.null_frac
      );
    }
  }

  const mcvSet = new Set(coarsenedMcvs ?? []);
  let coarsenedBounds: string[] | null = null;

  if (raw.histogram_bounds !== null && raw.histogram_bounds.length >= 2) {
    const distinctBounds = new Map<string, number>();
    for (const rawBound of raw.histogram_bounds) {
      const coarsened = coarsenTemporalValue(effectiveUdt, rawBound);
      if (coarsened === null || mcvSet.has(coarsened)) {
        continue;
      }
      const epoch = parsePgTimestampToEpochMs(coarsened);
      if (!Number.isNaN(epoch)) {
        distinctBounds.set(coarsened, epoch);
      }
    }

    const sorted = [...distinctBounds.entries()]
      .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
      .map(([v]) => v);

    if (sorted.length >= 2) {
      coarsenedBounds = sorted;
    }
  }

  return {
    ...buildBaseMeta(raw),
    scrub_tier: 'tier1_coarsened',
    null_frac: raw.null_frac,
    avg_width: raw.avg_width,
    n_distinct: raw.n_distinct,
    most_common_vals: coarsenedMcvs,
    most_common_freqs: coarsenedFreqs,
    histogram_bounds: coarsenedBounds,
    correlation: raw.correlation,
    mcv_token_map_hint: buildHint(coarsenedMcvs, coarsenedFreqs, null),
  };
}

function encodeBase36Fixed(num: number, width: number): string {
  return num.toString(36).padStart(width, '0');
}

function generateTextTokens(
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  const mcvWidth = Math.max(3, String(Math.max(1, mcvCount)).length);
  const hbWidth = Math.max(4, String(Math.max(1, hbCount)).length);
  const mcvs =
    mcvCount > 0
      ? Array.from({ length: mcvCount }, (_, idx) => `__pgshape_mcv_${String(idx + 1).padStart(mcvWidth, '0')}`)
      : null;
  const histogramBounds =
    hbCount >= 2
      ? Array.from({ length: hbCount }, (_, idx) => `__pgshape_hb_${String(idx + 1).padStart(hbWidth, '0')}`)
      : null;
  return {
    mcvs,
    freqs: mcvs ? (freqs ? [...freqs] : null) : null,
    histogramBounds,
    coldSynthetic: '__pgshape_cold_0001',
  };
}

function generateBoundedCharTokens(
  maxLen: number,
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  const mcvWidth = Math.max(3, String(Math.max(1, mcvCount)).length);
  const hbWidth = Math.max(4, String(Math.max(1, hbCount)).length);

  if (maxLen >= 18 && 14 + mcvWidth <= maxLen && 13 + hbWidth <= maxLen) {
    const series = generateTextTokens(mcvCount, hbCount, freqs);
    return {
      ...series,
      coldSynthetic: maxLen >= 19 ? '__pgshape_cold_0001' : '__pgshape_cold_001',
    };
  }

  if (maxLen <= 1) {
    const effMcvCount = Math.min(mcvCount, SINGLE_CHAR_MCV_POOL.length);
    const effHbCount = Math.min(hbCount, SINGLE_CHAR_HB_POOL.length);
    const mcvs =
      effMcvCount > 0
        ? Array.from({ length: effMcvCount }, (_, idx) => SINGLE_CHAR_MCV_POOL[idx])
        : null;
    const histogramBounds =
      effHbCount >= 2
        ? Array.from({ length: effHbCount }, (_, idx) => SINGLE_CHAR_HB_POOL[idx])
        : null;
    return {
      mcvs,
      freqs: mcvs && freqs ? freqs.slice(0, effMcvCount) : null,
      histogramBounds,
      coldSynthetic: '0',
    };
  }

  const suffixWidth = maxLen - 1;
  const maxItems = Math.max(mcvCount, hbCount, 1);

  if (maxItems < 10 ** suffixWidth) {
    const padWidth = maxItems < 1_000_000 ? Math.min(suffixWidth, 6) : suffixWidth;
    const mcvs =
      mcvCount > 0
        ? Array.from({ length: mcvCount }, (_, idx) => `m${String(idx + 1).padStart(padWidth, '0')}`)
        : null;
    const histogramBounds =
      hbCount >= 2
        ? Array.from({ length: hbCount }, (_, idx) => `h${String(idx + 1).padStart(padWidth, '0')}`)
        : null;
    const coldSynthetic = `c${'1'.padStart(padWidth, '0')}`;
    return {
      mcvs,
      freqs: mcvs && freqs ? [...freqs] : null,
      histogramBounds,
      coldSynthetic,
    };
  }

  if (maxItems < 36 ** suffixWidth) {
    const mcvs =
      mcvCount > 0
        ? Array.from({ length: mcvCount }, (_, idx) => `m${(idx + 1).toString(36).padStart(suffixWidth, '0')}`)
        : null;
    const histogramBounds =
      hbCount >= 2
        ? Array.from({ length: hbCount }, (_, idx) => `h${(idx + 1).toString(36).padStart(suffixWidth, '0')}`)
        : null;
    const coldSynthetic = `c${'1'.padStart(suffixWidth, '0')}`;
    return {
      mcvs,
      freqs: mcvs && freqs ? [...freqs] : null,
      histogramBounds,
      coldSynthetic,
    };
  }

  // Fallback for very small maxLen with large counts: collation-safe lowercase + digits (0-9a-z, radix 36).
  // Strictly ascending in C, C.UTF-8, en_US.utf8, and citext (never mixes uppercase and lowercase).
  // Cold: '0'.repeat(maxLen) (e.g. '00')
  // MCVs: '01'..'9z' (10 * 36^suffixWidth - 1 slots, starting at slot 1)
  // Histogram: 'a0'..'zz' (26 * 36^suffixWidth slots)
  const perPrefixCap = 36 ** suffixWidth;
  const maxMcvPool = 10 * perPrefixCap - 1;
  const maxHbPool = 26 * perPrefixCap;
  const effMcvCount = Math.min(mcvCount, maxMcvPool);
  const effHbCount = Math.min(hbCount, maxHbPool);

  const mcvs =
    effMcvCount > 0
      ? Array.from({ length: effMcvCount }, (_, idx) => {
          const slot = idx + 1; // skip 0 ('00...') reserved for coldSynthetic
          const lead = String(Math.floor(slot / perPrefixCap));
          const tail = encodeBase36Fixed(slot % perPrefixCap, suffixWidth);
          return `${lead}${tail}`;
        })
      : null;

  const histogramBounds =
    effHbCount >= 2
      ? Array.from({ length: effHbCount }, (_, idx) => {
          const lead = String.fromCharCode(97 + Math.floor(idx / perPrefixCap));
          const tail = encodeBase36Fixed(idx % perPrefixCap, suffixWidth);
          return `${lead}${tail}`;
        })
      : null;

  return {
    mcvs,
    freqs: mcvs && freqs ? freqs.slice(0, effMcvCount) : null,
    histogramBounds,
    coldSynthetic: '0'.repeat(maxLen),
  };
}

function generateUuidTokens(
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  const mcvs =
    mcvCount > 0
      ? Array.from(
          { length: mcvCount },
          (_, idx) => `00000000-0000-0000-0000-${(idx + 1).toString(16).padStart(12, '0')}`
        )
      : null;
  const histogramBounds =
    hbCount >= 2
      ? Array.from(
          { length: hbCount },
          (_, idx) => `10000000-0000-0000-0000-${(idx + 1).toString(16).padStart(12, '0')}`
        )
      : null;
  return {
    mcvs,
    freqs: mcvs && freqs ? [...freqs] : null,
    histogramBounds,
    coldSynthetic: '20000000-0000-0000-0000-000000000001',
  };
}

function generateIntTokens(
  udtName: 'int2' | 'int4' | 'int8',
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  if (udtName === 'int2') {
    if (mcvCount <= 8999 && hbCount <= 19999) {
      const mcvs =
        mcvCount > 0
          ? Array.from({ length: mcvCount }, (_, idx) => String(1001 + idx))
          : null;
      const histogramBounds =
        hbCount >= 2
          ? Array.from({ length: hbCount }, (_, idx) => String(10001 + idx))
          : null;
      return {
        mcvs,
        freqs: mcvs && freqs ? [...freqs] : null,
        histogramBounds,
        coldSynthetic: '30001',
      };
    }

    // Large counts packed within int2 [-32767, 32767]
    const effMcvCount = Math.min(mcvCount, 32766);
    const remainingForHb = Math.max(0, 65533 - effMcvCount);
    const effHbCount = Math.min(hbCount, remainingForHb);
    const mcvStart = -32767;
    const hbStart = mcvStart + effMcvCount + 1;
    const mcvs =
      effMcvCount > 0
        ? Array.from({ length: effMcvCount }, (_, idx) => String(mcvStart + idx))
        : null;
    const histogramBounds =
      effHbCount >= 2
        ? Array.from({ length: effHbCount }, (_, idx) => String(hbStart + idx))
        : null;
    return {
      mcvs,
      freqs: mcvs && freqs ? freqs.slice(0, effMcvCount) : null,
      histogramBounds,
      coldSynthetic: '32767',
    };
  }

  if (udtName === 'int4') {
    const mcvStart = 100001;
    const hbStart = Math.max(200001, mcvStart + mcvCount + 1);
    const coldVal = Math.max(900001, hbStart + hbCount + 1);
    const mcvs =
      mcvCount > 0
        ? Array.from({ length: mcvCount }, (_, idx) => String(mcvStart + idx))
        : null;
    const histogramBounds =
      hbCount >= 2
        ? Array.from({ length: hbCount }, (_, idx) => String(hbStart + idx))
        : null;
    return {
      mcvs,
      freqs: mcvs && freqs ? [...freqs] : null,
      histogramBounds,
      coldSynthetic: String(coldVal),
    };
  }

  // int8
  const mcvStart = 1000001n;
  const hbStart = 2000001n > mcvStart + BigInt(mcvCount) ? 2000001n : mcvStart + BigInt(mcvCount) + 1n;
  const coldVal = 9000001n > hbStart + BigInt(hbCount) ? 9000001n : hbStart + BigInt(hbCount) + 1n;
  const mcvs =
    mcvCount > 0
      ? Array.from({ length: mcvCount }, (_, idx) => String(mcvStart + BigInt(idx)))
      : null;
  const histogramBounds =
    hbCount >= 2
      ? Array.from({ length: hbCount }, (_, idx) => String(hbStart + BigInt(idx)))
      : null;
  return {
    mcvs,
    freqs: mcvs && freqs ? [...freqs] : null,
    histogramBounds,
    coldSynthetic: String(coldVal),
  };
}

function formatScaledBigInt(value: bigint, scale: number): string {
  const neg = value < 0n;
  const absStr = (neg ? -value : value).toString();
  if (scale <= 0) {
    return `${neg ? '-' : ''}${absStr}`;
  }
  const padded = absStr.padStart(scale + 1, '0');
  const intPart = padded.slice(0, padded.length - scale);
  const fracPart = padded.slice(padded.length - scale);
  return `${neg ? '-' : ''}${intPart}.${fracPart}`;
}

function generateNumericTokens(
  udtName: string,
  atttypmod: number,
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  if (udtName === 'numeric' && atttypmod > 4) {
    const rawMod = atttypmod - 4;
    const precision = (rawMod >> 16) & 0xffff;
    const rawScale = rawMod & 0xffff;
    const signedScale = rawScale >= 0x8000 ? rawScale - 0x10000 : rawScale;

    if (signedScale < 0) {
      const unit = 10n ** BigInt(-signedScale);
      const maxUnits = precision > 0 ? 10n ** BigInt(precision) - 1n : 0n;
      const totalNeeded = BigInt(mcvCount + hbCount + 1);

      if (maxUnits >= totalNeeded) {
        const mcvs =
          mcvCount > 0
            ? Array.from({ length: mcvCount }, (_, idx) => String(BigInt(idx + 1) * unit))
            : null;
        const hbBase = BigInt(mcvCount + 1);
        const histogramBounds =
          hbCount >= 2
            ? Array.from({ length: hbCount }, (_, idx) => String((hbBase + BigInt(idx)) * unit))
            : null;
        const coldSynthetic = String(maxUnits * unit);
        return {
          mcvs,
          freqs: mcvs && freqs ? [...freqs] : null,
          histogramBounds,
          coldSynthetic,
        };
      }

      const cap = Number(maxUnits);
      const effMcvCount = Math.min(mcvCount, cap);
      const effHbCount = Math.min(hbCount, cap);
      const mcvs =
        effMcvCount > 0
          ? Array.from({ length: effMcvCount }, (_, idx) =>
              String(-BigInt(effMcvCount - idx) * unit)
            )
          : null;
      const histogramBounds =
        effHbCount >= 2
          ? Array.from({ length: effHbCount }, (_, idx) => String(BigInt(idx + 1) * unit))
          : null;
      return {
        mcvs,
        freqs: mcvs && freqs ? freqs.slice(0, effMcvCount) : null,
        histogramBounds,
        coldSynthetic: '0',
      };
    }

    const effScale = signedScale;
    const intDigits = Math.max(0, precision - effScale);

    if (intDigits < 4 || effScale < 2) {
      const maxScaled = precision > 0 ? 10n ** BigInt(precision) - 1n : 0n;
      const totalNeeded = BigInt(mcvCount + hbCount + 1);

      if (maxScaled >= totalNeeded) {
        const mcvs =
          mcvCount > 0
            ? Array.from({ length: mcvCount }, (_, idx) =>
                formatScaledBigInt(BigInt(idx + 1), effScale)
              )
            : null;
        const hbBase = BigInt(mcvCount + 1);
        const histogramBounds =
          hbCount >= 2
            ? Array.from({ length: hbCount }, (_, idx) =>
                formatScaledBigInt(hbBase + BigInt(idx), effScale)
              )
            : null;
        const coldSynthetic = formatScaledBigInt(maxScaled, effScale);
        return {
          mcvs,
          freqs: mcvs && freqs ? [...freqs] : null,
          histogramBounds,
          coldSynthetic,
        };
      }

      // Extremely small precision (e.g. numeric(2,0) with many entries): use negative..positive range
      const cap = Number(maxScaled);
      const effMcvCount = Math.min(mcvCount, cap);
      const effHbCount = Math.min(hbCount, cap);
      const mcvs =
        effMcvCount > 0
          ? Array.from({ length: effMcvCount }, (_, idx) =>
              formatScaledBigInt(-BigInt(effMcvCount - idx), effScale)
            )
          : null;
      const histogramBounds =
        effHbCount >= 2
          ? Array.from({ length: effHbCount }, (_, idx) =>
              formatScaledBigInt(BigInt(idx + 1), effScale)
            )
          : null;
      return {
        mcvs,
        freqs: mcvs && freqs ? freqs.slice(0, effMcvCount) : null,
        histogramBounds,
        coldSynthetic: formatScaledBigInt(0n, effScale),
      };
    }

    // Precision allows 1000.01+ / 2000.01+ / 9000.01 with effScale decimals
    const scaleFactor = 10n ** BigInt(effScale);
    const step = 10n ** BigInt(effScale - 2);
    const mcvStart = 1000n * scaleFactor + step;
    const hbStart = 2000n * scaleFactor + step;
    const coldVal = 9000n * scaleFactor + step;
    const mcvs =
      mcvCount > 0
        ? Array.from({ length: mcvCount }, (_, idx) =>
            formatScaledBigInt(mcvStart + BigInt(idx) * step, effScale)
          )
        : null;
    const histogramBounds =
      hbCount >= 2
        ? Array.from({ length: hbCount }, (_, idx) =>
            formatScaledBigInt(hbStart + BigInt(idx) * step, effScale)
          )
        : null;
    return {
      mcvs,
      freqs: mcvs && freqs ? [...freqs] : null,
      histogramBounds,
      coldSynthetic: formatScaledBigInt(coldVal, effScale),
    };
  }

  // Unbounded numeric / float4 / float8
  const mcvStart = 100001n; // 1000.01
  const hbStart =
    200001n > mcvStart + BigInt(mcvCount) ? 200001n : mcvStart + BigInt(mcvCount) + 1n;
  const coldVal =
    900001n > hbStart + BigInt(hbCount) ? 900001n : hbStart + BigInt(hbCount) + 1n;
  const mcvs =
    mcvCount > 0
      ? Array.from({ length: mcvCount }, (_, idx) => formatScaledBigInt(mcvStart + BigInt(idx), 2))
      : null;
  const histogramBounds =
    hbCount >= 2
      ? Array.from({ length: hbCount }, (_, idx) => formatScaledBigInt(hbStart + BigInt(idx), 2))
      : null;
  return {
    mcvs,
    freqs: mcvs && freqs ? [...freqs] : null,
    histogramBounds,
    coldSynthetic: formatScaledBigInt(coldVal, 2),
  };
}

function ipv4FromInt(n: number): string {
  const u = n >>> 0;
  return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`;
}

function generateNetworkTokens(
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  // RFC 5737 TEST-NET-1: 192.0.2.1+ (0xc0000201)
  // RFC 5737 TEST-NET-2: 198.51.100.250 (cold)
  // RFC 5737 TEST-NET-3: 203.0.113.1+ (0xcb007101)
  const MCV_BASE = 0xc0000201; // 192.0.2.1
  const HB_BASE = 0xcb007101; // 203.0.113.1
  const mcvs =
    mcvCount > 0
      ? Array.from({ length: mcvCount }, (_, idx) => ipv4FromInt(MCV_BASE + idx))
      : null;
  const histogramBounds =
    hbCount >= 2
      ? Array.from({ length: hbCount }, (_, idx) => ipv4FromInt(HB_BASE + idx))
      : null;
  return {
    mcvs,
    freqs: mcvs && freqs ? [...freqs] : null,
    histogramBounds,
    coldSynthetic: '198.51.100.250',
  };
}

function generateByteaTokens(
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  const maxVal = Math.max(mcvCount, hbCount, 1);
  const rawHexLen = maxVal.toString(16).length;
  const padHex = Math.max(4, rawHexLen % 2 === 0 ? rawHexLen : rawHexLen + 1);
  const mcvs =
    mcvCount > 0
      ? Array.from(
          { length: mcvCount },
          (_, idx) => `\\x01${(idx + 1).toString(16).padStart(padHex, '0')}`
        )
      : null;
  const histogramBounds =
    hbCount >= 2
      ? Array.from(
          { length: hbCount },
          (_, idx) => `\\x02${(idx + 1).toString(16).padStart(padHex, '0')}`
        )
      : null;
  return {
    mcvs,
    freqs: mcvs && freqs ? [...freqs] : null,
    histogramBounds,
    coldSynthetic: `\\x09${'1'.padStart(padHex, '0')}`,
  };
}

function formatTimeOfDay(totalSeconds: number, suffix: string): string {
  const hh = String(Math.floor(totalSeconds / 3600)).padStart(2, '0');
  const mm = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0');
  const ss = String(totalSeconds % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}${suffix}`;
}

function generateTimeTokens(
  withTz: boolean,
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  const suffix = withTz ? '+00' : '';
  const effMcvCount = Math.min(mcvCount, 43_199); // 00:00:01 .. 11:59:59
  const effHbCount = Math.min(hbCount, 43_198); // 12:00:01 .. 23:59:58
  const mcvs =
    effMcvCount > 0
      ? Array.from({ length: effMcvCount }, (_, idx) => formatTimeOfDay(1 + idx, suffix))
      : null;
  const histogramBounds =
    effHbCount >= 2
      ? Array.from({ length: effHbCount }, (_, idx) => formatTimeOfDay(12 * 3600 + 1 + idx, suffix))
      : null;
  return {
    mcvs,
    freqs: mcvs && freqs ? freqs.slice(0, effMcvCount) : null,
    histogramBounds,
    coldSynthetic: `23:59:59${suffix}`,
  };
}

function generateIntervalTokens(
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  const mcvStart = 1;
  const hbStart = Math.max(100001, mcvStart + mcvCount + 1);
  const coldVal = Math.max(900001, hbStart + hbCount + 1);
  const width = Math.max(6, String(coldVal).length);
  const mcvs =
    mcvCount > 0
      ? Array.from(
          { length: mcvCount },
          (_, idx) => `${String(mcvStart + idx).padStart(width, '0')} seconds`
        )
      : null;
  const histogramBounds =
    hbCount >= 2
      ? Array.from(
          { length: hbCount },
          (_, idx) => `${String(hbStart + idx).padStart(width, '0')} seconds`
        )
      : null;
  return {
    mcvs,
    freqs: mcvs && freqs ? [...freqs] : null,
    histogramBounds,
    coldSynthetic: `${String(coldVal).padStart(width, '0')} seconds`,
  };
}

function generateMacaddrTokens(
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  const maxPerBank = 65_535;
  const effMcvCount = Math.min(mcvCount, maxPerBank);
  const effHbCount = Math.min(hbCount, maxPerBank);
  const fmtTail = (n: number): string => {
    const hi = ((n >>> 8) & 0xff).toString(16).padStart(2, '0');
    const lo = (n & 0xff).toString(16).padStart(2, '0');
    return `${hi}:${lo}`;
  };
  const mcvs =
    effMcvCount > 0
      ? Array.from({ length: effMcvCount }, (_, idx) => `02:00:00:00:${fmtTail(idx + 1)}`)
      : null;
  const histogramBounds =
    effHbCount >= 2
      ? Array.from({ length: effHbCount }, (_, idx) => `02:00:00:01:${fmtTail(idx + 1)}`)
      : null;
  return {
    mcvs,
    freqs: mcvs && freqs ? freqs.slice(0, effMcvCount) : null,
    histogramBounds,
    coldSynthetic: '02:00:00:ff:00:01',
  };
}

function generateMoneyTokens(
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  // Emit locale-independent numeric strings (no currency symbol) so PG money accepts them under any lc_monetary
  const mcvStart = 100001n; // 1000.01
  const hbStart =
    200001n > mcvStart + BigInt(mcvCount) ? 200001n : mcvStart + BigInt(mcvCount) + 1n;
  const coldVal =
    900001n > hbStart + BigInt(hbCount) ? 900001n : hbStart + BigInt(hbCount) + 1n;
  const mcvs =
    mcvCount > 0
      ? Array.from({ length: mcvCount }, (_, idx) => formatScaledBigInt(mcvStart + BigInt(idx), 2))
      : null;
  const histogramBounds =
    hbCount >= 2
      ? Array.from({ length: hbCount }, (_, idx) => formatScaledBigInt(hbStart + BigInt(idx), 2))
      : null;
  return {
    mcvs,
    freqs: mcvs && freqs ? [...freqs] : null,
    histogramBounds,
    coldSynthetic: formatScaledBigInt(coldVal, 2),
  };
}

function generateOidTokens(
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  const mcvStart = 100001;
  const hbStart = Math.max(200001, mcvStart + mcvCount + 1);
  const coldVal = Math.max(900001, hbStart + hbCount + 1);
  const mcvs =
    mcvCount > 0
      ? Array.from({ length: mcvCount }, (_, idx) => String(mcvStart + idx))
      : null;
  const histogramBounds =
    hbCount >= 2
      ? Array.from({ length: hbCount }, (_, idx) => String(hbStart + idx))
      : null;
  return {
    mcvs,
    freqs: mcvs && freqs ? [...freqs] : null,
    histogramBounds,
    coldSynthetic: String(coldVal),
  };
}

function generateBitTokens(
  atttypmod: number,
  mcvCount: number,
  hbCount: number,
  freqs: number[] | null
): SyntheticSeries {
  // CRITICAL: In PostgreSQL, bit(N)/varbit(N) store N directly in atttypmod (NOT N + 4).
  const fixedWidth =
    atttypmod > 0
      ? atttypmod
      : Math.max(8, Math.ceil(Math.log2(Math.max(2, mcvCount + hbCount + 2))));

  const hasSmallCap = atttypmod > 0 && fixedWidth < 30;
  const totalSpace = hasSmallCap ? 2 ** fixedWidth : Number.MAX_SAFE_INTEGER;
  const availableNonCold = Math.max(0, totalSpace - 1);
  const effMcvCount = Math.min(mcvCount, availableNonCold);
  const remainingForHb = Math.max(0, availableNonCold - effMcvCount);
  const effHbCount = Math.min(hbCount, remainingForHb);

  const fmtBits = (val: bigint): string => val.toString(2).padStart(fixedWidth, '0');

  const mcvs =
    effMcvCount > 0
      ? Array.from({ length: effMcvCount }, (_, idx) => fmtBits(BigInt(idx + 1)))
      : null;
  const histogramBounds =
    effHbCount >= 2
      ? Array.from({ length: effHbCount }, (_, idx) => fmtBits(BigInt(effMcvCount + 1 + idx)))
      : null;

  return {
    mcvs,
    freqs: mcvs && freqs ? freqs.slice(0, effMcvCount) : null,
    histogramBounds,
    coldSynthetic: '0'.repeat(fixedWidth),
  };
}

function scrubTier2Synthetic(
  raw: RawPgStatRow,
  effectiveUdt: string,
  effectiveTypmod: number
): AttributeStats {
  const hasMcvs =
    raw.most_common_vals !== null &&
    raw.most_common_freqs !== null &&
    raw.most_common_vals.length > 0 &&
    raw.most_common_vals.length === raw.most_common_freqs.length;

  const mcvCount = hasMcvs ? raw.most_common_vals!.length : 0;
  const rawFreqs = hasMcvs ? raw.most_common_freqs : null;
  const hbCount =
    raw.histogram_bounds !== null && raw.histogram_bounds.length >= 2
      ? raw.histogram_bounds.length
      : 0;

  let series: SyntheticSeries | null = null;
  const udt = effectiveUdt;

  if ((udt === 'varchar' || udt === 'bpchar') && effectiveTypmod > 4) {
    series = generateBoundedCharTokens(effectiveTypmod - 4, mcvCount, hbCount, rawFreqs);
  } else if (udt === 'char') {
    series = generateBoundedCharTokens(1, mcvCount, hbCount, rawFreqs);
  } else if (TEXT_WHITELIST_UDTS.has(udt)) {
    series = generateTextTokens(mcvCount, hbCount, rawFreqs);
  } else if (udt === 'uuid') {
    series = generateUuidTokens(mcvCount, hbCount, rawFreqs);
  } else if (udt === 'int2' || udt === 'int4' || udt === 'int8') {
    series = generateIntTokens(udt, mcvCount, hbCount, rawFreqs);
  } else if (udt === 'oid') {
    series = generateOidTokens(mcvCount, hbCount, rawFreqs);
  } else if (udt === 'numeric' || udt === 'float4' || udt === 'float8') {
    series = generateNumericTokens(udt, effectiveTypmod, mcvCount, hbCount, rawFreqs);
  } else if (udt === 'money') {
    series = generateMoneyTokens(mcvCount, hbCount, rawFreqs);
  } else if (udt === 'inet' || udt === 'cidr') {
    series = generateNetworkTokens(mcvCount, hbCount, rawFreqs);
  } else if (udt === 'macaddr') {
    series = generateMacaddrTokens(mcvCount, hbCount, rawFreqs);
  } else if (udt === 'time' || udt === 'timetz') {
    series = generateTimeTokens(udt === 'timetz', mcvCount, hbCount, rawFreqs);
  } else if (udt === 'interval') {
    series = generateIntervalTokens(mcvCount, hbCount, rawFreqs);
  } else if (udt === 'bit' || udt === 'varbit') {
    series = generateBitTokens(effectiveTypmod, mcvCount, hbCount, rawFreqs);
  } else if (udt === 'bytea') {
    series = generateByteaTokens(mcvCount, hbCount, rawFreqs);
  } else {
    // Unrecognized UDT (e.g. PostGIS geometry, ltree, hstore): never emit text tokens!
    return makeTier3Dropped(raw);
  }

  const normalizedFreqs = normalizeMcvFreqs(series.freqs, raw.null_frac);

  return {
    ...buildBaseMeta(raw),
    scrub_tier: 'tier2_synthetic',
    null_frac: raw.null_frac,
    avg_width: raw.avg_width,
    n_distinct: raw.n_distinct,
    most_common_vals: series.mcvs,
    most_common_freqs: normalizedFreqs,
    histogram_bounds: series.histogramBounds,
    correlation: raw.correlation,
    mcv_token_map_hint: buildHint(series.mcvs, normalizedFreqs, series.coldSynthetic),
  };
}

export interface ScrubOptions {
  /**
   * Explicitly allow verbatim MCV/histogram retention for audited columns
   * ("table.column" or "schema.table.column", case-insensitive).
   * Applies only to pg_enum and non-sensitive low-cardinality int2/int4 columns.
   */
  allowExactColumns?: string[];
  /**
   * Explicitly opt in to retain verbatim labels for all pg_enum columns.
   * Default: false (strict Zero-PII: only boolean true/false is retained verbatim).
   */
  allowExactEnums?: boolean;
}

function isColumnAllowlisted(raw: RawPgStatRow, allowExactColumns?: string[]): boolean {
  if (!allowExactColumns || allowExactColumns.length === 0) {
    return false;
  }
  const tableCol = `${raw.tablename}.${raw.attname}`.toLowerCase();
  const schemaTableCol = `${raw.schemaname}.${raw.tablename}.${raw.attname}`.toLowerCase();
  for (const entry of allowExactColumns) {
    const norm = entry.trim().toLowerCase();
    if (norm === tableCol || norm === schemaTableCol) {
      return true;
    }
  }
  return false;
}

export function scrubAttribute(raw: RawPgStatRow, opts: ScrubOptions = {}): AttributeStats {
  // Resolve domains (typtype === 'd')
  let effectiveUdt = raw.udt_name;
  let effectiveTyptype = raw.typtype;
  let effectiveTypmod = raw.atttypmod;

  if (raw.typtype === 'd') {
    if (raw.domain_has_check && raw.base_typtype !== 'e') {
      return makeTier3Dropped(raw);
    }
    if (!raw.base_udt_name) {
      return makeTier3Dropped(raw);
    }
    effectiveUdt = raw.base_udt_name;
    effectiveTyptype = raw.base_typtype ?? 'b';
    if (raw.domain_typmod !== undefined && raw.domain_typmod !== null && raw.domain_typmod !== -1) {
      effectiveTypmod = raw.domain_typmod;
    }
  }

  // Tier 3: Dropped composite ('c'), range ('r'), multirange ('m'), semi-structured, or array types
  if (
    effectiveTyptype === 'c' ||
    effectiveTyptype === 'r' ||
    effectiveTyptype === 'm' ||
    TIER3_DROP_UDTS.has(effectiveUdt) ||
    effectiveUdt.startsWith('_')
  ) {
    return makeTier3Dropped(raw);
  }

  const allowlisted = isColumnAllowlisted(raw, opts.allowExactColumns);

  // Strict Zero-PII default: pg_enum drops MCV/histogram unless explicitly opted in
  // (avoids leaking PII stored in enum labels while staying PG stat-restore valid)
  if (effectiveTyptype === 'e' && !opts.allowExactEnums && !allowlisted) {
    return makeTier3Dropped(raw);
  }

  // Tier 1 Exact: bool always; pg_enum & non-sensitive low-cardinality int2/int4 ONLY on explicit opt-in
  const isOptedInEnum = effectiveTyptype === 'e' && (Boolean(opts.allowExactEnums) || allowlisted);
  const isOptedInSmallInt =
    allowlisted &&
    SMALL_INT_UDTS.has(effectiveUdt) &&
    raw.n_distinct > 0 &&
    raw.n_distinct <= 50 &&
    !isSensitiveColumnName(raw.attname);

  if (effectiveUdt === 'bool' || isOptedInEnum || isOptedInSmallInt) {
    const hasMcvs =
      raw.most_common_vals !== null &&
      raw.most_common_freqs !== null &&
      raw.most_common_vals.length > 0 &&
      raw.most_common_vals.length === raw.most_common_freqs.length;
    const mcvs = hasMcvs ? [...raw.most_common_vals!] : null;
    const freqs = hasMcvs ? normalizeMcvFreqs(raw.most_common_freqs, raw.null_frac) : null;
    const bounds =
      raw.histogram_bounds !== null && raw.histogram_bounds.length >= 2
        ? [...raw.histogram_bounds]
        : null;

    return {
      ...buildBaseMeta(raw),
      scrub_tier: 'tier1_exact',
      null_frac: raw.null_frac,
      avg_width: raw.avg_width,
      n_distinct: raw.n_distinct,
      most_common_vals: mcvs,
      most_common_freqs: freqs,
      histogram_bounds: bounds,
      correlation: raw.correlation,
      mcv_token_map_hint: buildHint(mcvs, freqs, null),
    };
  }

  // Tier 1 Coarsened: date, timestamp, timestamptz
  if (TIER1_COARSENED_UDTS.has(effectiveUdt)) {
    return scrubTier1Coarsened(raw, effectiveUdt);
  }

  // Tier 2 Synthetic: explicit PG-type whitelist (unrecognized types drop to tier3_dropped)
  return scrubTier2Synthetic(raw, effectiveUdt, effectiveTypmod);
}
