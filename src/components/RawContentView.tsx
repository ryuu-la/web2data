'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  DownloadSimple,
  FileText,
  Question,
  Table,
} from '@phosphor-icons/react';
import { useDatasetStore } from '@/store/useDatasetStore';
import { loadJsonRows, queryAllRowsForExport } from '@/lib/duckdb/client';
import {
  buildFullRawText,
  buildQaPairsFromDocument,
  buildQaPairsFromRows,
  downloadTextFile,
  formatQaAsJsonl,
  formatQaAsText,
} from '@/lib/text/rawFormatter';
import type { PreviewViewMode, QuoteWrapperMode } from '@/types/dataset';

export function PreviewModeSwitcher() {
  const previewMode = useDatasetStore((s) => s.previewMode);
  const setPreviewMode = useDatasetStore((s) => s.setPreviewMode);

  return (
    <div
      role="tablist"
      aria-label="Preview view mode"
      className="flex items-center gap-1 rounded-xl border border-[#272727] bg-[#1F1F1F] p-1"
    >
      {(
        [
          { id: 'table', label: 'Table', icon: Table },
          { id: 'raw', label: 'Raw text', icon: FileText },
          { id: 'qa', label: 'Q&A pairs', icon: Question },
        ] as Array<{ id: PreviewViewMode; label: string; icon: typeof Table }>
      ).map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={previewMode === id}
          onClick={() => setPreviewMode(id)}
          className={`button-xsm inline-flex items-center gap-1 rounded-lg px-2 py-1 transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] focus-visible:outline-2 focus-visible:outline-[#3B82F6] ${
            previewMode === id
              ? 'bg-white text-[#181818]'
              : 'text-[#D4D4D8] hover:text-white'
          }`}
        >
          <Icon size={14} weight="regular" />
          <span>{label}</span>
        </button>
      ))}
    </div>
  );
}

