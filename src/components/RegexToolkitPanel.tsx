'use client';

import { useEffect, useState } from 'react';
import { CaretDown, CaretUp, MagicWand, Plus, Table } from '@phosphor-icons/react';
import { useDatasetStore } from '@/store/useDatasetStore';
import {
  buildDuckDbRegexCleanSql,
  buildDuckDbRegexExtractSql,
  extractEntitiesFromText,
  REGEX_CLEAN_PRESETS,
  REGEX_EXTRACT_PRESETS,
} from '@/lib/text/regexToolkit';
import { buildFullRawText } from '@/lib/text/rawFormatter';
import { executePipeline, loadJsonRows } from '@/lib/duckdb/client';
import { compilePipelineSQL } from '@/lib/pipeline/cteCompiler';
import { makeId, sanitizeIdentifier } from '@/lib/utils';

export function RegexToolkitPanel() {
  const columns = useDatasetStore((s) => s.columns);
  const toggles = useDatasetStore((s) => s.toggles);
  const aiSteps = useDatasetStore((s) => s.aiSteps);
  const scannedSections = useDatasetStore((s) => s.scannedSections);
  const activeSectionId = useDatasetStore((s) => s.activeSectionId);
  const scannedVariables = useDatasetStore((s) => s.scannedVariables);
  const fullDocument = useDatasetStore((s) => s.fullDocument);
  const previewRows = useDatasetStore((s) => s.previewRows);
  const rawTextDraft = useDatasetStore((s) => s.rawTextDraft);
  const scrapeEngineMode = useDatasetStore((s) => s.scrapeEngineMode);
  const recommendedRegexPresets = useDatasetStore((s) => s.recommendedRegexPresets);
  const isBusy = useDatasetStore((s) => s.isBusy);

  const addTransformStep = useDatasetStore((s) => s.addTransformStep);
  const setRegexBlueprint = useDatasetStore((s) => s.setRegexBlueprint);
  const setDatasetLoaded = useDatasetStore((s) => s.setDatasetLoaded);
  const clearScannedPage = useDatasetStore((s) => s.clearScannedPage);
  const setPreviewMode = useDatasetStore((s) => s.setPreviewMode);
  const setBusy = useDatasetStore((s) => s.setBusy);
  const setError = useDatasetStore((s) => s.setError);
  const setNotice = useDatasetStore((s) => s.setNotice);

  const [expanded, setExpanded] = useState(false);
  const [targetCol, setTargetCol] = useState('');
  const [customPattern, setCustomPattern] = useState('');
  const [customColName, setCustomColName] = useState('extracted_field');

  // Auto-open when user picks No AI mode
  useEffect(() => {
    if (scrapeEngineMode === 'no-ai') {
      setExpanded(true);
    }
  }, [scrapeEngineMode]);

  const activeColumns = columns.filter((c) => c.included);

  // Pick a sensible default text column when dataset changes
  useEffect(() => {
    if (activeColumns.length === 0) return;
    if (activeColumns.some((c) => c.outputName === targetCol)) return;
    const preferred =
      activeColumns.find((c) => /^(content|description|value|text|title|quote|raw_line)$/i.test(c.outputName)) ??
      activeColumns.find((c) => c.targetType === 'TEXT') ??
      activeColumns[0];
    setTargetCol(preferred.outputName);
  }, [activeColumns, targetCol]);

  if (columns.length === 0 && !fullDocument && !rawTextDraft.trim()) {
    return null;
  }

  const allColNames = activeColumns.map((c) => c.outputName);

  const appendAndTestSqlStep = async (
    label: string,
    sql: string,
    description: string,
    pattern: string,
    groupNames: string[]
  ) => {
    if (activeColumns.length === 0) return;
    setBusy(true, `Running ${label} locally in DuckDB.`);
    setError(null);
    try {
      const step = {
        id: makeId('regex'),
        prompt: label,
        description,
        mode: 'query' as const,
        sql,
        enabled: true,
      };
      const activeSec = scannedSections.find((s) => s.id === activeSectionId);
      const includedVariables =
        activeSec?.kind === 'attributes' && scannedVariables.length > 0
          ? scannedVariables.filter((v) => v.keep).map((v) => v.name)
          : null;
      const compiled = compilePipelineSQL({
        columns,
        toggles,
        aiSteps: [...aiSteps, step],
        includedVariables,
      });
      await executePipeline({
        previewSql: compiled.previewSql,
        countSql: compiled.countSql,
      });
      addTransformStep(step);
      setRegexBlueprint({ pattern, groupNames, source: 'heuristic' });
      setNotice(`Applied "${label}" locally across the dataset (0 AI calls).`);
    } catch (err) {
      setError(err instanceof Error ? `Regex step failed. ${err.message}` : 'Regex step failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleCleanPreset = async (presetId: string) => {
    const preset = REGEX_CLEAN_PRESETS.find((p) => p.id === presetId);
    if (!preset || !targetCol || allColNames.length === 0) return;
    try {
      const built = buildDuckDbRegexCleanSql(allColNames, targetCol, presetId);
      await appendAndTestSqlStep(
        `${preset.label} (${targetCol})`,
        built.sql,
        built.description,
        preset.pattern,
        [targetCol]
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Regex cleaner failed.');
    }
  };

  const handleExtractColumnPreset = async (presetId: string) => {
    const preset = REGEX_EXTRACT_PRESETS.find((p) => p.id === presetId);
    if (!preset || !targetCol) return;
    try {
      const built = buildDuckDbRegexExtractSql(targetCol, preset.pattern, preset.outputColumn);
      await appendAndTestSqlStep(
        `Extract ${preset.label} from ${targetCol}`,
        built.sql,
        built.description,
        preset.pattern,
        [preset.outputColumn]
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Regex extractor failed.');
    }
  };

  const handleExtractMatchesToTable = async (presetId: string) => {
    const preset = REGEX_EXTRACT_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setBusy(true, `Scanning text for ${preset.label.toLowerCase()}.`);
    setError(null);
    try {
      const fullText = buildFullRawText(fullDocument, previewRows, rawTextDraft, true);
      const matches = extractEntitiesFromText(fullText, presetId, 500);
      if (matches.length === 0) {
        setNotice(`No matches found for ${preset.label.toLowerCase()}.`);
        return;
      }
      clearScannedPage();
      const rowsAsRecords = matches.map((m) => ({
        match_index: m.match_index,
        entity_type: m.entity_type,
        match: m.match,
        context: m.context,
      }));
      const res = await loadJsonRows(rowsAsRecords);
      setRegexBlueprint({
        pattern: preset.pattern,
        groupNames: [preset.outputColumn],
        source: 'heuristic',
      });
      setDatasetLoaded({
        columns: res.columns,
        rawRowCount: res.rawRowCount,
        loadMs: res.loadMs,
        sourceType: 'text',
        sourceLabel: `${preset.label} matches`,
      });
      setPreviewMode('table');
      setNotice(`Extracted ${res.rawRowCount} unique matches into the table locally (0 AI calls).`);
    } catch (err) {
      setError(err instanceof Error ? `Entity extraction failed. ${err.message}` : 'Extraction failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleCustomExtract = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customPattern.trim() || !targetCol) return;
    try {
      const outCol = sanitizeIdentifier(customColName, 'extracted_field');
      const built = buildDuckDbRegexExtractSql(targetCol, customPattern.trim(), outCol);
      await appendAndTestSqlStep(
        `Custom regex to ${outCol}`,
        built.sql,
        built.description,
        customPattern.trim(),
        [outCol]
      );
    } catch (err) {
      setError(err instanceof Error ? `Custom regex failed. ${err.message}` : 'Invalid RE2 regex.');
    }
  };

  const recCount = recommendedRegexPresets.length;

  return (
    <section
      aria-label="Advanced regex toolkit"
      className="rounded-2xl border border-[#272727] bg-[#181818]"
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-[#1F1F1F] focus-visible:outline-2 focus-visible:outline-[#3B82F6]"
      >
        <div className="flex flex-wrap items-center gap-2">
          <MagicWand size={16} weight="regular" className="text-white" />
          <span className="title-4 text-white">Advanced regex toolkit</span>
          <span className="caption-5 rounded bg-[#272727] px-2 py-0.5 font-mono text-[#A1A1AA]">
            {REGEX_CLEAN_PRESETS.length + REGEX_EXTRACT_PRESETS.length} built in rules
          </span>
          {recCount > 0 && (
            <span className="caption-5 rounded bg-[#3B82F6]/20 px-2 py-0.5 text-[#93C5FD]">
              {recCount} suggested
            </span>
          )}
        </div>
        {expanded ? (
          <CaretUp size={16} weight="regular" className="text-[#A1A1AA]" />
        ) : (
          <CaretDown size={16} weight="regular" className="text-[#A1A1AA]" />
        )}
      </button>

      {expanded && (
        <>
          <div className="h-px bg-[#272727]" />
          <div className="space-y-4 p-4">
            {/* Target column selector */}
            {activeColumns.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor="regex-target-col" className="caption-5 text-[#A1A1AA]">
                  Target column:
                </label>
                <select
                  id="regex-target-col"
                  value={targetCol}
                  onChange={(e) => setTargetCol(e.target.value)}
                  className="caption-4 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-1 font-mono text-white outline-none focus-visible:border-[#3B82F6]"
                >
                  {activeColumns.map((c) => (
                    <option key={c.id} value={c.outputName}>
                      {c.outputName}
                    </option>
                  ))}
                </select>
                <span className="caption-5 text-[#71717A]">
                  All rules execute locally inside DuckDB using RE2 regex (0 AI calls).
                </span>
              </div>
            )}

            {/* Cleaners */}
            <div className="space-y-2">
              <div className="title-5 text-[#A1A1AA]">Cleaners (modify column)</div>
              <div className="flex flex-wrap gap-2">
                {REGEX_CLEAN_PRESETS.map((p) => {
                  const suggested = recommendedRegexPresets.includes(p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      disabled={isBusy || activeColumns.length === 0}
                      onClick={() => void handleCleanPreset(p.id)}
                      title={p.description}
                      className={`caption-4 rounded-lg border px-3 py-1 transition duration-200 focus-visible:outline-2 focus-visible:outline-[#3B82F6] disabled:opacity-40 ${
                        suggested
                          ? 'border-[#3B82F6]/60 bg-[#272727] text-white hover:bg-[#313131]'
                          : 'border-[#272727] bg-[#1F1F1F] text-[#E4E4E7] hover:bg-[#272727] hover:text-white'
                      }`}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Extractors */}
            <div className="space-y-2">
              <div className="title-5 text-[#A1A1AA]">Entity extractors</div>
              <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {REGEX_EXTRACT_PRESETS.map((p) => {
                  const suggested = recommendedRegexPresets.includes(p.id);
                  return (
                    <div
                      key={p.id}
                      className={`flex items-center justify-between gap-2 rounded-lg border p-2 ${
                        suggested
                          ? 'border-[#3B82F6]/50 bg-[#272727]'
                          : 'border-[#272727] bg-[#1F1F1F]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="caption-4 truncate text-white">{p.label}</div>
                        <div className="caption-5 truncate text-[#A1A1AA]" title={p.description}>
                          {p.description}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {p.id !== 'extract_key_value' && (
                          <button
                            type="button"
                            disabled={isBusy || activeColumns.length === 0}
                            onClick={() => void handleExtractColumnPreset(p.id)}
                            title="Add extracted column via DuckDB RE2"
                            className="button-xsm rounded bg-[#272727] p-1 text-white transition hover:bg-[#313131] disabled:opacity-40"
                            aria-label={`Add ${p.label} column`}
                          >
                            <Plus size={14} />
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleExtractMatchesToTable(p.id)}
                          title="Extract all matches from full text into a new table"
                          className="button-xsm rounded bg-white p-1 text-[#181818] transition hover:bg-[#E5E5E5] disabled:opacity-40"
                          aria-label={`Extract all ${p.label} matches`}
                        >
                          <Table size={14} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Custom RE2 pattern */}
            <form onSubmit={handleCustomExtract} className="grid gap-2 sm:grid-cols-[1fr_180px_auto]">
              <input
                type="text"
                value={customPattern}
                onChange={(e) => setCustomPattern(e.target.value)}
                placeholder="Custom RE2 regex with 1 capture group, e.g. ([0-9]+\\s?GB)"
                className="caption-4 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 font-mono text-white placeholder:text-[#71717A] outline-none focus-visible:border-[#3B82F6]"
              />
              <input
                type="text"
                value={customColName}
                onChange={(e) => setCustomColName(e.target.value)}
                placeholder="Column name"
                className="caption-4 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 font-mono text-white outline-none focus-visible:border-[#3B82F6]"
              />
              <button
                type="submit"
                disabled={isBusy || !customPattern.trim() || activeColumns.length === 0}
                className="button-xsm rounded-lg bg-white px-3 py-2 text-[#181818] transition hover:bg-[#E5E5E5] disabled:opacity-40"
              >
                Extract column
              </button>
            </form>
          </div>
        </>
      )}
    </section>
  );
}
