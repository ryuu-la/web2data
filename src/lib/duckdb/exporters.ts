'use client';

import * as XLSX from 'xlsx';
import { getDuckDB, getDuckDBConnection, queryAllRowsForExport } from '@/lib/duckdb/client';
import { quoteIdent, quoteSqlString } from '@/lib/pipeline/cteCompiler';

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function exportDuckDBFile(
  fullSql: string,
  format: 'csv' | 'parquet' | 'json' | 'jsonl',
  baseName = 'raw2dataset_export'
): Promise<void> {
  const db = await getDuckDB();
  const conn = await getDuckDBConnection();

  const ext = format === 'jsonl' ? 'jsonl' : format;
  const tmpName = `export_${Date.now()}.${ext}`;

  let copyOptions = '';
  let mime = 'application/octet-stream';

  switch (format) {
    case 'csv':
      copyOptions = '(FORMAT CSV, HEADER true)';
      mime = 'text/csv;charset=utf-8';
      break;
    case 'parquet':
      copyOptions = '(FORMAT PARQUET, COMPRESSION ZSTD)';
      mime = 'application/octet-stream';
      break;
    case 'json':
      copyOptions = '(FORMAT JSON, ARRAY true)';
      mime = 'application/json;charset=utf-8';
      break;
    case 'jsonl':
      copyOptions = '(FORMAT JSON, ARRAY false)';
      mime = 'application/x-ndjson;charset=utf-8';
      break;
  }

  try {
    await conn.query(`COPY (${fullSql}) TO ${quoteSqlString(tmpName)} ${copyOptions}`);
    const buffer = await db.copyFileToBuffer(tmpName);
    const bytes = new Uint8Array(buffer);
    triggerDownload(new Blob([bytes], { type: mime }), `${baseName}.${ext}`);
  } finally {
    try {
      await db.dropFile(tmpName);
    } catch {
      // ignore cleanup error
    }
  }
}

export async function exportExcel(
  fullSql: string,
  baseName = 'raw2dataset_export',
  maxRows = 50000
): Promise<{ exportedRows: number; truncated: boolean }> {
  const { rows } = await queryAllRowsForExport(fullSql, maxRows + 1);
  const truncated = rows.length > maxRows;
  const finalRows = truncated ? rows.slice(0, maxRows) : rows;

  const ws = XLSX.utils.json_to_sheet(finalRows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Dataset');
  const wbOut = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });

  triggerDownload(
    new Blob([wbOut], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
    `${baseName}.xlsx`
  );

  return { exportedRows: finalRows.length, truncated };
}

function sqlTypeFromArrow(arrowType: string): string {
  const up = arrowType.toUpperCase();
  if (up.includes('INT')) return 'BIGINT';
  if (up.includes('DOUBLE') || up.includes('FLOAT') || up.includes('DECIMAL')) return 'DOUBLE PRECISION';
  if (up.includes('BOOL')) return 'BOOLEAN';
  if (up.includes('DATE')) return 'DATE';
  return 'TEXT';
}

function formatSqlLiteral(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
  return `'${String(val).replace(/'/g, "''")}'`;
}

export async function exportSqlScript(
  fullSql: string,
  tableName = 'clean_dataset',
  baseName = 'raw2dataset_export',
  maxRows = 50000
): Promise<{ exportedRows: number; truncated: boolean }> {
  const { rows, fieldNames, fieldTypes } = await queryAllRowsForExport(fullSql, maxRows + 1);
  const truncated = rows.length > maxRows;
  const finalRows = truncated ? rows.slice(0, maxRows) : rows;

  const colDefs = fieldNames
    .map((name) => `  ${quoteIdent(name)} ${sqlTypeFromArrow(fieldTypes[name] ?? 'VARCHAR')}`)
    .join(',\n');

  const lines: string[] = [
    `-- Generated locally by Raw2Dataset`,
    `-- Rows included: ${finalRows.length}${truncated ? ` (capped at ${maxRows})` : ''}`,
    `CREATE TABLE IF NOT EXISTS ${quoteIdent(tableName)} (\n${colDefs}\n);`,
    '',
  ];

  const colList = fieldNames.map(quoteIdent).join(', ');
  const batchSize = 100;

  for (let i = 0; i < finalRows.length; i += batchSize) {
    const batch = finalRows.slice(i, i + batchSize);
    const values = batch
      .map((row) => `  (${fieldNames.map((name) => formatSqlLiteral(row[name])).join(', ')})`)
      .join(',\n');
    lines.push(`INSERT INTO ${quoteIdent(tableName)} (${colList}) VALUES\n${values};`);
    lines.push('');
  }

  triggerDownload(
    new Blob([lines.join('\n')], { type: 'application/sql;charset=utf-8' }),
    `${baseName}.sql`
  );

  return { exportedRows: finalRows.length, truncated };
}
