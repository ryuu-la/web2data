import type { ColumnType } from '@/types/dataset';
import { quoteIdent } from '@/lib/pipeline/cteCompiler';
import { sanitizeIdentifier } from '@/lib/utils';

export function heuristicSqlFromPrompt(
  prompt: string,
  columns: Array<{ name: string; duckdbType: string; targetType: ColumnType }>
): { mode: 'filter' | 'query'; sql: string; description: string } {
  const p = prompt.trim();
  const lower = p.toLowerCase();
  const colNames = columns.map((c) => c.name);

  // Helper to resolve a column reference mentioned in user text
  const findCol = (hint: string): string | null => {
    const cleaned = hint.trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!cleaned) return null;
    return (
      colNames.find((c) => c.toLowerCase() === cleaned) ??
      colNames.find((c) => c.toLowerCase().replace(/_/g, '') === cleaned) ??
      colNames.find((c) => c.toLowerCase().includes(cleaned)) ??
      null
    );
  };

  // Top N / Limit + optional sort
  const limitMatch = lower.match(/(?:top|first|limit)\s+(\d+)/);
  const sortDescMatch = lower.match(/(?:sort|order)\s+by\s+([a-z0-9_]+)\s*(desc|descending|high|asc|ascending|low)?/);

  // Group by + aggregate
  const groupMatch = lower.match(/group\s+by\s+([a-z0-9_]+)/);
  if (groupMatch) {
    const groupCol = findCol(groupMatch[1]);
    if (groupCol) {
      const numCol =
        columns.find(
          (c) =>
            (c.targetType === 'NUMBER' || c.targetType === 'CURRENCY') &&
            lower.includes(c.name.toLowerCase().split('_')[0])
        )?.name ?? columns.find((c) => c.targetType === 'NUMBER' || c.targetType === 'CURRENCY')?.name;
      if (numCol && /avg|average|mean/.test(lower)) {
        return {
          mode: 'query',
          sql: `SELECT ${quoteIdent(groupCol)}, COUNT(*) AS row_count, ROUND(AVG(${quoteIdent(numCol)}), 2) AS avg_${sanitizeIdentifier(numCol)} FROM input_table GROUP BY ${quoteIdent(groupCol)} ORDER BY avg_${sanitizeIdentifier(numCol)} DESC`,
          description: `Group by ${groupCol} with average ${numCol}`,
        };
      }
      if (numCol && /sum|total/.test(lower)) {
        return {
          mode: 'query',
          sql: `SELECT ${quoteIdent(groupCol)}, COUNT(*) AS row_count, ROUND(SUM(${quoteIdent(numCol)}), 2) AS sum_${sanitizeIdentifier(numCol)} FROM input_table GROUP BY ${quoteIdent(groupCol)} ORDER BY sum_${sanitizeIdentifier(numCol)} DESC`,
          description: `Group by ${groupCol} with total ${numCol}`,
        };
      }
      return {
        mode: 'query',
        sql: `SELECT ${quoteIdent(groupCol)}, COUNT(*) AS row_count FROM input_table GROUP BY ${quoteIdent(groupCol)} ORDER BY row_count DESC`,
        description: `Group by ${groupCol} and count rows`,
      };
    }
  }

  // Filter clauses: col > 500, col >= 4.5, col < 100, col = 'US', col is not empty, col contains 'foo'
  const predicates: string[] = [];

  const cmpRegex = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*(>=|<=|!=|<>|>|<|=)\s*('[^']*'|"[^"]*"|-?\d+(?:\.\d+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = cmpRegex.exec(p)) !== null) {
    const col = findCol(m[1]);
    if (!col) continue;
    const op = m[2];
    let val = m[3];
    if (val.startsWith('"') && val.endsWith('"')) {
      val = `'${val.slice(1, -1).replace(/'/g, "''")}'`;
    }
    predicates.push(`${quoteIdent(col)} ${op} ${val}`);
  }

  const notEmptyMatch = lower.match(/\b([a-z0-9_]+)\s+is\s+not\s+(?:empty|null|blank)/);
  if (notEmptyMatch) {
    const col = findCol(notEmptyMatch[1]);
    if (col) {
      predicates.push(`(${quoteIdent(col)} IS NOT NULL AND TRIM(CAST(${quoteIdent(col)} AS VARCHAR)) <> '')`);
    }
  }

  const containsMatch = p.match(/\b([a-zA-Z0-9_]+)\s+(?:contains|includes|like)\s+['"]?([^'",]+)['"]?/i);
  if (containsMatch) {
    const col = findCol(containsMatch[1]);
    if (col) {
      const needle = containsMatch[2].trim().replace(/'/g, "''");
      predicates.push(`LOWER(CAST(${quoteIdent(col)} AS VARCHAR)) LIKE '%${needle.toLowerCase()}%'`);
    }
  }

  if (predicates.length > 0 && !sortDescMatch && !limitMatch) {
    return {
      mode: 'filter',
      sql: predicates.join(' AND '),
      description: `Filter: ${predicates.join(' AND ')}`,
    };
  }

  if (sortDescMatch || limitMatch || predicates.length > 0) {
    const wherePart = predicates.length > 0 ? ` WHERE ${predicates.join(' AND ')}` : '';
    let orderPart = '';
    if (sortDescMatch) {
      const sortCol = findCol(sortDescMatch[1]);
      if (sortCol) {
        const dir =
          sortDescMatch[2] && /asc|low/.test(sortDescMatch[2]) ? 'ASC' : 'DESC';
        orderPart = ` ORDER BY ${quoteIdent(sortCol)} ${dir} NULLS LAST`;
      }
    }
    const limitPart = limitMatch ? ` LIMIT ${Math.min(Number(limitMatch[1]), 100000)}` : '';
    return {
      mode: 'query',
      sql: `SELECT * FROM input_table${wherePart}${orderPart}${limitPart}`,
      description: `Transform query (${p.slice(0, 60)})`,
    };
  }

  // Generic safe fallback so the pipeline remains inspectable
  return {
    mode: 'query',
    sql: 'SELECT * FROM input_table',
    description:
      'No AI API key set — pass-through query applied. Try syntax like "price_usd > 500", "sort by rating desc", or "group by category avg price_usd".',
  };
}

