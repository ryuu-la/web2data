'use client';

import { useMemo, useState } from 'react';
import { Code, Eye, EyeSlash, Play, Sparkle, Trash } from '@phosphor-icons/react';
import { useDatasetStore } from '@/store/useDatasetStore';
import { buildGatekeptPayload } from '@/lib/privacy/gatekeeper';
import { executePipeline, getSampleRows } from '@/lib/duckdb/client';
import { compilePipelineSQL } from '@/lib/pipeline/cteCompiler';
import { makeId } from '@/lib/utils';

export function TransformBar() {
  const [prompt, setPrompt] = useState('');

  const columns = useDatasetStore((s) => s.columns);
  const toggles = useDatasetStore((s) => s.toggles);
  const aiSteps = useDatasetStore((s) => s.aiSteps);
  const scannedSections = useDatasetStore((s) => s.scannedSections);
  const activeSectionId = useDatasetStore((s) => s.activeSectionId);
  const scannedVariables = useDatasetStore((s) => s.scannedVariables);
  const privacyMode = useDatasetStore((s) => s.privacyMode);
  const isBusy = useDatasetStore((s) => s.isBusy);

  const addTransformStep = useDatasetStore((s) => s.addTransformStep);
  const toggleTransformStep = useDatasetStore((s) => s.toggleTransformStep);
  const removeTransformStep = useDatasetStore((s) => s.removeTransformStep);
  const setPrivacyAudit = useDatasetStore((s) => s.setPrivacyAudit);
  const setDrawerOpen = useDatasetStore((s) => s.setDrawerOpen);
  const setBusy = useDatasetStore((s) => s.setBusy);
  const setError = useDatasetStore((s) => s.setError);
  const setNotice = useDatasetStore((s) => s.setNotice);

  // Build context-aware prompt chips strictly from the active dataset schema
  const quickChips = useMemo(() => {
    const active = columns.filter((c) => c.included);
    if (active.length === 0) return [];
    const chips: string[] = [];
    const numCol = active.find((c) => c.targetType === 'CURRENCY' || c.targetType === 'NUMBER');
    const textCol = active.find((c) => c.targetType === 'TEXT');
    const imgCol = active.find((c) => c.targetType === 'IMAGE');

    if (numCol) {
      chips.push(`${numCol.outputName} > 10`);
      chips.push(`sort by ${numCol.outputName} desc limit 100`);
    }
    if (textCol && numCol) {
      chips.push(`group by ${textCol.outputName} avg ${numCol.outputName}`);
    } else if (textCol) {
      chips.push(`${textCol.outputName} is not empty`);
    }
    if (imgCol) {
      chips.push(`${imgCol.outputName} is not empty`);
    }
    return chips.slice(0, 4);
  }, [columns]);

  const compileAndTest = async (
    instruction: string,
    candidate: { mode: 'filter' | 'query'; sql: string; description: string },
    repaired = false
  ): Promise<{ ok: boolean; error?: string }> => {
    const step = {
      id: makeId('step'),
      prompt: instruction,
      description: candidate.description,
      mode: candidate.mode,
      sql: candidate.sql,
      enabled: true,
      repaired,
    };
    const nextSteps = [...aiSteps, step];
    const activeSec = scannedSections.find((s) => s.id === activeSectionId);
    const includedVariables =
      activeSec?.kind === 'attributes' && scannedVariables.length > 0
        ? scannedVariables.filter((v) => v.keep).map((v) => v.name)
        : null;
    const compiled = compilePipelineSQL({
      columns,
      toggles,
      aiSteps: nextSteps,
      includedVariables,
    });

    if (compiled.skippedSteps.some((s) => s.id === step.id)) {
      const reason =
        compiled.skippedSteps.find((s) => s.id === step.id)?.reason ?? 'Blocked by SQL guard.';
      return { ok: false, error: reason };
    }

    try {
      await executePipeline({
        previewSql: compiled.previewSql,
        countSql: compiled.countSql,
      });
      addTransformStep(step);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const runTransform = async (textToRun?: string) => {
    const instruction = (textToRun ?? prompt).trim();
    if (!instruction || columns.length === 0) return;

    setBusy(true, 'Compiling SQL rule.');
    setError(null);
    setNotice(null);

    try {
      const sampleRows = privacyMode === 'masked-sample' ? await getSampleRows(5) : [];
      const gatekept = buildGatekeptPayload({ columns, sampleRows, mode: privacyMode });
      setPrivacyAudit(gatekept.audit);

      const resp = await fetch('/api/compile-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'nl-transform',
          prompt: instruction,
          columns: gatekept.columns,
          sampleRows: gatekept.sampleRows,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Failed to compile rule.');

      const firstTry = await compileAndTest(instruction, data, false);
      if (firstTry.ok) {
        setPrompt('');
        setNotice(`Applied transform locally in DuckDB.`);
        return;
      }

      setBusy(true, 'Retrying SQL compilation after syntax error.');
      const repairResp = await fetch('/api/compile-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'nl-transform',
          prompt: instruction,
          columns: gatekept.columns,
          sampleRows: [],
          repair: true,
          failedSql: data.sql,
          duckdbError: firstTry.error,
        }),
      });
      const repairData = await repairResp.json();
      if (!repairResp.ok) {
        throw new Error(firstTry.error ?? 'SQL repair failed.');
      }

      const secondTry = await compileAndTest(instruction, repairData, true);
      if (!secondTry.ok) {
        throw new Error(secondTry.error ?? 'Repaired SQL failed to run.');
      }

      setPrompt('');
      setNotice('Repaired SQL syntax on retry and applied locally.');
    } catch (err) {
      setError(
        err instanceof Error
          ? `Transform failed. ${err.message}`
          : 'Transform failed. Check column names and try again.'
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-label="Filter and transform"
      className="space-y-3 rounded-2xl border border-[#272727] bg-[#181818] p-4"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void runTransform();
        }}
        className="flex flex-col gap-2 sm:flex-row"
      >
        <div className="relative flex-1">
          <Sparkle
            size={16}
            weight="regular"
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#A1A1AA]"
          />
          <input
            type="text"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Describe a filter, sort, or group by rule in plain English"
            className="body-6 w-full rounded-lg border border-[#313131] bg-[#1F1F1F] py-2 pl-9 pr-3 text-white placeholder:text-[#71717A] outline-none transition duration-300 focus-visible:border-[#3B82F6] focus-visible:outline-2 focus-visible:outline-[#3B82F6]/30"
          />
        </div>

        <button
          type="submit"
          disabled={isBusy || !prompt.trim() || columns.length === 0}
          className="button-sm inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-white px-3 py-2 text-[#181818] transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#E5E5E5] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Play size={14} weight="fill" />
          <span>Run rule</span>
        </button>
      </form>

      {quickChips.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="caption-5 text-[#A1A1AA]">Suggestions:</span>
          {quickChips.map((chip) => (
            <button
              key={chip}
              type="button"
              onClick={() => {
                setPrompt(chip);
                void runTransform(chip);
              }}
              disabled={isBusy}
              className="caption-4 rounded-lg border border-[#272727] bg-[#1F1F1F] px-2 py-1 font-mono text-[#D4D4D8] transition duration-300 hover:border-[#313131] hover:bg-[#272727] hover:text-white focus-visible:outline-2 focus-visible:outline-[#3B82F6] disabled:opacity-40"
            >
              {chip}
            </button>
          ))}
        </div>
      )}

      {aiSteps.length > 0 && (
        <>
          <div className="h-px bg-[#272727]" />
          <div className="flex flex-wrap items-center gap-2">
            {aiSteps.map((step, i) => (
              <div
                key={step.id}
                className={`caption-4 flex items-center gap-2 rounded-lg border px-3 py-1 transition duration-300 ${
                  step.enabled
                    ? 'border-[#313131] bg-[#1F1F1F] text-white'
                    : 'border-[#272727] bg-[#181818] text-[#71717A] line-through'
                }`}
              >
                <span className="font-mono text-[#A1A1AA]">{i + 1}.</span>
                <span className="max-w-[220px] truncate" title={step.sql}>
                  {step.prompt}
                </span>
                {step.repaired && (
                  <span className="caption-5 rounded bg-[#272727] px-2 py-0.5 text-[#D4D4D8]">
                    Repaired
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => toggleTransformStep(step.id)}
                  className="rounded p-1 text-[#A1A1AA] hover:bg-[#272727] hover:text-white"
                  aria-label={step.enabled ? 'Disable step' : 'Enable step'}
                >
                  {step.enabled ? <Eye size={14} /> : <EyeSlash size={14} />}
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerOpen(true)}
                  className="rounded p-1 text-[#A1A1AA] hover:bg-[#272727] hover:text-white"
                  aria-label="Inspect SQL"
                >
                  <Code size={14} />
                </button>
                <button
                  type="button"
                  onClick={() => removeTransformStep(step.id)}
                  className="rounded p-1 text-[#A1A1AA] hover:bg-[#272727] hover:text-[#F87171]"
                  aria-label="Remove step"
                >
                  <Trash size={14} />
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
