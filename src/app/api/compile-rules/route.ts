import { NextResponse } from 'next/server';
import { generateObject } from 'ai';
import { z } from 'zod';
import { getRuleCompilerModel } from '@/lib/ai/provider';
import {
  heuristicFilenameRegex,
  heuristicSqlFromPrompt,
  heuristicTextRegex,
} from '@/lib/ai/heuristics';
import { heuristicFilterVariablesByInstruction } from '@/lib/scraper/pageScanner';
import { validateReadOnlySQL } from '@/lib/pipeline/sqlGuard';
import { checkRateLimit } from '@/lib/server/rateLimit';
import { inferColumnType, sanitizeIdentifier } from '@/lib/utils';

export const runtime = 'nodejs';

const ColumnSchema = z.object({
  name: z.string().max(128),
  duckdbType: z.string().max(64),
  targetType: z.enum(['TEXT', 'NUMBER', 'CURRENCY', 'DATE', 'URL', 'IMAGE']),
});

const RequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('suggest-columns'),
    columns: z.array(ColumnSchema).min(1).max(200),
    sampleRows: z.array(z.record(z.unknown())).max(5).default([]),
  }),
  z.object({
    action: z.literal('nl-transform'),
    prompt: z.string().min(1).max(1000),
    columns: z.array(ColumnSchema).min(1).max(200),
    sampleRows: z.array(z.record(z.unknown())).max(5).default([]),
    repair: z.boolean().optional(),
    failedSql: z.string().max(4000).optional(),
    duckdbError: z.string().max(2000).optional(),
  }),
  z.object({
    action: z.literal('text-regex'),
    lines: z.array(z.string().max(500)).min(1).max(5),
    hint: z.string().max(300).optional(),
  }),
  z.object({
    action: z.literal('filename-regex'),
    filenames: z.array(z.string().max(200)).min(1).max(5),
  }),
  z.object({
    action: z.literal('curate-variables'),
    variables: z
      .array(
        z.object({
          name: z.string().max(128),
          section: z.string().max(80),
          sampleValue: z.string().max(160),
        })
      )
      .min(1)
      .max(80),
    instruction: z.string().min(1).max(400),
  }),
]);

