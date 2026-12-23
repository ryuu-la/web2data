'use client';

import * as duckdb from '@duckdb/duckdb-wasm';
import type { ColumnConfig } from '@/types/dataset';
import { inferColumnType, makeId, sanitizeIdentifier } from '@/lib/utils';
import { quoteIdent, quoteSqlString } from '@/lib/pipeline/cteCompiler';

const MANUAL_BUNDLES: duckdb.DuckDBBundles = {
  mvp: {
    mainModule: '/duckdb/duckdb-mvp.wasm',
    mainWorker: '/duckdb/duckdb-browser-mvp.worker.js',
  },
  eh: {
    mainModule: '/duckdb/duckdb-eh.wasm',
    mainWorker: '/duckdb/duckdb-browser-eh.worker.js',
  },
};

let dbPromise: Promise<duckdb.AsyncDuckDB> | null = null;
let connPromise: Promise<duckdb.AsyncDuckDBConnection> | null = null;

export async function getDuckDB(): Promise<duckdb.AsyncDuckDB> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const bundle = await duckdb.selectBundle(MANUAL_BUNDLES);
      if (!bundle.mainWorker) {
        throw new Error('DuckDB-WASM worker bundle could not be selected.');
      }
      const worker = new Worker(bundle.mainWorker);
      const logger = new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING);
      const db = new duckdb.AsyncDuckDB(logger, worker);
      await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
      return db;
    })();
  }
  return dbPromise;
}

export async function getDuckDBConnection(): Promise<duckdb.AsyncDuckDBConnection> {
  if (!connPromise) {
    connPromise = (async () => {
      const db = await getDuckDB();
      return db.connect();
    })();
  }
  return connPromise;
}

function normalizeArrowValue(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val === 'bigint') {
    if (val >= BigInt(Number.MIN_SAFE_INTEGER) && val <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(val);
    }
    return val.toString();
  }
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  }
  if (val instanceof Uint8Array || ArrayBuffer.isView(val)) {
    return Array.from(val as Uint8Array).slice(0, 16).join(',');
  }
  if (typeof val === 'object') {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return val;
}

export function arrowToPlainRows(table: {
  schema: { fields: Array<{ name: string; type: unknown }> };
  numRows: number;
  getChildAt: (idx: number) => { get: (rowIdx: number) => unknown } | null;
}): { rows: Record<string, unknown>[]; fieldNames: string[]; fieldTypes: Record<string, string> } {
  const fields = table.schema.fields;
  const fieldNames = fields.map((f) => f.name);
  const fieldTypes: Record<string, string> = {};
  for (const f of fields) {
    fieldTypes[f.name] = String(f.type ?? 'VARCHAR');
  }

  const columns = fields.map((_, idx) => table.getChildAt(idx));
  const rows: Record<string, unknown>[] = new Array(table.numRows);

  for (let r = 0; r < table.numRows; r += 1) {
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < fieldNames.length; c += 1) {
      const colVec = columns[c];
      const raw = colVec ? colVec.get(r) : null;
      const typeStr = fieldTypes[fieldNames[c]].toUpperCase();
      if (typeof raw === 'number' && typeStr.includes('DATE')) {
        // DuckDB Arrow Date32 is epoch days or milliseconds depending on unit
        const ms = Math.abs(raw) < 1_000_000 ? raw * 86_400_000 : raw;
        const d = new Date(ms);
        obj[fieldNames[c]] = Number.isNaN(d.getTime()) ? raw : d.toISOString().slice(0, 10);
      } else {
        obj[fieldNames[c]] = normalizeArrowValue(raw);
      }
    }
    rows[r] = obj;
  }

  return { rows, fieldNames, fieldTypes };
}

export interface LoadResult {
  columns: ColumnConfig[];
  rawRowCount: number;
  loadMs: number;
}

