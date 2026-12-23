'use client';

import { useRef, useState } from 'react';
import {
  Archive,
  Code,
  Database,
  DownloadSimple,
  FileCode,
  FileCsv,
  FileText,
  FileXls,
  Question,
  UploadSimple,
  WarningCircle,
} from '@phosphor-icons/react';
import { useDatasetStore } from '@/store/useDatasetStore';
import { exportDuckDBFile, exportExcel, exportSqlScript } from '@/lib/duckdb/exporters';
import { getDistinctColumnValues, queryAllRowsForExport } from '@/lib/duckdb/client';
import { exportImagesAsZip, type ZipLayoutMode } from '@/lib/images/zipExporter';
import {
  buildPipelineRecipe,
  buildPythonPipelineScript,
  parsePipelineRecipe,
} from '@/lib/pipeline/recipeExporter';
import {
  buildFullRawText,
  buildQaPairsFromDocument,
  buildQaPairsFromRows,
  downloadTextFile,
  formatQaAsText,
} from '@/lib/text/rawFormatter';
import type { LocalImageEntry } from '@/types/dataset';
import { makeId } from '@/lib/utils';

const ROW_WARN_LIMIT = 50000;

export function ExportDock() {
  const compiledSql = useDatasetStore((s) => s.compiledSql);
  const columns = useDatasetStore((s) => s.columns);
  const outputRowCount = useDatasetStore((s) => s.metrics.outputRowCount);
  const localImages = useDatasetStore((s) => s.localImages);
  const fullDocument = useDatasetStore((s) => s.fullDocument);
  const scannedSections = useDatasetStore((s) => s.scannedSections);
  const activeSectionId = useDatasetStore((s) => s.activeSectionId);
  const aiSteps = useDatasetStore((s) => s.aiSteps);
  const previewRows = useDatasetStore((s) => s.previewRows);
  const previewFieldNames = useDatasetStore((s) => s.previewFieldNames);
  const rawTextDraft = useDatasetStore((s) => s.rawTextDraft);
  const sourceType = useDatasetStore((s) => s.metrics.sourceType);
  const sourceLabel = useDatasetStore((s) => s.metrics.sourceLabel);
  const toggles = useDatasetStore((s) => s.toggles);
  const selectorBlueprint = useDatasetStore((s) => s.selectorBlueprint);
  const regexBlueprint = useDatasetStore((s) => s.regexBlueprint);
  const qaOptions = useDatasetStore((s) => s.qaOptions);
  const isBusy = useDatasetStore((s) => s.isBusy);

  const setBusy = useDatasetStore((s) => s.setBusy);
  const setError = useDatasetStore((s) => s.setError);
  const setNotice = useDatasetStore((s) => s.setNotice);
  const applyImportedRecipe = useDatasetStore((s) => s.applyImportedRecipe);

  const [zipLayout, setZipLayout] = useState<ZipLayoutMode>('imagefolder');
  const recipeInputRef = useRef<HTMLInputElement>(null);

  const hasDataset = Boolean(compiledSql && columns.length > 0);
  const hasTextExport = Boolean(fullDocument || previewRows.length > 0 || rawTextDraft.trim());
  const hasImageColumn = columns.some(
    (c) => c.included && (c.targetType === 'IMAGE' || c.role === 'image')
  );
  const canExportZip = localImages.length > 0 || hasImageColumn;
  const overSoftCap = outputRowCount > ROW_WARN_LIMIT;

  const runDuckExport = async (format: 'csv' | 'parquet' | 'json' | 'jsonl') => {
    if (!compiledSql) return;
    setBusy(true, `Exporting ${format.toUpperCase()} from DuckDB.`);
    setError(null);
    try {
      await exportDuckDBFile(compiledSql, format, 'raw2dataset_output');
      setNotice(`Exported ${format.toUpperCase()} locally.`);
    } catch (err) {
      setError(
        err instanceof Error
          ? `Export failed. ${err.message}`
          : `Export failed for ${format.toUpperCase()}.`
      );
    } finally {
      setBusy(false);
    }
  };

  const runExcelExport = async () => {
    if (!compiledSql) return;
    setBusy(true, 'Building Excel workbook.');
    setError(null);
    try {
      const res = await exportExcel(compiledSql, 'raw2dataset_output', ROW_WARN_LIMIT);
      setNotice(
        res.truncated
          ? `Excel exported with the first ${res.exportedRows.toLocaleString()} rows. Use Parquet or CSV for the full dataset.`
          : `Excel exported with ${res.exportedRows.toLocaleString()} rows.`
      );
    } catch (err) {
      setError(err instanceof Error ? `Excel export failed. ${err.message}` : 'Excel export failed.');
    } finally {
      setBusy(false);
    }
  };

  const runSqlExport = async () => {
    if (!compiledSql) return;
    setBusy(true, 'Generating SQL script.');
    setError(null);
    try {
      const res = await exportSqlScript(compiledSql, 'clean_dataset', 'raw2dataset_output', ROW_WARN_LIMIT);
      setNotice(
        res.truncated
          ? `SQL script exported with the first ${res.exportedRows.toLocaleString()} rows.`
          : `SQL script exported with ${res.exportedRows.toLocaleString()} rows.`
      );
    } catch (err) {
      setError(err instanceof Error ? `SQL export failed. ${err.message}` : 'SQL export failed.');
    } finally {
      setBusy(false);
    }
  };

  const isContentDocActive = () => {
    const activeSec = scannedSections.find((s) => s.id === activeSectionId);
    const hasSql = aiSteps.some((s) => s.enabled);
    return Boolean(
      fullDocument &&
        fullDocument.sections.length > 0 &&
        activeSec?.kind === 'content' &&
        !hasSql
    );
  };

  const runRawTxtExport = async () => {
    const useDoc = isContentDocActive();
    let rows = previewRows;
    if (!useDoc && compiledSql) {
      try {
        const res = await queryAllRowsForExport(compiledSql, 5000);
        rows = res.rows;
      } catch {
        // fall back to previewRows
      }
    }
    const content = buildFullRawText(
      useDoc ? fullDocument : null,
      rows,
      useDoc ? rawTextDraft : '',
      qaOptions.includeImages,
      qaOptions.keywordFilter
    );
    if (!content) {
      setError('No text content available to export.');
      return;
    }
    downloadTextFile(content, 'raw2dataset_content.txt', 'text/plain;charset=utf-8');
    setNotice('Exported full raw text (.txt) locally.');
  };

  const runQaTxtExport = async () => {
    const useDoc = isContentDocActive();
    let rows = previewRows;
    let fields = previewFieldNames;
    if (!useDoc && compiledSql) {
      try {
        const res = await queryAllRowsForExport(compiledSql, 5000);
        rows = res.rows;
        fields = res.fieldNames;
      } catch {
        // fall back to previewRows
      }
    }
    const pairs =
      useDoc && fullDocument
        ? buildQaPairsFromDocument(fullDocument, qaOptions)
        : buildQaPairsFromRows(rows, fields, qaOptions, sourceLabel || 'this dataset');
    if (pairs.length === 0) {
      setError('No Q&A pairs matched the current constraints.');
      return;
    }
    downloadTextFile(
      formatQaAsText(pairs, qaOptions),
      'raw2dataset_qa.txt',
      'text/plain;charset=utf-8'
    );
    setNotice(`Exported ${pairs.length} Q&A pairs (.txt) locally.`);
  };

  const runImageZipExport = async () => {
    setBusy(true, 'Packaging image archive.');
    setError(null);
    try {
      let entries: LocalImageEntry[] = localImages;

      if (entries.length === 0 && hasImageColumn && compiledSql) {
        const imgCol = columns.find(
          (c) => c.included && (c.targetType === 'IMAGE' || c.role === 'image')
        );
        const lblCol = columns.find(
          (c) =>
            c.included &&
            (c.role === 'label' || /^(label|class|category|tag|title)$/i.test(c.outputName))
        );
        if (imgCol) {
          const rows = await getDistinctColumnValues(compiledSql, imgCol.outputName, 120);
          const rawEntries: Array<LocalImageEntry | null> = rows.map((r, i) => {
            const url = String(r[imgCol.outputName] ?? '').trim();
            if (!/^https?:\/\//i.test(url)) return null;
            const rawLbl = lblCol ? String(r[lblCol.outputName] ?? 'item') : 'item';
            return {
              id: makeId('rmt'),
              filename: `image_${String(i + 1).padStart(4, '0')}.jpg`,
              label: rawLbl.slice(0, 32),
              folder: 'remote',
              sizeKb: 0,
              remoteUrl: url,
            };
          });
          entries = rawEntries.filter((x): x is LocalImageEntry => x !== null);
        }
      }

      const res = await exportImagesAsZip({
        entries,
        layout: zipLayout,
        baseName: 'raw2dataset_images',
        remoteCap: 100,
        onProgress: (done, total) => setBusy(true, `Packaging image ${done} of ${total}.`),
      });

      const notes: string[] = [];
      if (res.failedCount > 0) notes.push(`${res.failedCount} skipped`);
      if (res.capped) notes.push('remote URLs capped at 100');
      setNotice(
        `Downloaded ${zipLayout} archive with ${res.includedCount} images${notes.length ? ` (${notes.join(', ')})` : ''}.`
      );
    } catch (err) {
      setError(err instanceof Error ? `Archive export failed. ${err.message}` : 'Archive export failed.');
    } finally {
      setBusy(false);
    }
  };

  const runPythonPipelineExport = () => {
    if (!compiledSql) return;
    const script = buildPythonPipelineScript({
      sourceLabel,
      compiledSql,
      selectorBlueprint,
      regexBlueprint,
    });
    downloadTextFile(script, 'raw2dataset_pipeline.py', 'text/x-python;charset=utf-8');
    setNotice('Exported standalone Python pipeline script.');
  };

  const runRecipeJsonExport = () => {
    if (!compiledSql && columns.length === 0) return;
    const json = buildPipelineRecipe({
      sourceType,
      sourceLabel,
      columns,
      toggles,
      aiSteps,
      compiledSql,
      selectorBlueprint,
      regexBlueprint,
      qaOptions,
    });
    downloadTextFile(json, 'raw2dataset_recipe.json', 'application/json;charset=utf-8');
    setNotice('Exported reusable pipeline recipe JSON.');
  };

  const handleRecipeFileImport = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    try {
      const raw = await file.text();
      const parsed = parsePipelineRecipe(raw);
      if (!parsed.ok) {
        setError(`Recipe import failed. ${parsed.error}`);
        return;
      }
      const res = applyImportedRecipe({
        columns: parsed.recipe.columns,
        toggles: parsed.recipe.toggles,
        aiSteps: parsed.recipe.aiSteps,
        selectorBlueprint: parsed.recipe.selectorBlueprint,
        regexBlueprint: parsed.recipe.regexBlueprint,
        qaOptions: parsed.recipe.qaOptions,
      });
      setNotice(
        `Imported recipe with ${res.appliedSteps} steps (${res.matchedColumns} columns matched).`
      );
    } catch (err) {
      setError(
        err instanceof Error ? `Recipe import failed. ${err.message}` : 'Recipe import failed.'
      );
    } finally {
      if (recipeInputRef.current) {
        recipeInputRef.current.value = '';
      }
    }
  };

  return (
    <section
      aria-label="Export dataset"
      className="space-y-3 rounded-2xl border border-[#272727] bg-[#181818] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="title-4 flex items-center gap-2 text-white">
          <DownloadSimple size={16} weight="regular" className="text-[#A1A1AA]" />
          <span>Export dataset</span>
        </div>
        {overSoftCap && (
          <div className="caption-5 flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-1 text-[#D4D4D8]">
            <WarningCircle size={14} weight="regular" className="shrink-0 text-[#A1A1AA]" />
            <span>Excel and SQL cap at 50,000 rows in the browser. Use Parquet or CSV for full exports.</span>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={!hasDataset || isBusy}
          onClick={() => runDuckExport('csv')}
          className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FileCsv size={16} weight="regular" />
          <span>CSV</span>
        </button>

        <button
          type="button"
          disabled={!hasDataset || isBusy}
          onClick={() => runDuckExport('parquet')}
          className="button-sm inline-flex items-center gap-2 rounded-lg bg-white px-3 py-2 text-[#181818] transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#E5E5E5] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Database size={16} weight="regular" />
          <span>Parquet</span>
        </button>

        <button
          type="button"
          disabled={!hasDataset || isBusy}
          onClick={() => runDuckExport('json')}
          className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FileCode size={16} weight="regular" />
          <span>JSON</span>
        </button>

        <button
          type="button"
          disabled={!hasDataset || isBusy}
          onClick={() => runDuckExport('jsonl')}
          className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FileCode size={16} weight="regular" />
          <span>JSONL</span>
        </button>

        <button
          type="button"
          disabled={!hasDataset || isBusy}
          onClick={runExcelExport}
          className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FileXls size={16} weight="regular" />
          <span>Excel</span>
        </button>

        <button
          type="button"
          disabled={!hasDataset || isBusy}
          onClick={runSqlExport}
          className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Database size={16} weight="regular" />
          <span>SQL script</span>
        </button>

        <button
          type="button"
          disabled={!hasTextExport || isBusy}
          onClick={runRawTxtExport}
          className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FileText size={16} weight="regular" />
          <span>Text (.txt)</span>
        </button>

        <button
          type="button"
          disabled={!hasTextExport || isBusy}
          onClick={runQaTxtExport}
          className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Question size={16} weight="regular" />
          <span>Q&A (.txt)</span>
        </button>

        {canExportZip && (
          <div className="flex items-center gap-2 rounded-xl border border-[#272727] bg-[#1F1F1F] p-1 sm:ml-auto">
            <select
              aria-label="ZIP layout"
              value={zipLayout}
              onChange={(e) => setZipLayout(e.target.value as ZipLayoutMode)}
              className="caption-4 rounded-lg bg-[#181818] px-2 py-2 text-[#E4E4E7] outline-none focus-visible:outline-2 focus-visible:outline-[#3B82F6]"
            >
              <option value="imagefolder">ImageFolder layout</option>
              <option value="metadata">Images and labels CSV</option>
            </select>
            <button
              type="button"
              disabled={isBusy}
              onClick={runImageZipExport}
              className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#272727] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#313131] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:opacity-40"
            >
              <Archive size={16} weight="regular" />
              <span>Image ZIP</span>
            </button>
          </div>
        )}
      </div>

      <div className="h-px bg-[#272727]" />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="caption-5 text-[#A1A1AA]">Reproducible pipeline</span>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!hasDataset || isBusy}
            onClick={runPythonPipelineExport}
            className="button-xsm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Code size={14} weight="regular" />
            <span>Python (.py)</span>
          </button>

          <button
            type="button"
            disabled={!hasDataset || isBusy}
            onClick={runRecipeJsonExport}
            className="button-xsm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <FileCode size={14} weight="regular" />
            <span>Recipe (.json)</span>
          </button>

          <input
            ref={recipeInputRef}
            type="file"
            accept=".json,application/json"
            aria-label="Import recipe JSON file"
            className="hidden"
            onChange={(e) => void handleRecipeFileImport(e.target.files?.[0])}
          />
          <button
            type="button"
            disabled={!hasDataset || isBusy}
            onClick={() => recipeInputRef.current?.click()}
            className="button-xsm inline-flex items-center gap-2 rounded-lg border border-[#272727] bg-[#1F1F1F] px-3 py-2 text-[#D4D4D8] transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-[#313131] hover:bg-[#272727] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <UploadSimple size={14} weight="regular" />
            <span>Import recipe</span>
          </button>
        </div>
      </div>
    </section>
  );
}
