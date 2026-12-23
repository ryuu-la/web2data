import { quoteIdent, quoteSqlString } from '@/lib/pipeline/cteCompiler';
import { sanitizeIdentifier } from '@/lib/utils';

export interface RegexCleanPreset {
  id: string;
  label: string;
  description: string;
  pattern: string;
  replacement: string;
  duckdbFlags: string;
}

export interface RegexExtractPreset {
  id: string;
  label: string;
  description: string;
  pattern: string;
  outputColumn: string;
  entityType: string;
}

export const REGEX_CLEAN_PRESETS: RegexCleanPreset[] = [
  {
    id: 'strip_citations',
    label: 'Strip citations',
    description: 'Removes bracketed markers like [1], [23], [edit], and [citation needed]',
    pattern: '\\[(?:\\d+|edit|citation needed)\\]',
    replacement: '',
    duckdbFlags: 'g',
  },
  {
    id: 'normalize_whitespace',
    label: 'Normalize spacing',
    description: 'Removes invisible direction marks and collapses repeated spaces',
    pattern: '[\\t\\r ]{2,}',
    replacement: ' ',
    duckdbFlags: 'g',
  },
  {
    id: 'numeric_price',
    label: 'Numeric prices',
    description: 'Strips currency symbols and commas so prices cast cleanly as numbers',
    pattern: '[^0-9.-]',
    replacement: '',
    duckdbFlags: 'g',
  },
  {
    id: 'strip_html_tags',
    label: 'Strip HTML tags',
    description: 'Removes stray markup tags like <span> or <br>',
    pattern: '<[^>]+>',
    replacement: ' ',
    duckdbFlags: 'g',
  },
  {
    id: 'strip_urls',
    label: 'Strip URLs',
    description: 'Removes inline http and https links for clean prose or NLP',
    pattern: 'https?://[^\\s"<>\']+',
    replacement: '',
    duckdbFlags: 'g',
  },
  {
    id: 'redact_pii',
    label: 'Redact PII',
    description: 'Masks email addresses and IPv4 numbers locally',
    pattern: '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}',
    replacement: '[REDACTED_EMAIL]',
    duckdbFlags: 'g',
  },
];

export const REGEX_EXTRACT_PRESETS: RegexExtractPreset[] = [
  {
    id: 'extract_specs_units',
    label: 'Specs and units',
    description: 'Matches values with DPI, Hz, GHz, GB, TB, mm, g, kg, mAh, W, ms, or inch',
    pattern: '(\\b\\d[\\d,.]*\\s?(?:DPI|dpi|Hz|kHz|MHz|GHz|GB|TB|MB|KB|mm|cm|kg|grams|g|mAh|W|V|ms|inch)\\b)',
    outputColumn: 'extracted_spec',
    entityType: 'spec_unit',
  },
  {
    id: 'extract_prices',
    label: 'Prices',
    description: 'Matches ₹, Rs, $, €, or £ currency amounts',
    pattern: '((?:₹|Rs\\.?|\\$|€|£)\\s?\\d[\\d,]*(?:\\.\\d{1,2})?)',
    outputColumn: 'extracted_price',
    entityType: 'price',
  },
  {
    id: 'extract_dates',
    label: 'Dates and years',
    description: 'Matches ISO dates, slash dates, or 4 digit years',
    pattern: '(\\b(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[/-]\\d{1,2}[/-]\\d{2,4}|(?:19|20)\\d{2})\\b)',
    outputColumn: 'extracted_date',
    entityType: 'date',
  },
  {
    id: 'extract_emails',
    label: 'Emails',
    description: 'Matches email addresses',
    pattern: '([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,})',
    outputColumn: 'extracted_email',
    entityType: 'email',
  },
  {
    id: 'extract_urls',
    label: 'URLs',
    description: 'Matches http and https URLs',
    pattern: '(https?://[^\\s"\'<>]+)',
    outputColumn: 'extracted_url',
    entityType: 'url',
  },
  {
    id: 'extract_ratings',
    label: 'Ratings',
    description: 'Matches scores like 4.5 out of 5, 4/5, or 5 stars',
    pattern: '(\\b[0-5](?:\\.\\d)?\\s?(?:out of 5|/5|stars?)\\b)',
    outputColumn: 'extracted_rating',
    entityType: 'rating',
  },
  {
    id: 'extract_key_value',
    label: 'Key and value lines',
    description: 'Splits lines shaped like "Key: Value" into structured rows',
    pattern: '^([A-Za-z0-9 _/-]{2,36}):\\s*(.+)$',
    outputColumn: 'extracted_key',
    entityType: 'key_value',
  },
];