async function describeTable(
  conn: duckdb.AsyncDuckDBConnection,
  tableName = 'raw_source'
): Promise<{ columns: ColumnConfig[]; rawRowCount: number }> {
  const desc = await conn.query(`DESCRIBE ${quoteIdent(tableName)}`);
  const { rows: descRows } = arrowToPlainRows(desc);

  const columns: ColumnConfig[] = descRows.map((row) => {
    const sourceName = String(row.column_name ?? 'col');
    const duckdbType = String(row.column_type ?? 'VARCHAR');
    const inferred = inferColumnType(sourceName, duckdbType);
    return {
      id: makeId('col'),
      sourceName,
      outputName: sanitizeIdentifier(sourceName, sourceName),
      duckdbType,
      targetType: inferred.targetType,
      included: true,
      role: inferred.role,
    };
  });

  // Ensure unique outputName across columns
  const seen = new Map<string, number>();
  for (const col of columns) {
    const count = seen.get(col.outputName) ?? 0;
    seen.set(col.outputName, count + 1);
    if (count > 0) {
      col.outputName = `${col.outputName}_${count + 1}`;
    }
  }

  const cntTable = await conn.query(`SELECT COUNT(*)::BIGINT AS total FROM ${quoteIdent(tableName)}`);
  const { rows: cntRows } = arrowToPlainRows(cntTable);
  const rawRowCount = Number(cntRows[0]?.total ?? 0);

  return { columns, rawRowCount };
}

let activeRegisteredFiles: string[] = [];

async function cleanupRegisteredFile(db: duckdb.AsyncDuckDB, filename: string) {
  try {
    await db.dropFile(filename);
  } catch {
    // ignore if absent
  }
}

export async function loadUploadedFile(file: File): Promise<LoadResult> {
  const start = performance.now();
  const db = await getDuckDB();
  const conn = await getDuckDBConnection();

  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const safeName = `upload_${Date.now()}_${sanitizeIdentifier(file.name.replace(/\.[^.]+$/, ''), 'data')}.${ext || 'csv'}`;

  // Clean up previous registered handles to free virtual descriptors
  for (const prev of activeRegisteredFiles) {
    await cleanupRegisteredFile(db, prev);
  }
  activeRegisteredFiles = [safeName];

  // Stream directly from disk via BROWSER_FILEREADER (avoids cloning huge files into JS heap!)
  await db.registerFileHandle(safeName, file, duckdb.DuckDBDataProtocol.BROWSER_FILEREADER, true);

  let readExpr = '';
  if (ext === 'parquet') {
    readExpr = `read_parquet(${quoteSqlString(safeName)})`;
  } else if (ext === 'json' || ext === 'jsonl' || ext === 'ndjson') {
    readExpr = `read_json_auto(${quoteSqlString(safeName)}, ignore_errors=true)`;
  } else if (ext === 'tsv') {
    readExpr = `read_csv_auto(${quoteSqlString(safeName)}, delim='\\t', header=true, ignore_errors=true, sample_size=20480)`;
  } else {
    readExpr = `read_csv_auto(${quoteSqlString(safeName)}, ignore_errors=true, sample_size=20480)`;
  }

  await conn.query(`CREATE OR REPLACE TABLE raw_source AS SELECT * FROM ${readExpr}`);
  const meta = await describeTable(conn, 'raw_source');

  return {
    ...meta,
    loadMs: performance.now() - start,
  };
}

export async function loadRawTextCsv(rawText: string, delim?: string): Promise<LoadResult> {
  const start = performance.now();
  const db = await getDuckDB();
  const conn = await getDuckDBConnection();

  const safeName = `rawtext_${Date.now()}.csv`;
  await db.registerFileText(safeName, rawText);

  try {
    const delimClause = delim ? `, delim=${quoteSqlString(delim)}` : '';
    await conn.query(
      `CREATE OR REPLACE TABLE raw_source AS SELECT * FROM read_csv_auto(${quoteSqlString(safeName)}, ignore_errors=true, sample_size=20480${delimClause})`
    );
  } finally {
    await cleanupRegisteredFile(db, safeName);
  }

  const meta = await describeTable(conn, 'raw_source');
  return {
    ...meta,
    loadMs: performance.now() - start,
  };
}

