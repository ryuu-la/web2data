'use client';

import { useState } from 'react';
import { FunnelSimple, Sparkle } from '@phosphor-icons/react';
import { useDatasetStore } from '@/store/useDatasetStore';
import { loadJsonRows } from '@/lib/duckdb/client';

export function VariableFilterPanel() {
  const [instruction, setInstruction] = useState('');

  const scannedSections = useDatasetStore((s) => s.scannedSections);
  const activeSectionId = useDatasetStore((s) => s.activeSectionId);
  const scannedVariables = useDatasetStore((s) => s.scannedVariables);
  const isBusy = useDatasetStore((s) => s.isBusy);
  const sourceLabel = useDatasetStore((s) => s.metrics.sourceLabel);

  const setScannedPage = useDatasetStore((s) => s.setScannedPage);
  const setDatasetLoaded = useDatasetStore((s) => s.setDatasetLoaded);
  const toggleScannedVariable = useDatasetStore((s) => s.toggleScannedVariable);
  const setAllScannedVariables = useDatasetStore((s) => s.setAllScannedVariables);
  const applyCuratedVariables = useDatasetStore((s) => s.applyCuratedVariables);
  const setBusy = useDatasetStore((s) => s.setBusy);
  const setError = useDatasetStore((s) => s.setError);
  const setNotice = useDatasetStore((s) => s.setNotice);

  if (scannedSections.length === 0) {
    return null;
  }

  const keptCount = scannedVariables.filter((v) => v.keep).length;
  const activeSection = scannedSections.find((s) => s.id === activeSectionId) ?? scannedSections[0];

  const handleSwitchSection = async (sectionId: string) => {
    const target = scannedSections.find((s) => s.id === sectionId);
    if (!target || sectionId === activeSectionId) return;

    setBusy(true, `Loading ${target.title.toLowerCase()} locally.`);
    setError(null);
    try {
      setScannedPage(scannedSections, target.id);
      const res = await loadJsonRows(target.rows);
      setDatasetLoaded({
        columns: res.columns,
        rawRowCount: res.rawRowCount,
        loadMs: res.loadMs,
        sourceType: 'url',
        sourceLabel,
        keepImages: true,
      });
      setNotice(`Switched to ${target.title} (${target.rowCount} rows).`);
    } catch (err) {
      setError(
        err instanceof Error ? `Section switch failed. ${err.message}` : 'Section switch failed.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCurateWithAI = async (e: React.FormEvent) => {
    e.preventDefault();
    const goal = instruction.trim();
    if (!goal || scannedVariables.length === 0) return;

    setBusy(true, 'Filtering variables by relevance.');
    setError(null);
    try {
      const resp = await fetch('/api/compile-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'curate-variables',
          instruction: goal,
          variables: scannedVariables.slice(0, 80).map((v) => ({
            name: v.name,
            section: v.section,
            sampleValue: v.sampleValue.slice(0, 120),
          })),
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Variable curation failed.');

      const decisions = (data.decisions ?? []) as Array<{
        name: string;
        keep: boolean;
        importance: 'high' | 'medium' | 'low';
        reason: string;
      }>;
      applyCuratedVariables(decisions);
      const kept = decisions.filter((d) => d.keep).length;
      setInstruction('');
      setNotice(`Kept ${kept} of ${decisions.length} variables based on your filter.`);
    } catch (err) {
      setError(
        err instanceof Error ? `Variable filter failed. ${err.message}` : 'Variable filter failed.'
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-label="Scanned sections and variable filter"
      className="space-y-3 rounded-2xl border border-[#272727] bg-[#181818] p-4"
    >
      {/* Section switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="title-5 flex items-center gap-1 text-[#A1A1AA]">
            <FunnelSimple size={14} weight="regular" />
            <span>Scanned sections:</span>
          </span>
          {scannedSections.map((sec) => (
            <button
              key={sec.id}
              type="button"
              disabled={isBusy}
              onClick={() => void handleSwitchSection(sec.id)}
              className={`button-xsm rounded-lg px-3 py-1 transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] focus-visible:outline-2 focus-visible:outline-[#3B82F6] disabled:opacity-40 ${
                sec.id === activeSection?.id
                  ? 'bg-white text-[#181818]'
                  : 'border border-[#272727] bg-[#1F1F1F] text-[#D4D4D8] hover:bg-[#272727] hover:text-white'
              }`}
            >
              {sec.title} ({sec.rowCount})
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <span className="caption-5 font-mono text-[#A1A1AA]">
            {keptCount} of {scannedVariables.length} kept
          </span>
          <button
            type="button"
            onClick={() => setAllScannedVariables('high')}
            className="caption-4 rounded-lg border border-[#272727] bg-[#1F1F1F] px-2 py-1 text-[#D4D4D8] transition hover:bg-[#272727] hover:text-white"
          >
            High priority
          </button>
          <button
            type="button"
            onClick={() => setAllScannedVariables('all')}
            className="caption-4 rounded-lg border border-[#272727] bg-[#1F1F1F] px-2 py-1 text-[#D4D4D8] transition hover:bg-[#272727] hover:text-white"
          >
            All
          </button>
        </div>
      </div>

      <div className="h-px bg-[#272727]" />

      {/* Natural language variable curator */}
      <form onSubmit={handleCurateWithAI} className="flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <Sparkle
            size={14}
            weight="regular"
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#A1A1AA]"
          />
          <input
            type="text"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="Tell the model which variables to keep or remove"
            className="caption-4 w-full rounded-lg border border-[#313131] bg-[#1F1F1F] py-2 pl-9 pr-3 text-white placeholder:text-[#71717A] outline-none transition duration-300 focus-visible:border-[#3B82F6] focus-visible:outline-2 focus-visible:outline-[#3B82F6]/30"
          />
        </div>
        <button
          type="submit"
          disabled={isBusy || !instruction.trim()}
          className="button-xsm whitespace-nowrap rounded-lg border border-[#313131] bg-[#272727] px-3 py-2 text-white transition duration-300 hover:bg-[#313131] focus-visible:outline-2 focus-visible:outline-[#3B82F6] disabled:opacity-40"
        >
          Filter variables
        </button>
      </form>

      {/* Interactive variable chips */}
      <div className="flex flex-wrap gap-2">
        {scannedVariables.map((v) => {
          const dotColor =
            v.importance === 'high'
              ? 'bg-[#3B82F6]'
              : v.importance === 'medium'
                ? 'bg-[#A1A1AA]'
                : 'bg-[#525252]';

          return (
            <button
              key={v.name}
              type="button"
              onClick={() => toggleScannedVariable(v.name)}
              title={`${v.importance} priority: ${v.reason}${v.sampleValue ? ` (${v.sampleValue})` : ''}`}
              className={`caption-4 inline-flex items-center gap-2 rounded-lg border px-2 py-1 font-mono transition duration-200 focus-visible:outline-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] ${
                v.keep
                  ? 'border-[#313131] bg-[#272727] text-white hover:bg-[#313131]'
                  : 'border-[#272727] bg-[#181818] text-[#71717A] line-through hover:text-[#D4D4D8]'
              }`}
            >
              <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} />
              <span>{v.name}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
