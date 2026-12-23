'use client';

import { useEffect, useState } from 'react';
import { CheckCircle, SlidersHorizontal, WarningCircle, X } from '@phosphor-icons/react';
import { Header } from '@/components/Header';
import { InputHub } from '@/components/InputHub';
import { TrustBanner } from '@/components/TrustBanner';
import { ColumnStudio } from '@/components/ColumnStudio';
import { TransformBar } from '@/components/TransformBar';
import { VariableFilterPanel } from '@/components/VariableFilterPanel';
import { RegexToolkitPanel } from '@/components/RegexToolkitPanel';
import { DataProfilePanel } from '@/components/DataProfilePanel';
import { VirtualPreviewTable } from '@/components/VirtualPreviewTable';
import { ExportDock } from '@/components/ExportDock';
import { TransparencyDrawer } from '@/components/TransparencyDrawer';
import { useDatasetStore } from '@/store/useDatasetStore';
import { compilePipelineSQL } from '@/lib/pipeline/cteCompiler';
import { executePipeline } from '@/lib/duckdb/client';

export default function HomePage() {
  const [mobileColumnsOpen, setMobileColumnsOpen] = useState(false);

  const columns = useDatasetStore((s) => s.columns);
  const toggles = useDatasetStore((s) => s.toggles);
  const aiSteps = useDatasetStore((s) => s.aiSteps);
  const scannedSections = useDatasetStore((s) => s.scannedSections);
  const activeSectionId = useDatasetStore((s) => s.activeSectionId);
  const scannedVariables = useDatasetStore((s) => s.scannedVariables);
  const rawRowCount = useDatasetStore((s) => s.metrics.rawRowCount);
  const pipelineVersion = useDatasetStore((s) => s.pipelineVersion);
  const isBusy = useDatasetStore((s) => s.isBusy);
  const busyMessage = useDatasetStore((s) => s.busyMessage);
  const error = useDatasetStore((s) => s.error);
  const notice = useDatasetStore((s) => s.notice);

  const setAIStatus = useDatasetStore((s) => s.setAIStatus);
  const setExecutionResult = useDatasetStore((s) => s.setExecutionResult);
  const setError = useDatasetStore((s) => s.setError);
  const setNotice = useDatasetStore((s) => s.setNotice);

  useEffect(() => {
    fetch('/api/status')
      .then((r) => r.json())
      .then((d) => {
        if (d.provider) {
          setAIStatus(d.provider, Boolean(d.visionEnabled));
        }
      })
      .catch(() => {
        // default stays heuristic
      });
  }, [setAIStatus]);

  useEffect(() => {
    if (columns.length === 0 || rawRowCount === 0) return;

    let cancelled = false;
    const activeSec = scannedSections.find((s) => s.id === activeSectionId);
    const includedVariables =
      activeSec?.kind === 'attributes' && scannedVariables.length > 0
        ? scannedVariables.filter((v) => v.keep).map((v) => v.name)
        : null;

    const compiled = compilePipelineSQL({
      columns,
      toggles,
      aiSteps,
      includedVariables,
    });

    const timer = setTimeout(() => {
      executePipeline({
        previewSql: compiled.previewSql,
        countSql: compiled.countSql,
      })
        .then((res) => {
          if (cancelled) return;
          setExecutionResult({
            rows: res.rows,
            fieldNames: res.fieldNames,
            fieldTypes: res.fieldTypes,
            outputRowCount: res.outputRowCount,
            executionMs: res.executionMs,
            cleanPct: res.cleanPct,
            compiledSql: compiled.fullSql,
            skippedSteps: compiled.skippedSteps,
          });
        })
        .catch((err) => {
          if (cancelled) return;
          setError(err instanceof Error ? `Query failed. ${err.message}` : 'DuckDB query failed.');
        });
    }, 60);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    columns,
    toggles,
    aiSteps,
    scannedSections,
    activeSectionId,
    scannedVariables,
    rawRowCount,
    pipelineVersion,
    setExecutionResult,
    setError,
  ]);

  return (
    <div className="flex min-h-screen flex-col bg-[#000000]">
      <Header />

      <main
        id="workspace"
        className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col gap-4 px-4 pb-8 pt-4 sm:px-6"
      >
        <InputHub />

        {/* Inline status messages */}
        {(isBusy || error || notice) && (
          <div className="space-y-2" role="status" aria-live="polite">
            {isBusy && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-[#272727] bg-[#181818] px-4 py-3">
                <span className="caption-4 text-white">{busyMessage || 'Working locally.'}</span>
                <span className="skeleton-bar h-2 w-24 rounded-full bg-[#3B82F6]" />
              </div>
            )}
            {error && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-[#313131] bg-[#181818] px-4 py-3">
                <div className="caption-4 flex items-center gap-2 text-[#FCA5A5]">
                  <WarningCircle size={16} weight="regular" className="shrink-0" />
                  <span>{error}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setError(null)}
                  className="rounded p-1 text-[#A1A1AA] hover:bg-[#272727] hover:text-white"
                  aria-label="Dismiss error"
                >
                  <X size={14} />
                </button>
              </div>
            )}
            {notice && !isBusy && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-[#272727] bg-[#181818] px-4 py-3">
                <div className="caption-4 flex items-center gap-2 text-[#E4E4E7]">
                  <CheckCircle size={16} weight="regular" className="shrink-0 text-[#3B82F6]" />
                  <span>{notice}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setNotice(null)}
                  className="rounded p-1 text-[#A1A1AA] hover:bg-[#272727] hover:text-white"
                  aria-label="Dismiss notice"
                >
                  <X size={14} />
                </button>
              </div>
            )}
          </div>
        )}

        <TrustBanner />

        {/* Mobile toggle to keep the preview table first on smaller screens */}
        <div className="flex justify-end lg:hidden">
          <button
            type="button"
            onClick={() => setMobileColumnsOpen((v) => !v)}
            className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#181818] px-3 py-2 text-white"
          >
            <SlidersHorizontal size={16} weight="regular" />
            <span>{mobileColumnsOpen ? 'Hide columns' : 'Columns and filters'}</span>
          </button>
        </div>

        {/* Desktop: sidebar left + workspace right. Mobile: workspace first! */}
        <div className="grid flex-1 gap-4 lg:grid-cols-[296px_minmax(0,1fr)]">
          <div className={`${mobileColumnsOpen ? 'block' : 'hidden'} lg:block`}>
            <ColumnStudio />
          </div>

          <div className="flex min-w-0 flex-col gap-4">
            <TransformBar />
            <VariableFilterPanel />
            <RegexToolkitPanel />
            <DataProfilePanel />
            <VirtualPreviewTable />
            <ExportDock />
          </div>
        </div>
      </main>

      <footer className="mx-auto flex w-full max-w-[1440px] flex-wrap items-center justify-between gap-2 px-4 pb-8 pt-2 text-[#71717A] sm:px-6">
        <span className="caption-5">Raw2Dataset runs data processing locally inside your browser.</span>
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={() => useDatasetStore.getState().setDrawerOpen(true)}
            className="caption-5 transition hover:text-white"
          >
            Privacy proof
          </button>
          <a
            href="https://duckdb.org/docs/api/wasm/overview"
            target="_blank"
            rel="noopener noreferrer"
            className="caption-5 transition hover:text-white"
          >
            DuckDB WebAssembly
          </a>
        </div>
      </footer>

      <TransparencyDrawer />
    </div>
  );
}