export function heuristicTextRegex(lines: string[]): {
  pattern: string;
  groupNames: string[];
} {
  const sample = lines[0] ?? '';

  // Common Apache/Nginx access log
  if (/^\d{1,3}(?:\.\d{1,3}){3}\s+-\s+/.test(sample)) {
    return {
      pattern: '^(\\S+)\\s+\\S+\\s+(\\S+)\\s+\\[([^\\]]+)\\]\\s+"(\\S+)\\s+(\\S+)\\s+[^"]*"\\s+(\\d{3})\\s+(\\d+|-)',
      groupNames: ['ip_address', 'user', 'timestamp', 'method', 'path', 'status_code', 'bytes'],
    };
  }

  // Timestamp + Level + Message log: 2026-12-23 10:00:00 [ERROR] Service failed
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(sample)) {
    return {
      pattern: '^(\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z?)\\s+\\[?([A-Z]+)\\]?\\s+(.*)$',
      groupNames: ['timestamp', 'level', 'message'],
    };
  }

  // Pipe-delimited
  if (sample.includes('|')) {
    const count = sample.split('|').length;
    return {
      pattern: `^${Array.from({ length: count }, () => '([^|]+)').join('\\|')}$`,
      groupNames: Array.from({ length: count }, (_, i) => `col_${i + 1}`),
    };
  }

  // Key: Value or Dash separated: Name - Price - Category
  if (sample.includes(' - ')) {
    const count = sample.split(' - ').length;
    return {
      pattern: `^${Array.from({ length: count }, () => '(.*?)').join('\\s+-\\s+')}$`,
      groupNames: Array.from({ length: count }, (_, i) => `field_${i + 1}`),
    };
  }

  // Colon separated: key: value
  if (sample.includes(': ')) {
    return {
      pattern: '^([^:]+):\\s*(.*)$',
      groupNames: ['key', 'value'],
    };
  }

  // Comma fallback
  if (sample.includes(',')) {
    const count = sample.split(',').length;
    return {
      pattern: `^${Array.from({ length: count }, () => '([^,]+)').join(',')}$`,
      groupNames: Array.from({ length: count }, (_, i) => `col_${i + 1}`),
    };
  }

  return {
    pattern: '^(.*)$',
    groupNames: ['text'],
  };
}

export function heuristicFilenameRegex(samples: string[]): { pattern: string; description: string } {
  const first = samples[0] ?? '';
  if (first.includes('_')) {
    return { pattern: '^([^_]+)_', description: 'Prefix before first underscore' };
  }
  if (first.includes('-')) {
    return { pattern: '^([^-]+)-', description: 'Prefix before first hyphen' };
  }
  return { pattern: '^([a-zA-Z]+)', description: 'Leading alphabetic label' };
}