export async function loadRawTextWithRegex(
  rawText: string,
  pattern: string,
  groupNames: string[]
): Promise<LoadResult> {
  const start = performance.now();
  const db = await getDuckDB();
  const conn = await getDuckDBConnection();

  const safeName = `rawlines_${Date.now()}.txt`;
  await db.registerFileText(safeName, rawText);

  try {
    await conn.query(
      `CREATE OR REPLACE TEMP TABLE _raw_lines AS SELECT column0 AS line FROM read_csv(${quoteSqlString(safeName)}, header=false, delim='\\0', quote='', escape='', auto_detect=false, columns={'column0': 'VARCHAR'}) WHERE TRIM(COALESCE(column0, '')) <> ''`
    );
  } catch {
    // Fallback splitting in JS into JSON rows if exotic null-delim reading fails on some builds
    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    await cleanupRegisteredFile(db, safeName);
    const jsonName = `rawlines_${Date.now()}.json`;
    await db.registerFileText(jsonName, JSON.stringify(lines.map((line) => ({ line }))));
    try {
      await conn.query(
        `CREATE OR REPLACE TEMP TABLE _raw_lines AS SELECT line FROM read_json_auto(${quoteSqlString(jsonName)})`
      );
    } finally {
      await cleanupRegisteredFile(db, jsonName);
    }
  } finally {
    await cleanupRegisteredFile(db, safeName);
  }

  const safeGroups =
    groupNames.length > 0
      ? groupNames.map((g, i) => sanitizeIdentifier(g, `field_${i + 1}`))
      : ['match_1'];

  // Ensure unique names
  const seen = new Map<string, number>();
  const uniqueGroups = safeGroups.map((g) => {
    const c = seen.get(g) ?? 0;
    seen.set(g, c + 1);
    return c > 0 ? `${g}_${c + 1}` : g;
  });

  const selects = uniqueGroups.map(
    (name, idx) =>
      `NULLIF(regexp_extract(line, ${quoteSqlString(pattern)}, ${idx + 1}), '') AS ${quoteIdent(name)}`
  );

  await conn.query(
    `CREATE OR REPLACE TABLE raw_source AS SELECT\n${selects.join(',\n')},\nline AS raw_line\nFROM _raw_lines`
  );
  await conn.query(`DROP TABLE IF EXISTS _raw_lines`);

  const meta = await describeTable(conn, 'raw_source');
  return {
    ...meta,
    loadMs: performance.now() - start,
  };
}

export async function loadJsonRows(rows: Record<string, unknown>[]): Promise<LoadResult> {
  const start = performance.now();
  const db = await getDuckDB();
  const conn = await getDuckDBConnection();

  if (rows.length === 0) {
    throw new Error('No rows to load into DuckDB.');
  }

  // Normalize keys across all objects so schema is complete
  const keySet = new Set<string>();
  for (const r of rows) {
    for (const k of Object.keys(r)) keySet.add(k);
  }
  const allKeys = Array.from(keySet);
  const normalized = rows.map((r) => {
    const obj: Record<string, unknown> = {};
    for (const k of allKeys) {
      obj[k] = r[k] === undefined ? null : r[k];
    }
    return obj;
  });

  const safeName = `jsonrows_${Date.now()}.json`;
  await db.registerFileText(safeName, JSON.stringify(normalized));

  try {
    await conn.query(
      `CREATE OR REPLACE TABLE raw_source AS SELECT * FROM read_json_auto(${quoteSqlString(safeName)}, ignore_errors=true)`
    );
  } finally {
    await cleanupRegisteredFile(db, safeName);
  }

  const meta = await describeTable(conn, 'raw_source');
  return {
    ...meta,
    loadMs: performance.now() - start,
  };
}

