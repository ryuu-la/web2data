import fs from 'node:fs';
import path from 'node:path';

const distDir = path.join(process.cwd(), 'node_modules', '@duckdb', 'duckdb-wasm', 'dist');
const outDir = path.join(process.cwd(), 'public', 'duckdb');

const files = [
  'duckdb-mvp.wasm',
  'duckdb-eh.wasm',
  'duckdb-browser-mvp.worker.js',
  'duckdb-browser-eh.worker.js',
];

if (!fs.existsSync(distDir)) {
  console.warn('[copy-duckdb] @duckdb/duckdb-wasm/dist not found yet, skipping copy.');
  process.exit(0);
}

fs.mkdirSync(outDir, { recursive: true });

for (const file of files) {
  const src = path.join(distDir, file);
  const dst = path.join(outDir, file);
  if (!fs.existsSync(src)) {
    throw new Error(`[copy-duckdb] Expected asset not found: ${src}`);
  }
  fs.copyFileSync(src, dst);
}

console.log(`[copy-duckdb] Copied ${files.length} DuckDB-WASM assets to public/duckdb/`);
