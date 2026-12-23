import { z } from 'zod';
import { validateReadOnlySQL } from '@/lib/pipeline/sqlGuard';
import type {
  ColumnConfig,
  DatasetMetrics,
  PipelineToggles,
  QaFormatOptions,
  RegexBlueprint,
  SelectorBlueprint,
  TransformStep,
} from '@/types/dataset';

const RecipeColumnSchema = z.object({
  sourceName: z.string().min(1).max(200),
  outputName: z.string().min(1).max(200),
  targetType: z.enum(['TEXT', 'NUMBER', 'CURRENCY', 'DATE', 'URL', 'IMAGE']),
  included: z.boolean(),
  role: z.enum(['default', 'image', 'label']),
});

const RecipeTogglesSchema = z.object({
  keepImages: z.boolean(),
  imageLabelMode: z.boolean(),
  autoClean: z.boolean(),
  nullHandling: z.enum(['keep', 'drop_required', 'fill_default']),
  nullFillValue: z.string().max(200),
});

const RecipeTransformStepSchema = z.object({
  id: z.string().min(1).max(100),
  prompt: z.string().max(1000),
  description: z.string().max(400),
  mode: z.enum(['filter', 'query']),
  sql: z.string().min(1).max(4000),
  enabled: z.boolean(),
  repaired: z.boolean().optional(),
});

const SelectorBlueprintSchema = z.object({
  mode: z.enum(['list', 'detail']).optional(),
  rowSelector: z.string().max(400),
  source: z.enum(['ai', 'json-ld', 'heuristic', 'detail']),
  columns: z
    .array(
      z.object({
        name: z.string().min(1).max(128),
        selector: z.string().max(400),
        attr: z.string().max(128),
        type: z.enum(['TEXT', 'NUMBER', 'CURRENCY', 'DATE', 'URL', 'IMAGE']),
      })
    )
    .max(100),
});

const RegexBlueprintSchema = z.object({
  pattern: z.string().min(1).max(1000),
  groupNames: z.array(z.string().min(1).max(128)).min(1).max(32),
  source: z.enum(['ai', 'heuristic']),
});

const QaOptionsSchema = z.object({
  pairSeparator: z.string().max(40),
  recordDelimiter: z.string().max(40),
  quoteWrapper: z.enum(['none', 'double', 'triple']),
  questionPrefix: z.string().max(40),
  answerPrefix: z.string().max(40),
  includeImages: z.boolean(),
  minAnswerWords: z.number().int().min(0).max(500),
  maxChunkChars: z.number().int().min(0).max(100000),
  keywordFilter: z.string().max(200),
});

export const PipelineRecipeSchema = z.object({
  version: z.literal(1),
  generatedAt: z.string().min(1).max(64),
  sourceType: z.enum(['file', 'text', 'url', 'images', 'benchmark']).nullable(),
  sourceLabel: z.string().max(500),
  columns: z.array(RecipeColumnSchema).max(300),
  toggles: RecipeTogglesSchema,
  aiSteps: z.array(RecipeTransformStepSchema).max(100),
  compiledSql: z.string().max(50000),
  selectorBlueprint: SelectorBlueprintSchema.nullable(),
  regexBlueprint: RegexBlueprintSchema.nullable(),
  qaOptions: QaOptionsSchema.optional(),
});

export type PipelineRecipeV1 = z.infer<typeof PipelineRecipeSchema>;

export interface BuildRecipeParams {
  sourceType: DatasetMetrics['sourceType'];
  sourceLabel: string;
  columns: ColumnConfig[];
  toggles: PipelineToggles;
  aiSteps: TransformStep[];
  compiledSql: string;
  selectorBlueprint: SelectorBlueprint | null;
  regexBlueprint: RegexBlueprint | null;
  qaOptions?: QaFormatOptions;
}