export const ALL_REGEX_PRESET_IDS = [
  ...REGEX_CLEAN_PRESETS.map((p) => p.id),
  ...REGEX_EXTRACT_PRESETS.map((p) => p.id),
];

export function applyRegexCleanToText(text: string, presetIds: string[]): string {
  let out = text.replace(/[\u200e\u200f\u202a-\u202e]/g, '');
  for (const id of presetIds) {
    const preset = REGEX_CLEAN_PRESETS.find((p) => p.id === id);
    if (!preset) continue;
    if (preset.id === 'redact_pii') {
      out = out
        .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[REDACTED_IP]');
      continue;
    }
    try {
      const re = new RegExp(preset.pattern, preset.id === 'strip_citations' ? 'gi' : 'g');
      out = out.replace(re, preset.replacement);
    } catch {
      // ignore invalid regex
    }
  }
  return out.trim();
}

export interface ExtractedEntityRow {
  match_index: number;
  entity_type: string;
  match: string;
  context: string;
}

export function extractEntitiesFromText(
  text: string,
  presetId: string,
  maxMatches = 500
): ExtractedEntityRow[] {
  const preset = REGEX_EXTRACT_PRESETS.find((p) => p.id === presetId);
  if (!preset || !text.trim()) return [];

  const rows: ExtractedEntityRow[] = [];
  const seen = new Set<string>();

  if (preset.id === 'extract_key_value') {
    const lines = text.split(/\r?\n/);
    const lineRe = new RegExp(preset.pattern);
    for (const line of lines) {
      if (rows.length >= maxMatches) break;
      const m = line.trim().match(lineRe);
      if (!m) continue;
      const key = m[1].trim();
      const val = m[2].trim();
      const sig = `${key}::${val.slice(0, 80)}`;
      if (!key || !val || seen.has(sig)) continue;
      seen.add(sig);
      rows.push({
        match_index: rows.length + 1,
        entity_type: key,
        match: val,
        context: line.trim().slice(0, 140),
      });
    }
    return rows;
  }

  let re: RegExp;
  try {
    re = new RegExp(preset.pattern, 'g');
  } catch {
    return [];
  }

  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (rows.length >= maxMatches) break;
    const val = (match[1] ?? match[0]).trim();
    if (!val) continue;
    const sig = val.toLowerCase();
    if (seen.has(sig)) continue;
    seen.add(sig);

    const start = Math.max(0, match.index - 40);
    const end = Math.min(text.length, match.index + val.length + 40);
    const context = text.slice(start, end).replace(/\s+/g, ' ').trim();

    rows.push({
      match_index: rows.length + 1,
      entity_type: preset.entityType,
      match: val,
      context,
    });
  }

  return rows;
}

export function buildDuckDbRegexCleanSql(
  allColumns: string[],
  targetColumn: string,
  presetId: string
): { sql: string; description: string } {
  const preset = REGEX_CLEAN_PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    throw new Error(`Unknown regex cleaner preset: ${presetId}`);
  }
  const safeTarget = allColumns.includes(targetColumn) ? targetColumn : allColumns[0];
  // Never emit the bare word "REPLACE" (blocked by sqlGuard.ts) — use explicit column projection with regexp_replace!
  const selects = allColumns.map((col) => {
    const id = quoteIdent(col);
    if (col !== safeTarget) return id;
    if (preset.id === 'redact_pii') {
      return `regexp_replace(regexp_replace(CAST(${id} AS VARCHAR), ${quoteSqlString(preset.pattern)}, '[REDACTED_EMAIL]', 'g'), '\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b', '[REDACTED_IP]', 'g') AS ${id}`;
    }
    return `TRIM(regexp_replace(CAST(${id} AS VARCHAR), ${quoteSqlString(preset.pattern)}, ${quoteSqlString(preset.replacement)}, ${quoteSqlString(preset.duckdbFlags)})) AS ${id}`;
  });

  return {
    sql: `SELECT ${selects.join(', ')} FROM input_table`,
    description: `${preset.label} on ${safeTarget}`,
  };
}

export function buildDuckDbRegexExtractSql(
  targetColumn: string,
  pattern: string,
  newColumnName: string
): { sql: string; description: string } {
  const cleanCol = sanitizeIdentifier(newColumnName, 'extracted_value');
  if (/\(\?[=!<]/.test(pattern)) {
    throw new Error('Lookahead and lookbehind assertions are not supported in DuckDB RE2 regex.');
  }
  return {
    sql: `SELECT *, NULLIF(regexp_extract(CAST(${quoteIdent(targetColumn)} AS VARCHAR), ${quoteSqlString(pattern)}, 1), '') AS ${quoteIdent(cleanCol)} FROM input_table`,
    description: `Extract ${cleanCol} from ${targetColumn}`,
  };
}