export async function generateMillionRowBenchmark(): Promise<LoadResult> {
  const start = performance.now();
  const conn = await getDuckDBConnection();

  await conn.query(`
    CREATE OR REPLACE TABLE raw_source AS
    SELECT
      i AS order_id,
      CASE (i % 6)
        WHEN 0 THEN 'Electronics'
        WHEN 1 THEN 'Home & Kitchen'
        WHEN 2 THEN 'Fitness'
        WHEN 3 THEN 'Books'
        WHEN 4 THEN 'Apparel'
        ELSE 'Outdoors'
      END AS category,
      CASE (i % 8)
        WHEN 0 THEN 'Pro Wireless Earbuds'
        WHEN 1 THEN 'Ceramic Pour-Over Kit'
        WHEN 2 THEN 'Carbon Jump Rope'
        WHEN 3 THEN 'Systems Design Handbook'
        WHEN 4 THEN 'Merino Trail Hoodie'
        WHEN 5 THEN 'Insulated Titanium Flask'
        WHEN 6 THEN 'Mechanical Desk Keypad'
        ELSE 'Compact Solar Lantern'
      END || ' #' || CAST((i % 250) + 1 AS VARCHAR) AS product_name,
      CASE WHEN (i % 29) = 0 THEN NULL
           ELSE ROUND(12.0 + ((i * 37) % 1450) + ((i * 13) % 99) / 100.0, 2)
      END AS price_usd,
      CASE WHEN (i % 23) = 0 THEN NULL
           ELSE ROUND(2.6 + ((i * 17) % 25) / 10.0, 1)
      END AS rating,
      CASE (i % 5)
        WHEN 0 THEN 'US'
        WHEN 1 THEN 'IN'
        WHEN 2 THEN 'GB'
        WHEN 3 THEN 'DE'
        ELSE 'JP'
      END AS country,
      (DATE '2024-01-01' + CAST((i % 730) AS INTEGER)) AS order_date,
      CASE WHEN (i % 31) = 0 THEN NULL
           ELSE 'https://picsum.photos/seed/r2d' || CAST((i % 120) AS VARCHAR) || '/120/120'
      END AS image_url
    FROM generate_series(1, 1000000) AS t(i)
  `);

  const meta = await describeTable(conn, 'raw_source');
  return {
    ...meta,
    loadMs: performance.now() - start,
  };
}

export async function getSampleRows(limit = 5, tableName = 'raw_source'): Promise<Record<string, unknown>[]> {
  const conn = await getDuckDBConnection();
  const safeLimit = Math.min(Math.max(1, limit), 5);
  const res = await conn.query(`SELECT * FROM ${quoteIdent(tableName)} LIMIT ${safeLimit}`);
  return arrowToPlainRows(res).rows;
}

export interface PipelineExecutionResult {
  rows: Record<string, unknown>[];
  fieldNames: string[];
  fieldTypes: Record<string, string>;
  outputRowCount: number;
  executionMs: number;
  cleanPct: number;
}

export async function executePipeline(params: {
  previewSql: string;
  countSql: string;
}): Promise<PipelineExecutionResult> {
  const start = performance.now();
  const conn = await getDuckDBConnection();

  const [previewTable, countTable] = await Promise.all([
    conn.query(params.previewSql),
    conn.query(params.countSql),
  ]);

  const { rows, fieldNames, fieldTypes } = arrowToPlainRows(previewTable);
  const { rows: cntRows } = arrowToPlainRows(countTable);
  const outputRowCount = Number(cntRows[0]?.total ?? rows.length);

  // Estimate clean % from preview sample (non-null cells ratio)
  let totalCells = 0;
  let nonNullCells = 0;
  for (const r of rows) {
    for (const k of fieldNames) {
      totalCells += 1;
      const v = r[k];
      if (v !== null && v !== undefined && String(v).trim() !== '') {
        nonNullCells += 1;
      }
    }
  }
  const cleanPct = totalCells > 0 ? Math.round((nonNullCells / totalCells) * 1000) / 10 : 100;

  return {
    rows,
    fieldNames,
    fieldTypes,
    outputRowCount,
    executionMs: performance.now() - start,
    cleanPct,
  };
}

export async function queryAllRowsForExport(
  fullSql: string,
  maxRows = 50000
): Promise<{ rows: Record<string, unknown>[]; fieldNames: string[]; fieldTypes: Record<string, string> }> {
  const conn = await getDuckDBConnection();
  const res = await conn.query(`SELECT * FROM (${fullSql}) AS _exp LIMIT ${Math.max(1, maxRows)}`);
  return arrowToPlainRows(res);
}

