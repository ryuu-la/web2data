const FORBIDDEN_KEYWORDS = [
  'DROP',
  'DELETE',
  'INSERT',
  'UPDATE',
  'ALTER',
  'CREATE',
  'REPLACE',
  'TRUNCATE',
  'ATTACH',
  'DETACH',
  'COPY',
  'PRAGMA',
  'INSTALL',
  'LOAD',
  'EXPORT',
  'IMPORT',
  'CALL',
  'EXECUTE',
  'SET',
  'RESET',
  'VACUUM',
  'CHECKPOINT',
];

const FORBIDDEN_FUNCTIONS = [
  'read_csv',
  'read_csv_auto',
  'read_parquet',
  'read_json',
  'read_json_auto',
  'read_ndjson',
  'read_ndjson_auto',
  'read_text',
  'read_blob',
  'glob',
  'httpfs',
  'sqlite_scan',
  'postgres_scan',
  'mysql_scan',
];

function stripSqlComments(sql: string): string {
  // Remove block comments and line comments safely while leaving string literals intact
  let out = '';
  let i = 0;
  let inSingle = false;
  let inDouble = false;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inSingle) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }

    if (inDouble) {
      out += ch;
      if (ch === '"' && next === '"') {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function maskStringLiterals(sql: string): string {
  let out = '';
  let i = 0;
  let inSingle = false;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingle = false;
        out += "''";
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export interface SqlGuardResult {
  valid: boolean;
  reason?: string;
  normalized: string;
}

export function validateReadOnlySQL(sql: string, mode: 'query' | 'filter'): SqlGuardResult {
  if (typeof sql !== 'string') {
    return { valid: false, reason: 'SQL must be a string.', normalized: '' };
  }

  const stripped = stripSqlComments(sql).trim();
  if (!stripped) {
    return { valid: false, reason: 'SQL cannot be empty.', normalized: '' };
  }

  // Allow a single trailing semicolon only by stripping it; reject any internal semicolon
  const withoutTrailingSemi = stripped.replace(/;\s*$/, '').trim();
  const masked = maskStringLiterals(withoutTrailingSemi);

  if (masked.includes(';')) {
    return { valid: false, reason: 'Multiple SQL statements (semicolons) are blocked.', normalized: '' };
  }

  if (mode === 'query') {
    if (!/^(SELECT|WITH)\b/i.test(masked)) {
      return {
        valid: false,
        reason: 'Only read-only SELECT or WITH CTE queries are permitted.',
        normalized: '',
      };
    }
  }

  for (const kw of FORBIDDEN_KEYWORDS) {
    const re = new RegExp(`\\b${kw}\\b`, 'i');
    // Note: allow `REPLACE(...)` string function? Actually block bare `REPLACE` only if followed by TABLE/INTO/VIEW or as DDL.
    // Wait: user plan explicitly requires blocking REPLACE keyword via word-boundary regex.
    if (re.test(masked)) {
      return {
        valid: false,
        reason: `Forbidden SQL keyword detected: ${kw}`,
        normalized: '',
      };
    }
  }

  for (const fn of FORBIDDEN_FUNCTIONS) {
    const re = new RegExp(`\\b${fn}\\b`, 'i');
    if (re.test(masked)) {
      return {
        valid: false,
        reason: `External file/network function blocked: ${fn}`,
        normalized: '',
      };
    }
  }

  if (/\b(https?|ftp|file|s3):\/\//i.test(stripped)) {
    // Allow literal string comparisons like WHERE url LIKE 'https://%'? Wait: check if inside table function already blocked.
    // Only reject bare unquoted URLs or FROM 'https://...'
    if (/\bFROM\s+'?(https?|ftp|file|s3):\/\//i.test(withoutTrailingSemi)) {
      return {
        valid: false,
        reason: 'Reading directly from external URLs inside SQL is blocked.',
        normalized: '',
      };
    }
  }

  return {
    valid: true,
    normalized: withoutTrailingSemi,
  };
}