export function buildPipelineRecipe(params: BuildRecipeParams): string {
  const recipe: PipelineRecipeV1 = {
    version: 1,
    generatedAt: new Date().toISOString(),
    sourceType: params.sourceType,
    sourceLabel: params.sourceLabel,
    columns: params.columns.map((c) => ({
      sourceName: c.sourceName,
      outputName: c.outputName,
      targetType: c.targetType,
      included: c.included,
      role: c.role,
    })),
    toggles: {
      keepImages: params.toggles.keepImages,
      imageLabelMode: params.toggles.imageLabelMode,
      autoClean: params.toggles.autoClean,
      nullHandling: params.toggles.nullHandling,
      nullFillValue: params.toggles.nullFillValue,
    },
    aiSteps: params.aiSteps.map((s) => ({
      id: s.id,
      prompt: s.prompt,
      description: s.description,
      mode: s.mode,
      sql: s.sql,
      enabled: s.enabled,
      ...(s.repaired ? { repaired: true } : {}),
    })),
    compiledSql: params.compiledSql,
    selectorBlueprint: params.selectorBlueprint,
    regexBlueprint: params.regexBlueprint,
    ...(params.qaOptions ? { qaOptions: params.qaOptions } : {}),
  };

  return JSON.stringify(recipe, null, 2);
}

export function parsePipelineRecipe(
  rawJson: string
): { ok: true; recipe: PipelineRecipeV1 } | { ok: false; error: string } {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'Recipe file is not valid JSON.' };
  }

  const parsed = PipelineRecipeSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return { ok: false, error: 'Recipe schema does not match Raw2Dataset v1 format.' };
  }

  const normalizedSteps: TransformStep[] = [];
  for (const step of parsed.data.aiSteps) {
    const check = validateReadOnlySQL(step.sql, step.mode);
    if (!check.valid) {
      return {
        ok: false,
        error: `Rejected unsafe SQL in step "${step.description || step.id}": ${check.reason}`,
      };
    }
    normalizedSteps.push({
      ...step,
      sql: check.normalized,
    });
  }

  return {
    ok: true,
    recipe: {
      ...parsed.data,
      aiSteps: normalizedSteps,
    },
  };
}

function escapePythonTripleQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"""/g, '\\"\\"\\"');
}

export function buildPythonPipelineScript(params: {
  sourceLabel: string;
  compiledSql: string;
  selectorBlueprint?: SelectorBlueprint | null;
  regexBlueprint?: RegexBlueprint | null;
}): string {
  const safeSql = escapePythonTripleQuoted(params.compiledSql.trim());
  const safeSource = (params.sourceLabel || 'input dataset').replace(/"""/g, '');
  const timestamp = new Date().toISOString();

  const lines: string[] = [
    '"""',
    'Raw2Dataset reproducible local pipeline',
    `Generated: ${timestamp}`,
    `Source: ${safeSource}`,
    '',
    'Install:',
    '  pip install duckdb',
    '',
    'Usage:',
    '  python raw2dataset_pipeline.py input.csv output.parquet',
    '  python raw2dataset_pipeline.py input.parquet output.csv',
    '  python raw2dataset_pipeline.py input.jsonl output.jsonl',
    '"""',
    '',
    'import sys',
    'import time',
    'from pathlib import Path',
    '',
    'import duckdb',
    '',
    `PIPELINE_SQL = """\n${safeSql}\n"""`,
    '',
    '',
    'def load_raw_source(con: duckdb.DuckDBPyConnection, input_path: Path) -> None:',
    '    ext = input_path.suffix.lower()',
    "    escaped = str(input_path).replace(\"'\", \"''\")",
    "    if ext == '.parquet':",
    "        reader = f\"read_parquet('{escaped}')\"",
    "    elif ext in ('.json', '.jsonl', '.ndjson'):",
    "        reader = f\"read_json_auto('{escaped}', ignore_errors=true)\"",
    "    elif ext == '.tsv':",
    "        reader = f\"read_csv_auto('{escaped}', delim='\\\\t', header=true, ignore_errors=true)\"",
    '    else:',
    "        reader = f\"read_csv_auto('{escaped}', ignore_errors=true)\"",
    '    con.execute(f"CREATE OR REPLACE TABLE raw_source AS SELECT * FROM {reader}")',
    '',
    '',
    'def export_result(con: duckdb.DuckDBPyConnection, output_path: Path) -> int:',
    '    con.execute(f"CREATE OR REPLACE TABLE _export AS {PIPELINE_SQL}")',
    '    row_count = int(con.execute("SELECT COUNT(*) FROM _export").fetchone()[0])',
    '    ext = output_path.suffix.lower()',
    "    escaped = str(output_path).replace(\"'\", \"''\")",
    "    if ext == '.csv':",
    '        con.execute(f"COPY _export TO \'{escaped}\' (FORMAT CSV, HEADER true)")',
    "    elif ext in ('.jsonl', '.ndjson'):",
    '        con.execute(f"COPY _export TO \'{escaped}\' (FORMAT JSON)")',
    "    elif ext == '.json':",
    '        con.execute(f"COPY _export TO \'{escaped}\' (FORMAT JSON, ARRAY true)")',
    '    else:',
    '        con.execute(f"COPY _export TO \'{escaped}\' (FORMAT PARQUET)")',
    '    return row_count',
    '',
    '',
    'def main() -> None:',
    '    if len(sys.argv) < 2:',
    '        print("Usage: python raw2dataset_pipeline.py <input_file> [output_file]")',
    '        sys.exit(1)',
    '',
    '    input_path = Path(sys.argv[1]).resolve()',
    "    output_path = Path(sys.argv[2] if len(sys.argv) > 2 else 'clean_output.parquet').resolve()",
    '    if not input_path.exists():',
    '        raise FileNotFoundError(f"Input file not found: {input_path}")',
    '',
    '    start = time.perf_counter()',
    '    con = duckdb.connect()',
    '    try:',
    '        load_raw_source(con, input_path)',
    '        rows = export_result(con, output_path)',
    '    finally:',
    '        con.close()',
    '',
    '    elapsed_ms = (time.perf_counter() - start) * 1000',
    '    print(f"Processed {rows:,} rows in {elapsed_ms:.1f} ms -> {output_path}")',
    '',
  ];

  if (params.regexBlueprint) {
    const safeRegexJson = escapePythonTripleQuoted(JSON.stringify(params.regexBlueprint, null, 2));
    lines.push(
      `# Compiled RE2 regex blueprint for raw text parsing`,
      `REGEX_BLUEPRINT_JSON = """\n${safeRegexJson}\n"""`,
      ''
    );
  }

  if (params.selectorBlueprint) {
    const safeBpJson = escapePythonTripleQuoted(JSON.stringify(params.selectorBlueprint, null, 2));
    lines.push(
      '# Optional web extraction helper (pip install requests beautifulsoup4)',
      `SELECTOR_BLUEPRINT_JSON = """\n${safeBpJson}\n"""`,
      '',
      '',
      'def scrape_with_blueprint(url: str) -> list[dict]:',
      '    import json',
      '    import requests',
      '    from bs4 import BeautifulSoup',
      '',
      '    bp = json.loads(SELECTOR_BLUEPRINT_JSON)',
      '    resp = requests.get(url, timeout=20, headers={"User-Agent": "Raw2Dataset/1.0"})',
      '    resp.raise_for_status()',
      '    soup = BeautifulSoup(resp.text, "html.parser")',
      '    items = []',
      '    for node in soup.select(bp["rowSelector"]):',
      '        row = {}',
      '        for col in bp["columns"]:',
      '            target = node.select_one(col["selector"]) if col["selector"] else node',
      '            if not target:',
      '                row[col["name"]] = None',
      '            elif col["attr"] == "text":',
      '                row[col["name"]] = target.get_text(" ", strip=True)',
      '            else:',
      '                row[col["name"]] = target.get(col["attr"])',
      '        items.append(row)',
      '    return items',
      ''
    );
  }

  lines.push("if __name__ == '__main__':", '    main()', '');
  return lines.join('\n');
}
