import type {
  ColumnConfig,
  GatekeptSchemaPayload,
  PrivacyAudit,
  PrivacyMode,
} from '@/types/dataset';

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE = /(?<!\w)(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]\d{3,4}[\s.-]\d{3,4}(?!\w)/g;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
const LONG_ID_RE = /\b(?:\d[ -]?){9,18}\d\b/g;

export function redactPiiString(value: string): { masked: string; redactions: number } {
  let redactions = 0;
  let emailIdx = 0;
  let idIdx = 0;

  let masked = value.replace(EMAIL_RE, () => {
    redactions += 1;
    emailIdx += 1;
    return `user${emailIdx}@example.com`;
  });

  masked = masked.replace(PHONE_RE, (match) => {
    // Skip ISO dates like 2026-12-23
    if (/^\d{4}-\d{2}-\d{2}$/.test(match.trim())) {
      return match;
    }
    redactions += 1;
    return '+1-555-0100';
  });

  masked = masked.replace(IPV4_RE, () => {
    redactions += 1;
    return '192.0.2.1';
  });

  masked = masked.replace(LONG_ID_RE, (match) => {
    // Do not mask timestamps like 1700000000 only if decimal or clearly ISO; mask 9+ digit IDs/cards
    if (/^\d{4}[-/]\d{2}[-/]\d{2}/.test(match.trim())) {
      return match;
    }
    redactions += 1;
    idIdx += 1;
    return `ID_${String(idIdx).padStart(6, '0')}`;
  });

  return { masked, redactions };
}

function byteLength(str: string): number {
  return new TextEncoder().encode(str).length;
}

function maskCellValue(value: unknown): { masked: unknown; redactions: number } {
  if (value === null || value === undefined) {
    return { masked: null, redactions: 0 };
  }
  if (typeof value === 'string') {
    const clipped = value.length > 160 ? `${value.slice(0, 157)}...` : value;
    return redactPiiString(clipped);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return { masked: value, redactions: 0 };
  }
  const asStr = String(value);
  const clipped = asStr.length > 160 ? `${asStr.slice(0, 157)}...` : asStr;
  return redactPiiString(clipped);
}

export function buildGatekeptPayload(params: {
  columns: ColumnConfig[];
  sampleRows: Record<string, unknown>[];
  mode: PrivacyMode;
  maxRows?: number;
  maxBytes?: number;
}): GatekeptSchemaPayload {
  const maxRows = Math.min(params.maxRows ?? 5, 5);
  const maxBytes = Math.min(params.maxBytes ?? 3000, 3000);

  const activeSchema = params.columns.map((c) => ({
    name: c.outputName,
    duckdbType: c.duckdbType,
    targetType: c.targetType,
  }));

  if (params.mode === 'schema-only') {
    const preview = JSON.stringify({ columns: activeSchema, sampleRows: [] }, null, 2);
    return {
      columns: activeSchema,
      sampleRows: [],
      audit: {
        mode: 'schema-only',
        rowsSent: 0,
        bytesSent: byteLength(preview),
        piiRedactedCount: 0,
        lastPayloadPreview: preview,
      },
    };
  }

  let totalRedactions = 0;
  const maskedRows: Record<string, unknown>[] = [];
  const sliced = params.sampleRows.slice(0, maxRows);

  for (const row of sliced) {
    const maskedRow: Record<string, unknown> = {};
    let rowRedactions = 0;
    for (const [k, v] of Object.entries(row)) {
      const res = maskCellValue(v);
      maskedRow[k] = res.masked;
      rowRedactions += res.redactions;
    }

    const candidate = { columns: activeSchema, sampleRows: [...maskedRows, maskedRow] };
    if (byteLength(JSON.stringify(candidate)) > maxBytes && maskedRows.length > 0) {
      break;
    }
    if (byteLength(JSON.stringify(candidate)) > maxBytes && maskedRows.length === 0) {
      // Truncate individual strings hard so even 1 row fits inside byte cap
      for (const k of Object.keys(maskedRow)) {
        if (typeof maskedRow[k] === 'string' && (maskedRow[k] as string).length > 48) {
          maskedRow[k] = `${(maskedRow[k] as string).slice(0, 45)}...`;
        }
      }
      if (byteLength(JSON.stringify({ columns: activeSchema, sampleRows: [maskedRow] })) <= maxBytes) {
        maskedRows.push(maskedRow);
        totalRedactions += rowRedactions;
      }
      break;
    }

    maskedRows.push(maskedRow);
    totalRedactions += rowRedactions;
  }

  const preview = JSON.stringify({ columns: activeSchema, sampleRows: maskedRows }, null, 2);
  return {
    columns: activeSchema,
    sampleRows: maskedRows,
    audit: {
      mode: 'masked-sample',
      rowsSent: maskedRows.length,
      bytesSent: byteLength(preview),
      piiRedactedCount: totalRedactions,
      lastPayloadPreview: preview,
    },
  };
}

export function buildGatekeptTextSample(
  rawText: string,
  maxLines = 5,
  maxBytes = 3000
): { lines: string[]; audit: PrivacyAudit } {
  const safeMaxLines = Math.min(maxLines, 5);
  const safeMaxBytes = Math.min(maxBytes, 3000);

  const rawLines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, safeMaxLines);

  const maskedLines: string[] = [];
  let totalRedactions = 0;

  for (const line of rawLines) {
    const clipped = line.length > 400 ? `${line.slice(0, 397)}...` : line;
    const { masked, redactions } = redactPiiString(clipped);
    const candidate = [...maskedLines, masked].join('\n');
    if (byteLength(candidate) > safeMaxBytes && maskedLines.length > 0) {
      break;
    }
    if (byteLength(candidate) > safeMaxBytes && maskedLines.length === 0) {
      maskedLines.push(masked.slice(0, Math.max(64, Math.floor(safeMaxBytes * 0.7))));
      totalRedactions += redactions;
      break;
    }
    maskedLines.push(masked);
    totalRedactions += redactions;
  }

  const preview = maskedLines.join('\n');
  return {
    lines: maskedLines,
    audit: {
      mode: 'masked-sample',
      rowsSent: maskedLines.length,
      bytesSent: byteLength(preview),
      piiRedactedCount: totalRedactions,
      lastPayloadPreview: preview,
    },
  };
}

export function buildGatekeptFilenames(filenames: string[], maxItems = 5): {
  samples: string[];
  audit: PrivacyAudit;
} {
  const samples = filenames
    .slice(0, Math.min(maxItems, 5))
    .map((name) => name.slice(0, 140));
  const preview = JSON.stringify(samples, null, 2);
  return {
    samples,
    audit: {
      mode: 'masked-sample',
      rowsSent: samples.length,
      bytesSent: byteLength(preview),
      piiRedactedCount: 0,
      lastPayloadPreview: preview,
    },
  };
}
