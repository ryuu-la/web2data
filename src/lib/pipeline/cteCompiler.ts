import type {
  ColumnConfig,
  CompiledPipeline,
  PipelineToggles,
  TransformStep,
} from '@/types/dataset';
import { validateReadOnlySQL } from '@/lib/pipeline/sqlGuard';

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function quoteSqlString(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

function castExpressionForColumn(col: ColumnConfig): string {
  const src = quoteIdent(col.sourceName);
  switch (col.targetType) {
    case 'NUMBER':
    case 'CURRENCY': {
      const upperType = col.duckdbType.toUpperCase();
      if (/(INT|DOUBLE|FLOAT|DECIMAL|NUMERIC|BIGINT|SMALLINT|TINYINT|HUGEINT|REAL)/.test(upperType)) {
        return `TRY_CAST(${src} AS DOUBLE)`;
      }
      return `TRY_CAST(NULLIF(regexp_replace(CAST(${src} AS VARCHAR), '[^0-9.-]', '', 'g'), '') AS DOUBLE)`;
    }
    case 'DATE':
      return `TRY_CAST(${src} AS DATE)`;
    case 'TEXT':
    case 'URL':
    case 'IMAGE':
    default:
      return `CAST(${src} AS VARCHAR)`;
  }
}

function isStringLikeTarget(col: ColumnConfig): boolean {
  return col.targetType === 'TEXT' || col.targetType === 'URL' || col.targetType === 'IMAGE';
}

export function selectActiveColumns(
  columns: ColumnConfig[],
  toggles: PipelineToggles
): ColumnConfig[] {
  let active = columns.filter((col) => col.included);

  if (!toggles.keepImages) {
    active = active.filter((col) => col.targetType !== 'IMAGE' && col.role !== 'image');
  }

  if (toggles.imageLabelMode) {
    const imgCols = active.filter((c) => c.targetType === 'IMAGE' || c.role === 'image');
    const lblCols = active.filter(
      (c) =>
        (c.role === 'label' || /^(label|class|tag|category)$/i.test(c.outputName)) &&
        !imgCols.includes(c)
    );
    const rest = active.filter((c) => !imgCols.includes(c) && !lblCols.includes(c));
    active = [...imgCols, ...lblCols, ...rest];
  }

  return active;
}

export function compilePipelineSQL(params: {
  columns: ColumnConfig[];
  toggles: PipelineToggles;
  aiSteps: TransformStep[];
  sourceTable?: string;
  includedVariables?: string[] | null;
}): CompiledPipeline {
  const sourceTable = params.sourceTable ?? 'raw_source';
  const activeColumns = selectActiveColumns(params.columns, params.toggles);
  const skippedSteps: Array<{ id: string; reason: string }> = [];

  if (activeColumns.length === 0) {
    const fallback = `SELECT * FROM ${quoteIdent(sourceTable)}`;
    return {
      fullSql: fallback,
      previewSql: `${fallback} LIMIT 100`,
      countSql: `SELECT COUNT(*)::BIGINT AS total FROM (${fallback}) AS _cnt`,
      activeColumns: [],
      skippedSteps,
    };
  }

  const ctes: string[] = [];

  // Layer 1: Schema Projection & Safe Type Casting
  const schemaSelects = activeColumns.map(
    (col) => `    ${castExpressionForColumn(col)} AS ${quoteIdent(col.outputName)}`
  );
  ctes.push(
    `step_schema AS (\n  SELECT\n${schemaSelects.join(',\n')}\n  FROM ${quoteIdent(sourceTable)}\n)`
  );

  let currentRef = 'step_schema';

  // Layer 1.5: Scanned Variable Filter (for multi-row attribute/spec extraction)
  const varCol = activeColumns.find((c) => c.outputName.toLowerCase() === 'variable');
  if (params.includedVariables != null && varCol) {
    const varIdent = quoteIdent(varCol.outputName);
    const whereExpr =
      params.includedVariables.length === 0
        ? '1 = 0'
        : `${varIdent} IN (${params.includedVariables.map(quoteSqlString).join(', ')})`;
    ctes.push(
      `step_variables AS (\n  SELECT * FROM ${currentRef}\n  WHERE ${whereExpr}\n)`
    );
    currentRef = 'step_variables';
  }

  // Layer 2: Deterministic Clean & Null Handling
  const needsClean = params.toggles.autoClean || params.toggles.nullHandling !== 'keep';
  if (needsClean) {
    const fillVal = params.toggles.nullFillValue ?? 'N/A';
    const cleanSelects = activeColumns.map((col) => {
      const id = quoteIdent(col.outputName);
      let expr = id;
      if (params.toggles.autoClean && isStringLikeTarget(col)) {
        expr = `NULLIF(TRIM(${expr}), '')`;
      }
      if (params.toggles.nullHandling === 'fill_default') {
        if (isStringLikeTarget(col)) {
          expr = `COALESCE(${expr}, ${quoteSqlString(fillVal)})`;
        } else if (col.targetType === 'NUMBER' || col.targetType === 'CURRENCY') {
          const numFill = Number(fillVal);
          expr = `COALESCE(${expr}, ${Number.isFinite(numFill) ? numFill : 0})`;
        }
      }
      return `    ${expr} AS ${id}`;
    });

    const whereClauses: string[] = [];
    if (params.toggles.autoClean) {
      const nonEmptyChecks = activeColumns.map(
        (col) => `TRIM(COALESCE(CAST(${quoteIdent(col.outputName)} AS VARCHAR), '')) <> ''`
      );
      if (nonEmptyChecks.length > 0) {
        whereClauses.push(`(${nonEmptyChecks.join(' OR ')})`);
      }
    }

    if (params.toggles.nullHandling === 'drop_required') {
      const requiredCols = activeColumns.slice(0, Math.min(activeColumns.length, 3));
      const reqChecks = requiredCols.map((col) => {
        const id = quoteIdent(col.outputName);
        if (isStringLikeTarget(col)) {
          return `(${id} IS NOT NULL AND TRIM(${id}) <> '')`;
        }
        return `${id} IS NOT NULL`;
      });
      whereClauses.push(...reqChecks);
    }

    const distinctKw = params.toggles.autoClean ? 'DISTINCT ' : '';
    const whereSql = whereClauses.length > 0 ? `\n  WHERE ${whereClauses.join('\n    AND ')}` : '';
    ctes.push(
      `step_clean AS (\n  SELECT ${distinctKw}\n${cleanSelects.join(',\n')}\n  FROM ${currentRef}${whereSql}\n)`
    );
    currentRef = 'step_clean';
  }

  // Layer 3: Ordered AI-Compiled Transform Steps
  let stepIdx = 0;
  for (const step of params.aiSteps) {
    if (!step.enabled) continue;
    const guard = validateReadOnlySQL(step.sql, step.mode);
    if (!guard.valid) {
      skippedSteps.push({ id: step.id, reason: guard.reason ?? 'Failed SQL guard.' });
      continue;
    }

    stepIdx += 1;
    const cteName = `step_ai_${stepIdx}`;

    if (step.mode === 'filter') {
      ctes.push(`${cteName} AS (\n  SELECT * FROM ${currentRef}\n  WHERE (${guard.normalized})\n)`);
    } else {
      let querySql = guard.normalized;
      if (/\{\{\s*table\s*\}\}/i.test(querySql)) {
        querySql = querySql.replace(/\{\{\s*table\s*\}\}/gi, currentRef);
      } else if (/\binput_table\b/i.test(querySql)) {
        querySql = querySql.replace(/\binput_table\b/gi, currentRef);
      } else {
        skippedSteps.push({
          id: step.id,
          reason: 'Query must reference input_table or {{table}}.',
        });
        stepIdx -= 1;
        continue;
      }
      ctes.push(`${cteName} AS (\n  ${querySql}\n)`);
    }
    currentRef = cteName;
  }

  const fullSql = `WITH\n${ctes.join(',\n')}\nSELECT * FROM ${currentRef}`;
  const previewSql = `WITH\n${ctes.join(',\n')}\nSELECT * FROM ${currentRef}\nLIMIT 100`;
  const countSql = `WITH\n${ctes.join(',\n')}\nSELECT COUNT(*)::BIGINT AS total FROM ${currentRef}`;

  return {
    fullSql,
    previewSql,
    countSql,
    activeColumns,
    skippedSteps,
  };
}