export async function POST(req: Request) {
  const rl = checkRateLimit(req, 'compile-rules', 30, 60_000);
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Please wait before compiling more rules.' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = RequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation failed.', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const payload = parsed.data;
  const { model, provider } = getRuleCompilerModel();

  try {
    if (payload.action === 'suggest-columns') {
      if (!model) {
        const suggestions = payload.columns.map((c) => {
          const inferred = inferColumnType(c.name, c.duckdbType);
          return {
            sourceName: c.name,
            outputName: sanitizeIdentifier(c.name, c.name),
            targetType: inferred.targetType,
            role: inferred.role,
            included: true,
          };
        });
        return NextResponse.json({ provider: 'heuristic', suggestions });
      }

      const out = await generateObject({
        model,
        schema: z.object({
          suggestions: z.array(
            z.object({
              sourceName: z.string(),
              outputName: z.string(),
              targetType: z.enum(['TEXT', 'NUMBER', 'CURRENCY', 'DATE', 'URL', 'IMAGE']),
              role: z.enum(['default', 'image', 'label']),
              included: z.boolean(),
            })
          ),
        }),
        prompt: [
          'You are a dataset schema compiler. Suggest clean snake_case output column names, semantic target types, and optional roles ("image", "label", or "default").',
          'Do NOT drop useful columns unless they look like pure noise IDs/empty placeholders.',
          `Schema: ${JSON.stringify(payload.columns)}`,
          payload.sampleRows.length > 0
            ? `Masked Sample (<=5 rows): ${JSON.stringify(payload.sampleRows)}`
            : 'No sample rows provided (schema-only privacy mode).',
        ].join('\n\n'),
      });

      return NextResponse.json({
        provider,
        suggestions: out.object.suggestions.map((s) => ({
          ...s,
          outputName: sanitizeIdentifier(s.outputName, s.sourceName),
        })),
      });
    }

    if (payload.action === 'nl-transform') {
      if (!model) {
        const result = heuristicSqlFromPrompt(payload.prompt, payload.columns);
        const guard = validateReadOnlySQL(result.sql, result.mode);
        if (!guard.valid) {
          return NextResponse.json({ error: guard.reason }, { status: 422 });
        }
        return NextResponse.json({
          provider: 'heuristic',
          mode: result.mode,
          sql: guard.normalized,
          description: result.description,
        });
      }

      const repairContext =
        payload.repair && payload.failedSql && payload.duckdbError
          ? `\nPREVIOUS ATTEMPT FAILED:\nFailed SQL: ${payload.failedSql}\nDuckDB Error: ${payload.duckdbError}\nFix the SQL syntax/column names without changing the user's intent.`
          : '';

      const out = await generateObject({
        model,
        schema: z.object({
          mode: z.enum(['filter', 'query']),
          sql: z.string(),
          description: z.string(),
        }),
        prompt: [
          'You are a DuckDB SQL rule compiler. Convert the user request into a SAFE, read-only DuckDB SQL rule.',
          'Rules:',
          '1. For simple row filtering (no sorting/grouping/column splits/limits), return mode="filter" and ONLY the boolean WHERE condition (no "WHERE" keyword).',
          '2. For sorting, splitting columns, aggregations, grouping, computing columns, or limits, return mode="query" and a single SELECT or WITH query reading FROM input_table.',
          '3. NEVER use semicolons, DDL/DML (DROP/DELETE/INSERT/UPDATE/CREATE/ALTER/COPY/PRAGMA), or external readers (read_csv/read_parquet/read_json).',
          '4. Use DuckDB SQL functions (e.g., split_part, regexp_extract, TRY_CAST, LOWER, COALESCE, ROUND). Quote identifiers with double quotes if needed.',
          '5. Keep regex RE2-compatible (no lookaheads/lookbehinds/backreferences).',
          `Available columns: ${JSON.stringify(payload.columns)}`,
          payload.sampleRows.length > 0
            ? `Masked Sample (<=5 rows): ${JSON.stringify(payload.sampleRows)}`
            : 'No data rows provided (schema-only privacy mode).',
          `User instruction: ${payload.prompt}`,
          repairContext,
        ].join('\n'),
      });

      const guard = validateReadOnlySQL(out.object.sql, out.object.mode);
      if (!guard.valid) {
        return NextResponse.json(
          { error: `AI generated disallowed SQL: ${guard.reason}` },
          { status: 422 }
        );
      }

      return NextResponse.json({
        provider,
        mode: out.object.mode,
        sql: guard.normalized,
        description: out.object.description,
      });
    }

    if (payload.action === 'text-regex') {
      if (!model) {
        const res = heuristicTextRegex(payload.lines);
        return NextResponse.json({
          provider: 'heuristic',
          pattern: res.pattern,
          groupNames: res.groupNames,
        });
      }

      const out = await generateObject({
        model,
        schema: z.object({
          pattern: z.string(),
          groupNames: z.array(z.string()).min(1).max(16),
        }),
        prompt: [
          'Generate a SINGLE RE2-compatible regular expression to parse each line into structured columns.',
          'STRICT RULES:',
          '- Must work with Google RE2 / DuckDB regexp_extract(line, pattern, idx).',
          '- NO lookaheads (?=...), NO lookbehinds (?<=...), NO backreferences (\\1).',
          '- NO named groups (?P<name>...); use plain positional capture groups (...).',
          '- Return groupNames in the exact order of the positional capture groups (snake_case).',
          payload.hint ? `User hint: ${payload.hint}` : '',
          `Sample masked lines:\n${payload.lines.join('\n')}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      });

      const groupNames = out.object.groupNames.map((g, i) =>
        sanitizeIdentifier(g, `field_${i + 1}`)
      );

      // Guard against lookarounds if LLM slipped
      if (/\(\?[=!<]/.test(out.object.pattern)) {
        const fallback = heuristicTextRegex(payload.lines);
        return NextResponse.json({
          provider: 'heuristic',
          pattern: fallback.pattern,
          groupNames: fallback.groupNames,
          note: 'AI pattern contained unsupported lookaround; fell back to safe RE2 heuristic.',
        });
      }

      return NextResponse.json({
        provider,
        pattern: out.object.pattern,
        groupNames,
      });
    }

    if (payload.action === 'filename-regex') {
      if (!model) {
        const res = heuristicFilenameRegex(payload.filenames);
        return NextResponse.json({
          provider: 'heuristic',
          pattern: res.pattern,
          description: res.description,
        });
      }

      const out = await generateObject({
        model,
        schema: z.object({
          pattern: z.string(),
          description: z.string(),
        }),
        prompt: [
          'Given up to 5 image filenames, return a simple regex with 1 capture group (...) that extracts the ML class label from each filename.',
          'Avoid lookaheads/lookbehinds.',
          `Filenames: ${JSON.stringify(payload.filenames)}`,
        ].join('\n'),
      });

      return NextResponse.json({
        provider,
        pattern: out.object.pattern,
        description: out.object.description,
      });
    }

    if (payload.action === 'curate-variables') {
      if (!model) {
        const decisions = heuristicFilterVariablesByInstruction(
          payload.variables,
          payload.instruction
        );
        return NextResponse.json({ provider: 'heuristic', decisions });
      }

      const out = await generateObject({
        model,
        schema: z.object({
          decisions: z.array(
            z.object({
              name: z.string(),
              keep: z.boolean(),
              importance: z.enum(['high', 'medium', 'low']),
              reason: z.string(),
            })
          ),
        }),
        prompt: [
          'You are filtering extracted webpage variables according to the user goal.',
          'For every variable in the input list, decide keep=true (retain) or keep=false (remove), importance ("high", "medium", or "low"), and a brief 1-clause reason.',
          `User goal: ${payload.instruction}`,
          `Variables: ${JSON.stringify(payload.variables)}`,
        ].join('\n\n'),
      });

      return NextResponse.json({
        provider,
        decisions: out.object.decisions.map((d) => ({
          ...d,
          reason: d.reason.slice(0, 120),
        })),
      });
    }

    return NextResponse.json({ error: 'Unsupported action.' }, { status: 400 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Rule compiler error.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