export async function getDistinctColumnValues(
  fullSql: string,
  columnName: string,
  limit = 10000
): Promise<Record<string, unknown>[]> {
  const conn = await getDuckDBConnection();
  const res = await conn.query(
    `SELECT * FROM (${fullSql}) AS _sub WHERE ${quoteIdent(columnName)} IS NOT NULL LIMIT ${limit}`
  );
  return arrowToPlainRows(res).rows;
}

export interface ColumnProfile {
  columnName: string;
  columnType: string;
  min: string | null;
  max: string | null;
  approxUnique: number;
  avg: string | null;
  std: string | null;
  q50: string | null;
  count: number;
  nullPercentage: number;
}

function formatProfileStat(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || s.toLowerCase() === 'null' || s.toLowerCase() === 'nan') return null;
  const num = Number(s);
  if (Number.isFinite(num) && /^-?\d+\.\d{3,}$/.test(s)) {
    return num.toFixed(2);
  }
  return s;
}

export async function profilePipeline(
  fullSql: string
): Promise<{ profiles: ColumnProfile[]; profileMs: number }> {
  const start = performance.now();
  const conn = await getDuckDBConnection();
  const res = await conn.query(`
    SELECT
      column_name,
      column_type,
      CAST(min AS VARCHAR) AS min,
      CAST(max AS VARCHAR) AS max,
      TRY_CAST(approx_unique AS BIGINT) AS approx_unique,
      CAST(avg AS VARCHAR) AS avg,
      CAST(std AS VARCHAR) AS std,
      CAST(q50 AS VARCHAR) AS q50,
      TRY_CAST(count AS BIGINT) AS count,
      TRY_CAST(REPLACE(CAST(null_percentage AS VARCHAR), '%', '') AS DOUBLE) AS null_percentage
    FROM (SUMMARIZE SELECT * FROM (${fullSql}) AS _prof)
  `);
  const { rows } = arrowToPlainRows(res);

  const profiles: ColumnProfile[] = rows.map((row) => {
    const rawNullPct = parseFloat(String(row.null_percentage ?? '0').replace('%', ''));
    const nullPercentage = Number.isFinite(rawNullPct)
      ? Math.min(100, Math.max(0, Math.round(rawNullPct * 10) / 10))
      : 0;
    const rawUnique = Number(row.approx_unique ?? 0);
    const rawCount = Number(row.count ?? 0);

    return {
      columnName: String(row.column_name ?? 'col'),
      columnType: String(row.column_type ?? 'VARCHAR'),
      min: formatProfileStat(row.min),
      max: formatProfileStat(row.max),
      approxUnique: Number.isFinite(rawUnique) ? rawUnique : 0,
      avg: formatProfileStat(row.avg),
      std: formatProfileStat(row.std),
      q50: formatProfileStat(row.q50),
      count: Number.isFinite(rawCount) ? rawCount : 0,
      nullPercentage,
    };
  });

  return {
    profiles,
    profileMs: Math.round((performance.now() - start) * 10) / 10,
  };
}

export async function updateRawSourceLabel(
  filename: string,
  nextLabel: string
): Promise<boolean> {
  const trimmedFile = filename.trim();
  const trimmedLabel = nextLabel.trim();
  if (!trimmedFile || !trimmedLabel) return false;

  const conn = await getDuckDBConnection();
  const desc = await conn.query(`DESCRIBE raw_source`);
  const { rows } = arrowToPlainRows(desc);
  const colNames = rows.map((r) => String(r.column_name ?? ''));

  const fileCol = colNames.find((c) => /^(image_file|filename)$/i.test(c));
  const labelCol = colNames.find((c) => /^(label|class|tag)$/i.test(c));
  if (!fileCol || !labelCol) return false;

  await conn.query(
    `UPDATE raw_source SET ${quoteIdent(labelCol)} = ${quoteSqlString(trimmedLabel)} WHERE ${quoteIdent(fileCol)} = ${quoteSqlString(trimmedFile)}`
  );
  return true;
}