export function RawContentView() {
  const [copied, setCopied] = useState(false);
  const [preset, setPreset] = useState<'quotes' | 'triple' | 'labeled' | 'custom'>('labeled');
  const [duckRows, setDuckRows] = useState<Record<string, unknown>[] | null>(null);
  const [duckFields, setDuckFields] = useState<string[] | null>(null);

  const previewMode = useDatasetStore((s) => s.previewMode);
  const fullDocument = useDatasetStore((s) => s.fullDocument);
  const scannedSections = useDatasetStore((s) => s.scannedSections);
  const activeSectionId = useDatasetStore((s) => s.activeSectionId);
  const aiSteps = useDatasetStore((s) => s.aiSteps);
  const compiledSql = useDatasetStore((s) => s.compiledSql);
  const previewRows = useDatasetStore((s) => s.previewRows);
  const previewFieldNames = useDatasetStore((s) => s.previewFieldNames);
  const rawTextDraft = useDatasetStore((s) => s.rawTextDraft);
  const sourceLabel = useDatasetStore((s) => s.metrics.sourceLabel);
  const qaOptions = useDatasetStore((s) => s.qaOptions);
  const updateQaOptions = useDatasetStore((s) => s.updateQaOptions);
  const setPreviewMode = useDatasetStore((s) => s.setPreviewMode);
  const setDatasetLoaded = useDatasetStore((s) => s.setDatasetLoaded);
  const clearScannedPage = useDatasetStore((s) => s.clearScannedPage);
  const setBusy = useDatasetStore((s) => s.setBusy);
  const setError = useDatasetStore((s) => s.setError);
  const setNotice = useDatasetStore((s) => s.setNotice);

  const activeSection = scannedSections.find((s) => s.id === activeSectionId);
  const hasEnabledSqlTransforms = aiSteps.some((s) => s.enabled);
  const useDocumentSource = Boolean(
    fullDocument &&
      fullDocument.sections.length > 0 &&
      activeSection?.kind === 'content' &&
      !hasEnabledSqlTransforms
  );

  // When not using the full prose doc, pull up to 5000 active filtered rows directly from DuckDB
  useEffect(() => {
    if (useDocumentSource || !compiledSql) {
      setDuckRows(null);
      setDuckFields(null);
      return;
    }
    let cancelled = false;
    queryAllRowsForExport(compiledSql, 5000)
      .then((res) => {
        if (cancelled) return;
        setDuckRows(res.rows);
        setDuckFields(res.fieldNames);
      })
      .catch(() => {
        if (cancelled) return;
        setDuckRows(null);
        setDuckFields(null);
      });
    return () => {
      cancelled = true;
    };
  }, [useDocumentSource, compiledSql]);

  const effectiveRows = duckRows ?? previewRows;
  const effectiveFields = duckFields ?? previewFieldNames;

  const rawText = useMemo(
    () =>
      buildFullRawText(
        useDocumentSource ? fullDocument : null,
        effectiveRows,
        useDocumentSource ? rawTextDraft : '',
        qaOptions.includeImages,
        qaOptions.keywordFilter
      ),
    [useDocumentSource, fullDocument, effectiveRows, rawTextDraft, qaOptions.includeImages, qaOptions.keywordFilter]
  );

  const qaPairs = useMemo(() => {
    if (useDocumentSource && fullDocument) {
      return buildQaPairsFromDocument(fullDocument, qaOptions);
    }
    if (effectiveRows.length > 0) {
      return buildQaPairsFromRows(
        effectiveRows,
        effectiveFields,
        qaOptions,
        sourceLabel || 'this dataset'
      );
    }
    return [];
  }, [useDocumentSource, fullDocument, effectiveRows, effectiveFields, qaOptions, sourceLabel]);

  const qaFormattedText = useMemo(() => formatQaAsText(qaPairs, qaOptions), [qaPairs, qaOptions]);

  const docImages = useMemo(() => {
    if (!useDocumentSource || !fullDocument) return [];
    const seen = new Set<string>();
    const unique: typeof fullDocument.sections[number]['images'] = [];
    for (const section of fullDocument.sections) {
      for (const img of section.images) {
        const url = img.url?.trim();
        if (!url || seen.has(url)) continue;
        seen.add(url);
        unique.push(img);
        if (unique.length >= 18) return unique;
      }
    }
    return unique;
  }, [useDocumentSource, fullDocument]);

  const displayedText = previewMode === 'qa' ? qaFormattedText : rawText;

  const applyPreset = (nextPreset: 'quotes' | 'triple' | 'labeled' | 'custom') => {
    setPreset(nextPreset);
    if (nextPreset === 'quotes') {
      updateQaOptions({
        questionPrefix: '',
        answerPrefix: '',
        pairSeparator: ' : ',
        quoteWrapper: 'double',
        recordDelimiter: '\\n\\n',
      });
    } else if (nextPreset === 'triple') {
      updateQaOptions({
        questionPrefix: '',
        answerPrefix: '',
        pairSeparator: ' : ',
        quoteWrapper: 'triple',
        recordDelimiter: '\\n"""\\n',
      });
    } else if (nextPreset === 'labeled') {
      updateQaOptions({
        questionPrefix: 'Q: ',
        answerPrefix: 'A: ',
        pairSeparator: '\\n',
        quoteWrapper: 'double',
        recordDelimiter: '\\n---\\n',
      });
    }
  };

  const handleCopy = async () => {
    if (!displayedText) return;
    try {
      await navigator.clipboard.writeText(displayedText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleDownloadTxt = () => {
    if (!displayedText) return;
    const filename =
      previewMode === 'qa' ? 'raw2dataset_qa.txt' : 'raw2dataset_content.txt';
    downloadTextFile(displayedText, filename, 'text/plain;charset=utf-8');
    setNotice(`Downloaded ${filename}.`);
  };

  const handleDownloadQaJsonl = () => {
    if (qaPairs.length === 0) return;
    downloadTextFile(
      formatQaAsJsonl(qaPairs),
      'raw2dataset_qa.jsonl',
      'application/x-ndjson;charset=utf-8'
    );
    setNotice(`Downloaded raw2dataset_qa.jsonl with ${qaPairs.length} pairs.`);
  };

  const handleLoadQaIntoTable = async () => {
    if (qaPairs.length === 0) return;
    setBusy(true, `Loading ${qaPairs.length} Q&A pairs into DuckDB table.`);
    setError(null);
    try {
      const qaRows = qaPairs.map((p, idx) => ({
        pair_index: idx + 1,
        section: p.section,
        question: p.question,
        answer: p.answer,
        image_caption: p.images[0]?.caption ?? '',
        image_url: p.images[0]?.url ?? '',
      }));
      clearScannedPage();
      const res = await loadJsonRows(qaRows);
      setDatasetLoaded({
        columns: res.columns,
        rawRowCount: res.rawRowCount,
        loadMs: res.loadMs,
        sourceType: 'text',
        sourceLabel: `${qaPairs.length} Q&A pairs`,
        keepImages: qaOptions.includeImages,
      });
      setPreviewMode('table');
      setNotice(
        `Loaded ${res.rawRowCount} Q&A pairs into DuckDB for Table, CSV, Parquet, JSON, Excel, and SQL export.`
      );
    } catch (err) {
      setError(
        err instanceof Error ? `Could not load Q&A pairs. ${err.message}` : 'Load failed.'
      );
    } finally {
      setBusy(false);
    }
  };

  const statsLabel =
    previewMode === 'qa'
      ? `${qaPairs.length} Q&A pairs`
      : useDocumentSource && fullDocument
        ? `${fullDocument.sectionCount} sections, ${fullDocument.wordCount.toLocaleString()} words, ${fullDocument.imageCount} images`
        : `${effectiveRows.length} records, ${displayedText.length.toLocaleString()} chars`;

  return (
    <section
      aria-label={previewMode === 'qa' ? 'Q&A pairs preview' : 'Raw text preview'}
      className="overflow-hidden rounded-2xl border border-[#272727] bg-[#181818]"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <PreviewModeSwitcher />
          <span className="caption-5 font-mono text-[#A1A1AA]">{statsLabel}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {previewMode === 'qa' && (
            <button
              type="button"
              disabled={qaPairs.length === 0}
              onClick={handleLoadQaIntoTable}
              className="button-xsm inline-flex items-center gap-1 rounded-lg border border-[#313131] bg-[#272727] px-3 py-2 text-white transition duration-300 hover:bg-[#313131] disabled:opacity-40"
            >
              <Table size={14} />
              <span>Load Q&A into Table</span>
            </button>
          )}
          <button
            type="button"
            disabled={!displayedText}
            onClick={handleCopy}
            className="button-xsm inline-flex items-center gap-1 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white transition duration-300 hover:bg-[#272727] disabled:opacity-40"
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
          <button
            type="button"
            disabled={!displayedText}
            onClick={handleDownloadTxt}
            className="button-xsm inline-flex items-center gap-1 rounded-lg bg-white px-3 py-2 text-[#181818] transition duration-300 hover:bg-[#E5E5E5] disabled:opacity-40"
          >
            <DownloadSimple size={14} />
            <span>Download TXT</span>
          </button>
          {previewMode === 'qa' && (
            <button
              type="button"
              disabled={qaPairs.length === 0}
              onClick={handleDownloadQaJsonl}
              className="button-xsm inline-flex items-center gap-1 rounded-lg border border-[#313131] bg-[#272727] px-3 py-2 text-white transition duration-300 hover:bg-[#313131] disabled:opacity-40"
            >
              <DownloadSimple size={14} />
              <span>JSONL</span>
            </button>
          )}
        </div>
      </div>

      <div className="h-px bg-[#272727]" />

      {/* Controls */}
      {previewMode === 'raw' ? (
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <label className="caption-4 inline-flex items-center gap-2 text-[#E4E4E7]">
            <input
              type="checkbox"
              checked={qaOptions.includeImages}
              onChange={(e) => updateQaOptions({ includeImages: e.target.checked })}
              className="h-4 w-4 rounded border-[#313131] accent-[#3B82F6]"
            />
            <span>Include image links and captions</span>
          </label>
          <input
            type="text"
            value={qaOptions.keywordFilter}
            onChange={(e) => updateQaOptions({ keywordFilter: e.target.value })}
            placeholder="Filter by keyword"
            className="caption-4 min-w-[200px] flex-1 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-1 text-white placeholder:text-[#71717A] outline-none focus-visible:border-[#3B82F6]"
          />
        </div>
      ) : (
        <div className="space-y-3 px-4 py-3">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1">
              <label htmlFor="qa-preset" className="caption-5 block text-[#A1A1AA]">
                Format preset
              </label>
              <select
                id="qa-preset"
                value={preset}
                onChange={(e) =>
                  applyPreset(e.target.value as 'quotes' | 'triple' | 'labeled' | 'custom')
                }
                className="caption-4 w-full rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white outline-none focus-visible:border-[#3B82F6]"
              >
                <option value="quotes">Quotes (&quot;Q&quot; : &quot;A&quot;)</option>
                <option value="triple">Triple quotes (&quot;&quot;&quot;Q&quot;&quot;&quot; : &quot;&quot;&quot;A&quot;&quot;&quot;)</option>
                <option value="labeled">Labeled (Q: / A:)</option>
                <option value="custom">Custom</option>
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="qa-quote" className="caption-5 block text-[#A1A1AA]">
                Quote wrapper
              </label>
              <select
                id="qa-quote"
                value={qaOptions.quoteWrapper}
                onChange={(e) => {
                  setPreset('custom');
                  updateQaOptions({ quoteWrapper: e.target.value as QuoteWrapperMode });
                }}
                className="caption-4 w-full rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white outline-none focus-visible:border-[#3B82F6]"
              >
                <option value="none">None</option>
                <option value="double">Double quotes (&quot;...&quot;)</option>
                <option value="triple">Triple quotes (&quot;&quot;&quot;...&quot;&quot;&quot;)</option>
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="qa-pair-sep" className="caption-5 block text-[#A1A1AA]">
                Q and A separator
              </label>
              <input
                id="qa-pair-sep"
                type="text"
                value={qaOptions.pairSeparator}
                onChange={(e) => {
                  setPreset('custom');
                  updateQaOptions({ pairSeparator: e.target.value });
                }}
                placeholder=" :  or \n"
                className="caption-4 w-full rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 font-mono text-white outline-none focus-visible:border-[#3B82F6]"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="qa-rec-delim" className="caption-5 block text-[#A1A1AA]">
                Record delimiter
              </label>
              <input
                id="qa-rec-delim"
                type="text"
                value={qaOptions.recordDelimiter}
                onChange={(e) => {
                  setPreset('custom');
                  updateQaOptions({ recordDelimiter: e.target.value });
                }}
                placeholder='\n---\n or \n"""\n'
                className="caption-4 w-full rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 font-mono text-white outline-none focus-visible:border-[#3B82F6]"
              />
            </div>
          </div>

          <div className="grid gap-2 sm:grid-cols-[120px_150px_1fr_auto] sm:items-end">
            <div className="space-y-1">
              <label htmlFor="qa-min-words" className="caption-5 block text-[#A1A1AA]">
                Min words
              </label>
              <input
                id="qa-min-words"
                type="number"
                min={0}
                value={qaOptions.minAnswerWords}
                onChange={(e) =>
                  updateQaOptions({ minAnswerWords: Math.max(0, Number(e.target.value) || 0) })
                }
                className="caption-4 w-full rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 font-mono text-white outline-none focus-visible:border-[#3B82F6]"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="qa-max-chars" className="caption-5 block text-[#A1A1AA]">
                Max chunk chars
              </label>
              <input
                id="qa-max-chars"
                type="number"
                min={0}
                step={200}
                value={qaOptions.maxChunkChars}
                onChange={(e) =>
                  updateQaOptions({ maxChunkChars: Math.max(0, Number(e.target.value) || 0) })
                }
                placeholder="0 for full"
                className="caption-4 w-full rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 font-mono text-white outline-none focus-visible:border-[#3B82F6]"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="qa-keyword" className="caption-5 block text-[#A1A1AA]">
                Keyword constraint
              </label>
              <input
                id="qa-keyword"
                type="text"
                value={qaOptions.keywordFilter}
                onChange={(e) => updateQaOptions({ keywordFilter: e.target.value })}
                placeholder="Optional word to keep matching sections"
                className="caption-4 w-full rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white placeholder:text-[#71717A] outline-none focus-visible:border-[#3B82F6]"
              />
            </div>

            <label className="caption-4 inline-flex h-9 items-center gap-2 whitespace-nowrap rounded-lg border border-[#272727] bg-[#1F1F1F] px-3 text-[#E4E4E7]">
              <input
                type="checkbox"
                checked={qaOptions.includeImages}
                onChange={(e) => updateQaOptions({ includeImages: e.target.checked })}
                className="h-4 w-4 rounded border-[#313131] accent-[#3B82F6]"
              />
              <span>Images</span>
            </label>
          </div>
        </div>
      )}

      <div className="h-px bg-[#272727]" />

      {/* Extracted image strip when present in raw text view */}
      {previewMode === 'raw' && qaOptions.includeImages && docImages.length > 0 && (
        <>
          <div className="flex gap-2 overflow-x-auto bg-[#181818] px-4 py-3">
            {docImages.map((img, idx) => (
              <a
                key={`${img.url}-${idx}`}
                href={img.url}
                target="_blank"
                rel="noopener noreferrer"
                title={img.caption || img.url}
                className="flex w-28 shrink-0 flex-col gap-1 rounded-lg border border-[#272727] bg-[#1F1F1F] p-1 transition hover:border-[#313131]"
              >
                <div className="flex h-16 w-full items-center justify-center overflow-hidden rounded bg-[#F4F4F5] p-1">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={img.url}
                    alt={img.caption || 'Extracted page image'}
                    loading="lazy"
                    className="max-h-full max-w-full object-contain"
                    onError={(e) => {
                      (e.currentTarget as HTMLImageElement).style.display = 'none';
                    }}
                  />
                </div>
                <span className="caption-5 truncate px-1 text-[#A1A1AA]">
                  {img.caption || 'Image'}
                </span>
              </a>
            ))}
          </div>
          <div className="h-px bg-[#272727]" />
        </>
      )}

      {/* Formatted text output */}
      <pre className="max-h-[520px] overflow-auto whitespace-pre-wrap break-words bg-[#000000] p-4 font-mono text-xs text-[#E4E4E7]">
        {displayedText || 'No matching text extracted yet. Load a page or adjust the keyword constraint.'}
      </pre>
    </section>
  );
}
