'use client';

import { useRef, useState } from 'react';
import {
  FileText,
  FolderOpen,
  Globe,
  Images,
  Lightning,
  MagicWand,
  Sparkle,
  UploadSimple,
} from '@phosphor-icons/react';
import { useDatasetStore } from '@/store/useDatasetStore';
import {
  generateMillionRowBenchmark,
  loadJsonRows,
  loadRawTextCsv,
  loadRawTextWithRegex,
  loadUploadedFile,
} from '@/lib/duckdb/client';
import { buildGatekeptFilenames, buildGatekeptTextSample } from '@/lib/privacy/gatekeeper';
import {
  applyRegexLabels,
  filesToImageEntries,
  readDroppedEntries,
  resizeImageToBase64,
  revokeImageUrls,
} from '@/lib/images/imageUtils';
import type {
  ExtractionMode,
  FullDocumentExtract,
  LocalImageEntry,
  RenderMode,
  ScannedDatasetSection,
} from '@/types/dataset';
import { formatDuration, makeId } from '@/lib/utils';

const DEMO_URLS = [
  { label: 'Wikipedia AI', url: 'https://en.wikipedia.org/wiki/Artificial_intelligence', mode: 'auto' as ExtractionMode },
  { label: 'Books store', url: 'https://books.toscrape.com/', mode: 'list' as ExtractionMode },
  { label: 'Quotes catalog', url: 'https://quotes.toscrape.com/', mode: 'list' as ExtractionMode },
  { label: 'JS SPA demo', url: 'https://quotes.toscrape.com/js/', mode: 'list' as ExtractionMode },
  {
    label: 'Book detail page',
    url: 'https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html',
    mode: 'detail' as ExtractionMode,
  },
];

const BATCH_DEMO_URLS = [
  'https://books.toscrape.com/',
  'https://quotes.toscrape.com/',
  'https://quotes.toscrape.com/js/',
].join('\n');

const WIKI_BATCH_DEMO_URLS = [
  'https://en.wikipedia.org/wiki/Artificial_intelligence',
  'https://en.wikipedia.org/wiki/Machine_learning',
  'https://en.wikipedia.org/wiki/Neural_network_(machine_learning)',
  'https://en.wikipedia.org/wiki/Large_language_model',
  'https://en.wikipedia.org/wiki/DuckDB',
].join('\n');

const SAMPLE_NGINX_LOGS = `198.51.100.10 - alice [23/Dec/2026:09:12:04 +0000] "GET /api/products HTTP/1.1" 200 1842
203.0.113.42 - bob [23/Dec/2026:09:12:09 +0000] "POST /api/checkout HTTP/1.1" 500 312
198.51.100.25 - - [23/Dec/2026:09:12:15 +0000] "GET /images/shoe.png HTTP/1.1" 200 44910
192.0.2.88 - carol@acme.org [23/Dec/2026:09:12:20 +0000] "GET /pricing HTTP/1.1" 404 198
198.51.100.77 - dave [23/Dec/2026:09:12:25 +0000] "DELETE /api/session HTTP/1.1" 200 64`;

const SAMPLE_APP_LOGS = `2026-12-23 09:00:01 [INFO] Worker started on node alpha (email: ops@example.com)
2026-12-23 09:00:14 [WARN] High latency detected on /search (420ms)
2026-12-23 09:00:29 [ERROR] Payment webhook timeout for order 98765432101
2026-12-23 09:01:02 [INFO] Cache warmed: 14,200 keys loaded
2026-12-23 09:01:18 [ERROR] Database pool saturated (+1-415-555-0199)`;

export function InputHub() {
  const activeTab = useDatasetStore((s) => s.activeTab);
  const setActiveTab = useDatasetStore((s) => s.setActiveTab);
  const isBusy = useDatasetStore((s) => s.isBusy);
  const rawTextDraft = useDatasetStore((s) => s.rawTextDraft);
  const setRawTextDraft = useDatasetStore((s) => s.setRawTextDraft);
  const localImages = useDatasetStore((s) => s.localImages);
  const visionEnabled = useDatasetStore((s) => s.visionEnabled);
  const columns = useDatasetStore((s) => s.columns);
  const previewRows = useDatasetStore((s) => s.previewRows);

  const setBusy = useDatasetStore((s) => s.setBusy);
  const setError = useDatasetStore((s) => s.setError);
  const setNotice = useDatasetStore((s) => s.setNotice);
  const setDatasetLoaded = useDatasetStore((s) => s.setDatasetLoaded);
  const setPrivacyAudit = useDatasetStore((s) => s.setPrivacyAudit);
  const setSelectorBlueprint = useDatasetStore((s) => s.setSelectorBlueprint);
  const setRegexBlueprint = useDatasetStore((s) => s.setRegexBlueprint);
  const setScannedPage = useDatasetStore((s) => s.setScannedPage);
  const clearScannedPage = useDatasetStore((s) => s.clearScannedPage);
  const setFullDocument = useDatasetStore((s) => s.setFullDocument);
  const setEngineMeta = useDatasetStore((s) => s.setEngineMeta);
  const setPreviewMode = useDatasetStore((s) => s.setPreviewMode);
  const scrapeEngineMode = useDatasetStore((s) => s.scrapeEngineMode);
  const setScrapeEngineMode = useDatasetStore((s) => s.setScrapeEngineMode);
  const setLocalImages = useDatasetStore((s) => s.setLocalImages);

  const [urlInput, setUrlInput] = useState('https://books.toscrape.com/');
  const [urlMode, setUrlMode] = useState<'single' | 'batch'>('single');
  const [batchUrlsText, setBatchUrlsText] = useState(BATCH_DEMO_URLS);
  const [renderMode, setRenderMode] = useState<RenderMode>('auto');
  const [maxPages, setMaxPages] = useState<number>(1);
  const [extractionMode, setExtractionMode] = useState<ExtractionMode>('auto');
  const [desiredColumns, setDesiredColumns] = useState('');
  const [textParseMode, setTextParseMode] = useState<'regex' | 'csv'>('regex');
  const [fallbackHint, setFallbackHint] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchReport, setBatchReport] = useState<
    Array<{
      url: string;
      status: 'ok' | 'failed' | 'cancelled';
      rows: number;
      ms: number;
      browser?: boolean;
    }>
  >([]);

  const batchAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imgFilesInputRef = useRef<HTMLInputElement>(null);
  const imgFolderInputRef = useRef<HTMLInputElement>(null);

  const loadImagesIntoDuckDB = async (entries: LocalImageEntry[], label: string) => {
    const rows = entries.map((e) => ({
      image_file: e.filename,
      label: e.label,
      folder: e.folder,
      size_kb: e.sizeKb,
      alt_text: e.altText ?? null,
    }));
    const res = await loadJsonRows(rows);
    const cols = res.columns.map((c) => ({
      ...c,
      targetType: c.outputName === 'image_file' ? ('IMAGE' as const) : c.targetType,
      role:
        c.outputName === 'image_file'
          ? ('image' as const)
          : c.outputName === 'label'
            ? ('label' as const)
            : c.role,
    }));
    setDatasetLoaded({
      columns: cols,
      rawRowCount: res.rawRowCount,
      loadMs: res.loadMs,
      sourceType: 'images',
      sourceLabel: label,
      keepImages: true,
      imageLabelMode: true,
    });
  };

  const handleFileSelected = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true, `Streaming ${file.name} into DuckDB.`);
    setError(null);
    setNotice(null);
    setFallbackHint(null);

    try {
      const ext = file.name.split('.').pop()?.toLowerCase();
      if (ext === 'txt' || ext === 'log') {
        const text = await file.text();
        setRawTextDraft(text.slice(0, 500000));
        setBusy(false);
        setNotice(`Loaded ${file.name} into the text editor. Select Parse text to build columns.`);
        return;
      }

      const res = await loadUploadedFile(file);
      clearScannedPage();
      setSelectorBlueprint(null, null, '');
      setRegexBlueprint(null);
      setPrivacyAudit({
        mode: 'none',
        rowsSent: 0,
        bytesSent: 0,
        piiRedactedCount: 0,
        lastPayloadPreview: 'Local file handle load completed. Zero bytes left the browser.',
      });
      setDatasetLoaded({
        columns: res.columns,
        rawRowCount: res.rawRowCount,
        loadMs: res.loadMs,
        sourceType: 'file',
        sourceLabel: file.name,
      });
      setNotice(
        `Loaded ${res.rawRowCount.toLocaleString()} rows locally in ${formatDuration(res.loadMs)}.`
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? `File load failed. ${err.message}`
          : 'File load failed. Check the file format and try again.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleMillionRowBenchmark = async () => {
    setBusy(true, 'Generating 1,000,000 sample rows locally.');
    setError(null);
    setNotice(null);
    try {
      const res = await generateMillionRowBenchmark();
      clearScannedPage();
      setSelectorBlueprint(null, null, '');
      setRegexBlueprint(null);
      setPrivacyAudit({
        mode: 'none',
        rowsSent: 0,
        bytesSent: 0,
        piiRedactedCount: 0,
        lastPayloadPreview: 'Generated 1,000,000 rows locally via DuckDB generate_series. Zero bytes left the browser.',
      });
      setDatasetLoaded({
        columns: res.columns,
        rawRowCount: res.rawRowCount,
        loadMs: res.loadMs,
        sourceType: 'benchmark',
        sourceLabel: 'generate_series(1, 1000000)',
        keepImages: true,
      });
      setNotice(
        `Generated 1,000,000 sample rows locally in ${formatDuration(res.loadMs)}.`
      );
    } catch (err) {
      setError(
        err instanceof Error ? `Benchmark failed. ${err.message}` : 'Benchmark generation failed.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleParseRawText = async () => {
    const text = rawTextDraft.trim();
    if (!text) return;

    setError(null);
    setNotice(null);

    if (textParseMode === 'csv') {
      setBusy(true, 'Detecting delimited schema locally.');
      try {
        const res = await loadRawTextCsv(text);
        clearScannedPage();
        setRegexBlueprint(null);
        setSelectorBlueprint(null, null, '');
        setDatasetLoaded({
          columns: res.columns,
          rawRowCount: res.rawRowCount,
          loadMs: res.loadMs,
          sourceType: 'text',
          sourceLabel: 'Delimited text',
        });
        setNotice(`Parsed ${res.rawRowCount.toLocaleString()} rows locally.`);
      } catch (err) {
        setError(
          err instanceof Error ? `CSV parsing failed. ${err.message}` : 'CSV parsing failed.'
        );
      } finally {
        setBusy(false);
      }
      return;
    }

    setBusy(true, 'Compiling RE2 regex from up to 5 masked lines.');
    try {
      const gatekept = buildGatekeptTextSample(text, 5, 3000);
      setPrivacyAudit(gatekept.audit);

      const resp = await fetch('/api/compile-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'text-regex',
          lines: gatekept.lines,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Regex compilation failed.');

      const res = await loadRawTextWithRegex(text, data.pattern, data.groupNames ?? ['field_1']);
      clearScannedPage();
      setSelectorBlueprint(null, null, '');
      setRegexBlueprint({
        pattern: data.pattern,
        groupNames: data.groupNames ?? ['field_1'],
        source: data.provider === 'heuristic' ? 'heuristic' : 'ai',
      });
      setDatasetLoaded({
        columns: res.columns,
        rawRowCount: res.rawRowCount,
        loadMs: res.loadMs,
        sourceType: 'text',
        sourceLabel: 'Parsed text (RE2)',
      });
      setNotice(
        `Extracted ${res.rawRowCount.toLocaleString()} rows in ${formatDuration(res.loadMs)}.`
      );
    } catch (err) {
      setError(
        err instanceof Error ? `Text parsing failed. ${err.message}` : 'Text parsing failed.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleScrape = async (targetUrl?: string, forcedMode?: ExtractionMode) => {
    const url = (targetUrl ?? urlInput).trim();
    const modeToUse = forcedMode ?? extractionMode;
    if (!url) return;
    setUrlInput(url);
    if (forcedMode) setExtractionMode(forcedMode);

    setBusy(true, `Reading page content from ${url}.`);
    setError(null);
    setNotice(null);
    setFallbackHint(null);

    try {
      const resp = await fetch('/api/scrape', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url,
          desiredColumns: desiredColumns.trim() || undefined,
          extractionMode: modeToUse,
          engineMode: scrapeEngineMode,
          renderMode,
          maxPages,
        }),
      });
      const data = await resp.json();

      if (data.fallbackMode === 'jina-markdown' && data.markdown) {
        setRawTextDraft(data.markdown);
        setFallbackHint(
          `${data.blockedReason ?? 'Direct HTML fetch was blocked.'} Markdown content was loaded into the Files and text tab.`
        );
        return;
      }

      if (!resp.ok || data.fallbackMode === 'paste-required') {
        setFallbackHint(
          data.error || data.blockedReason || 'Could not extract structured data from this URL.'
        );
        setError(data.error || 'Extraction failed.');
        return;
      }

      const rows = (data.rows ?? []) as Record<string, unknown>[];
      if (Array.isArray(data.sections) && data.sections.length > 0 && data.activeSectionId) {
        setScannedPage(data.sections, data.activeSectionId);
      } else {
        clearScannedPage();
      }
      setFullDocument(data.fullDocument ?? null);
      setEngineMeta(
        data.engineStats ?? null,
        data.framingSummary ?? null,
        Array.isArray(data.recommendedRegexPresets) ? data.recommendedRegexPresets : []
      );
      if (data.recommendedView === 'raw' || data.recommendedView === 'qa' || data.recommendedView === 'table') {
        setPreviewMode(data.recommendedView);
      }
      const res = await loadJsonRows(rows);
      setRegexBlueprint(null);
      setSelectorBlueprint(
        data.blueprint ?? null,
        data.skeletonStats ?? null,
        data.skeletonPreview ?? ''
      );
      setPrivacyAudit(
        scrapeEngineMode === 'no-ai'
          ? {
              mode: 'none',
              rowsSent: 0,
              bytesSent: 0,
              piiRedactedCount: 0,
              lastPayloadPreview:
                'No AI mode active. Full page parsed deterministically by Advanced DOM Engine with zero external AI calls.',
            }
          : {
              mode: 'html-skeleton',
              rowsSent: 1,
              bytesSent: data.skeletonStats?.skeletonBytes ?? 0,
              piiRedactedCount: 0,
              lastPayloadPreview: data.skeletonPreview || 'Compact framing brief sent to AI',
            }
      );
      setDatasetLoaded({
        columns: res.columns,
        rawRowCount: res.rawRowCount,
        loadMs: res.loadMs,
        sourceType: 'url',
        sourceLabel: data.finalUrl || url,
        keepImages: true,
      });
      const summaryText =
        typeof data.framingSummary === 'string' && data.framingSummary.trim()
          ? data.framingSummary.trim()
          : `Extracted ${res.rawRowCount} rows using ${data.provider}.`;
      setNotice(summaryText);
    } catch (err) {
      setError(
        err instanceof Error
          ? `Extraction failed. ${err.message}`
          : 'Extraction failed. Check the URL and try again.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleBatchScrape = async () => {
    const rawLines = batchUrlsText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^https?:\/\//i.test(l));
    const uniqueUrls = Array.from(new Set(rawLines)).slice(0, 15);
    if (uniqueUrls.length === 0) {
      setError('Paste at least one valid http or https URL (one per line).');
      return;
    }

    setError(null);
    setNotice(null);
    setFallbackHint(null);
    setBatchReport([]);
    setBatchRunning(true);

    const controller = new AbortController();
    batchAbortRef.current = controller;

    const sectionMap = new Map<string, ScannedDatasetSection>();
    const rowSeen = new Map<string, Set<string>>();
    const docSections: FullDocumentExtract['sections'] = [];
    const report: Array<{
      url: string;
      status: 'ok' | 'failed' | 'cancelled';
      rows: number;
      ms: number;
      browser?: boolean;
    }> = [];
    let totalParseMs = 0;
    let totalHtmlBytes = 0;
    let totalPagesScraped = 0;
    let anyBrowser = false;
    let anyHydration = false;
    let primarySectionId = '';
    const failedUrls: string[] = [];
    let wasCancelled = false;

    try {
      for (let i = 0; i < uniqueUrls.length; i += 1) {
        if (controller.signal.aborted) {
          wasCancelled = true;
          report.push({ url: uniqueUrls[i], status: 'cancelled', rows: 0, ms: 0 });
          continue;
        }
        const u = uniqueUrls[i];
        const reqStart = performance.now();
        setBusy(true, `Extracting ${i + 1} of ${uniqueUrls.length}: ${u}`);
        try {
          const resp = await fetch('/api/scrape', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              url: u,
              desiredColumns: desiredColumns.trim() || undefined,
              extractionMode,
              engineMode: scrapeEngineMode,
              renderMode,
              maxPages,
            }),
          });
          const data = await resp.json();
          const elapsedMs = Math.round(performance.now() - reqStart);
          if (!resp.ok || data.fallbackMode !== 'none' || !Array.isArray(data.sections)) {
            failedUrls.push(u);
            report.push({ url: u, status: 'failed', rows: 0, ms: elapsedMs });
            continue;
          }

          if (!primarySectionId && data.activeSectionId) {
            primarySectionId = data.activeSectionId;
          }
          totalParseMs += Number(data.engineStats?.parseMs ?? 0);
          totalHtmlBytes += Number(data.engineStats?.htmlBytes ?? 0);
          totalPagesScraped += Number(data.engineStats?.pagesScraped ?? 1);
          const usedBrowser = Boolean(data.engineStats?.renderedWithBrowser);
          if (usedBrowser) anyBrowser = true;
          if (data.engineStats?.hydrationExtracted) anyHydration = true;

          const activeDataSec =
            (data.sections as ScannedDatasetSection[]).find(
              (s) => s.id === (data.activeSectionId || primarySectionId)
            ) ?? (data.sections as ScannedDatasetSection[])[0];
          report.push({
            url: u,
            status: 'ok',
            rows: activeDataSec?.rowCount ?? 0,
            ms: elapsedMs,
            browser: usedBrowser,
          });

          for (const sec of data.sections as ScannedDatasetSection[]) {
            let target = sectionMap.get(sec.id);
            let seen = rowSeen.get(sec.id);
            if (!target) {
              target = {
                ...sec,
                rows: [],
                rowCount: 0,
                variables: [
                  ...sec.variables,
                  ...(sec.variables.some((v) => v.name === 'source_url')
                    ? []
                    : [
                        {
                          name: 'source_url',
                          section: sec.title,
                          sampleValue: u,
                          keep: true,
                          importance: 'medium' as const,
                          reason: 'Batch source URL',
                        },
                      ]),
                ],
              };
              seen = new Set<string>();
              sectionMap.set(sec.id, target);
              rowSeen.set(sec.id, seen);
            }

            for (const row of sec.rows) {
              if (target.rows.length >= 2000) break;
              const sig = JSON.stringify(row);
              if (seen!.has(sig)) continue;
              seen!.add(sig);
              target.rows.push({ ...row, source_url: u });
            }
            target.rowCount = target.rows.length;
          }

          if (data.fullDocument && Array.isArray(data.fullDocument.sections)) {
            const pageTitle =
              (typeof data.fullDocument.title === 'string' && data.fullDocument.title.trim()) ||
              new URL(u).hostname;
            for (const ds of data.fullDocument.sections) {
              docSections.push({
                ...ds,
                index: docSections.length,
                heading: ds.heading,
                sourceTitle: pageTitle,
              });
            }
          }
        } catch (err) {
          const elapsedMs = Math.round(performance.now() - reqStart);
          if (err instanceof DOMException && err.name === 'AbortError') {
            wasCancelled = true;
            report.push({ url: u, status: 'cancelled', rows: 0, ms: elapsedMs });
          } else {
            failedUrls.push(u);
            report.push({ url: u, status: 'failed', rows: 0, ms: elapsedMs });
          }
        }
      }

      setBatchReport(report);
      const mergedSections = Array.from(sectionMap.values());
      if (mergedSections.length === 0) {
        setError(
          wasCancelled
            ? 'Batch cancelled before any site finished extracting.'
            : 'Could not extract readable data from any of the provided URLs.'
        );
        return;
      }

      const activeSec =
        mergedSections.find((s) => s.id === primarySectionId) ?? mergedSections[0];
      const mergedDoc: FullDocumentExtract | null =
        docSections.length > 0
          ? {
              title: `Batch extract (${uniqueUrls.length - failedUrls.length} sites)`,
              url: uniqueUrls[0],
              sectionCount: docSections.length,
              wordCount: docSections.reduce((s, x) => s + x.wordCount, 0),
              imageCount: docSections.reduce((s, x) => s + x.images.length, 0),
              sections: docSections,
            }
          : null;

      const res = await loadJsonRows(activeSec.rows);
      setScannedPage(mergedSections, activeSec.id);
      setFullDocument(mergedDoc);
      setEngineMeta(
        {
          parseMs: Math.round(totalParseMs * 10) / 10,
          htmlBytes: totalHtmlBytes,
          sectionsFound: mergedSections.length,
          totalRowsExtracted: mergedSections.reduce((s, x) => s + x.rowCount, 0),
          wordCount: mergedDoc?.wordCount ?? 0,
          imageCount: sectionMap.get('images')?.rowCount ?? 0,
          linkCount: sectionMap.get('links')?.rowCount ?? 0,
          tableCount: 0,
          pagesScraped: totalPagesScraped,
          renderedWithBrowser: anyBrowser,
          hydrationExtracted: anyHydration,
        },
        `Merged ${uniqueUrls.length - failedUrls.length} sites (${totalPagesScraped} total pages) into ${activeSec.rowCount} rows.`,
        []
      );
      setPrivacyAudit(
        scrapeEngineMode === 'no-ai'
          ? {
              mode: 'none',
              rowsSent: 0,
              bytesSent: 0,
              piiRedactedCount: 0,
              lastPayloadPreview:
                'No AI mode. All batch URLs were extracted locally with the Advanced DOM Engine.',
            }
          : {
              mode: 'html-skeleton',
              rowsSent: 1,
              bytesSent: 0,
              piiRedactedCount: 0,
              lastPayloadPreview:
                'Compact per-page framing briefs sent to AI during batch scrape.',
            }
      );
      setDatasetLoaded({
        columns: res.columns,
        rawRowCount: res.rawRowCount,
        loadMs: res.loadMs,
        sourceType: 'url',
        sourceLabel: `${uniqueUrls.length - failedUrls.length} URLs batch`,
        keepImages: true,
      });
      setNotice(
        `${wasCancelled ? 'Batch stopped early. ' : ''}Extracted ${res.rawRowCount} rows from ${report.filter((r) => r.status === 'ok').length} sites (${totalPagesScraped} pages)${
          failedUrls.length > 0 ? `, ${failedUrls.length} skipped` : ''
        }.`
      );
    } finally {
      batchAbortRef.current = null;
      setBatchRunning(false);
      setBusy(false);
    }
  };

  const handleImageFiles = async (files: File[]) => {
    const entries = filesToImageEntries(files);
    if (entries.length === 0) {
      setError('No supported image files found in that selection.');
      return;
    }

    setBusy(true, `Indexing ${entries.length} local images.`);
    setError(null);
    setNotice(null);
    try {
      revokeImageUrls(localImages);
      clearScannedPage();
      setLocalImages(entries);
      await loadImagesIntoDuckDB(entries, `${entries.length} local images`);
      setNotice(`Indexed ${entries.length} local images.`);
    } catch (err) {
      setError(
        err instanceof Error ? `Image indexing failed. ${err.message}` : 'Image indexing failed.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCompileFilenameRegex = async () => {
    if (localImages.length === 0) return;
    setBusy(true, 'Compiling filename label pattern.');
    setError(null);
    try {
      const gatekept = buildGatekeptFilenames(
        localImages.map((e) => e.filename),
        5
      );
      setPrivacyAudit(gatekept.audit);

      const resp = await fetch('/api/compile-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'filename-regex',
          filenames: gatekept.samples,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Filename regex compilation failed.');

      const updated = applyRegexLabels(localImages, data.pattern);
      setLocalImages(updated);
      setRegexBlueprint({
        pattern: data.pattern,
        groupNames: ['label'],
        source: data.provider === 'heuristic' ? 'heuristic' : 'ai',
      });
      await loadImagesIntoDuckDB(updated, `${updated.length} images (regex labeled)`);
      setNotice(`Applied filename pattern to ${updated.length} images.`);
    } catch (err) {
      setError(
        err instanceof Error ? `Pattern labeling failed. ${err.message}` : 'Pattern labeling failed.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleVisionAutoLabel = async () => {
    const candidates = localImages.filter((e) => e.file).slice(0, 15);
    if (candidates.length === 0) return;

    setBusy(true, `Labeling ${candidates.length} images with Vision.`);
    setError(null);
    try {
      const payload = await Promise.all(
        candidates.map(async (img) => ({
          id: img.id,
          filename: img.filename,
          dataUrl: await resizeImageToBase64(img.file!, 512),
        }))
      );

      const resp = await fetch('/api/label-images', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ images: payload }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Vision labeling failed.');

      const map = new Map<string, string>(
        (data.labels as Array<{ id: string; label: string }>).map((x) => [x.id, x.label])
      );
      const updated = localImages.map((img) =>
        map.has(img.id) ? { ...img, label: map.get(img.id)! } : img
      );
      setLocalImages(updated);
      await loadImagesIntoDuckDB(updated, `${updated.length} images (Vision labeled)`);
      setNotice(`Labeled ${map.size} images with Gemini 3.5 Flash Lite.`);
    } catch (err) {
      setError(
        err instanceof Error ? `Vision labeling failed. ${err.message}` : 'Vision labeling failed.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handlePullScrapedImages = () => {
    const imgCol = columns.find((c) => c.targetType === 'IMAGE' || c.role === 'image');
    if (!imgCol || previewRows.length === 0) {
      setError('Extract a website with images first to queue them here.');
      return;
    }
    const lblCol = columns.find(
      (c) => c.outputName === 'title' || c.outputName === 'category' || c.role === 'label'
    );
    const rawEntries: Array<LocalImageEntry | null> = previewRows.map((row, idx) => {
      const remoteUrl = String(row[imgCol.outputName] ?? '').trim();
      if (!/^https?:\/\//i.test(remoteUrl)) return null;
      return {
        id: makeId('rimg'),
        filename: `web_img_${String(idx + 1).padStart(3, '0')}.jpg`,
        label: lblCol ? String(row[lblCol.outputName] ?? 'item').slice(0, 28) : 'web_item',
        folder: 'website',
        sizeKb: 0,
        remoteUrl,
        altText: lblCol ? String(row[lblCol.outputName] ?? '') : undefined,
      };
    });
    const remoteEntries = rawEntries.filter((x): x is LocalImageEntry => x !== null);
    setLocalImages(remoteEntries);
    setNotice(`Queued ${remoteEntries.length} remote images for ZIP export.`);
  };

  return (
    <section
      aria-label="Data source input"
      className="rounded-2xl border border-[#272727] bg-[#181818] p-4"
    >
      {/* Tabs + benchmark button */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Input source"
          className="flex flex-wrap gap-1 rounded-xl border border-[#272727] bg-[#1F1F1F] p-1"
        >
          {(
            [
              { id: 'url', label: 'Website', icon: Globe },
              { id: 'file', label: 'Files and text', icon: FileText },
              { id: 'images', label: 'Images', icon: Images },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={activeTab === id}
              onClick={() => setActiveTab(id)}
              className={`button-sm inline-flex items-center gap-2 rounded-lg px-3 py-2 transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] ${
                activeTab === id
                  ? 'bg-white text-[#181818]'
                  : 'text-[#D4D4D8] hover:text-white'
              }`}
            >
              <Icon size={16} weight="regular" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        <button
          type="button"
          disabled={isBusy}
          onClick={handleMillionRowBenchmark}
          className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:opacity-40"
        >
          <Lightning size={16} weight="regular" className="text-[#3B82F6]" />
          <span>Load 1M row sample</span>
        </button>
      </div>

      <div className="my-4 h-px bg-[#272727]" />

      {/* Website tab */}
      {activeTab === 'url' && (
        <div className="space-y-3">
          {/* Single vs Multi-URL toggle + Render Mode + Pagination */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="radiogroup"
              aria-label="URL count mode"
              className="flex items-center gap-1 rounded-xl border border-[#272727] bg-[#1F1F1F] p-1"
            >
              <button
                type="button"
                role="radio"
                aria-checked={urlMode === 'single'}
                onClick={() => setUrlMode('single')}
                className={`button-xsm rounded-lg px-3 py-1 transition duration-200 ${
                  urlMode === 'single' ? 'bg-white text-[#181818]' : 'text-[#D4D4D8] hover:text-white'
                }`}
              >
                Single URL
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={urlMode === 'batch'}
                onClick={() => setUrlMode('batch')}
                className={`button-xsm rounded-lg px-3 py-1 transition duration-200 ${
                  urlMode === 'batch' ? 'bg-white text-[#181818]' : 'text-[#D4D4D8] hover:text-white'
                }`}
              >
                Multi URL batch
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Render mode"
                value={renderMode}
                onChange={(e) => setRenderMode(e.target.value as RenderMode)}
                className="caption-4 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-1 text-white outline-none focus-visible:border-[#3B82F6]"
              >
                <option value="auto">Auto (Fast and JS)</option>
                <option value="browser">Full JS browser</option>
                <option value="fast">Fast HTTP only</option>
              </select>

              <select
                aria-label="Max pages to crawl"
                value={maxPages}
                onChange={(e) => setMaxPages(Number(e.target.value))}
                className="caption-4 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-1 text-white outline-none focus-visible:border-[#3B82F6]"
              >
                <option value={1}>1 page</option>
                <option value={3}>Up to 3 pages</option>
                <option value={5}>Up to 5 pages</option>
                <option value={10}>Up to 10 pages</option>
              </select>
            </div>
          </div>

          {urlMode === 'single' ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleScrape();
              }}
              className="grid gap-2 md:grid-cols-[minmax(0,1fr)_150px_220px_auto]"
            >
              <input
                type="url"
                required
                aria-label="Website URL"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="https://example.com/product-or-catalog"
                className="body-6 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white placeholder:text-[#71717A] outline-none transition duration-300 focus-visible:border-[#3B82F6] focus-visible:outline-2 focus-visible:outline-[#3B82F6]/30"
              />
              <select
                aria-label="Extraction mode"
                value={extractionMode}
                onChange={(e) => setExtractionMode(e.target.value as ExtractionMode)}
                className="body-6 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white outline-none focus-visible:outline-2 focus-visible:outline-[#3B82F6]"
              >
                <option value="auto">Auto detect</option>
                <option value="list">List items</option>
                <option value="detail">Page details</option>
              </select>
              <input
                type="text"
                aria-label="Desired columns"
                value={desiredColumns}
                onChange={(e) => setDesiredColumns(e.target.value)}
                placeholder="Optional columns"
                className="body-6 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white placeholder:text-[#71717A] outline-none transition duration-300 focus-visible:border-[#3B82F6] focus-visible:outline-2 focus-visible:outline-[#3B82F6]/30"
              />
              <button
                type="submit"
                disabled={isBusy || !urlInput.trim()}
                className="button-sm inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-white px-3 py-2 text-[#181818] transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#E5E5E5] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:opacity-40"
              >
                <Globe size={16} weight="regular" />
                <span>Extract data</span>
              </button>
            </form>
          ) : (
            <div className="space-y-2">
              <textarea
                aria-label="Multiple URLs, one per line"
                value={batchUrlsText}
                onChange={(e) => setBatchUrlsText(e.target.value)}
                rows={4}
                placeholder="Paste up to 15 URLs, one per line"
                className="caption-4 w-full resize-none rounded-lg border border-[#313131] bg-[#1F1F1F] p-3 font-mono text-white placeholder:text-[#71717A] outline-none focus-visible:border-[#3B82F6]"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={batchRunning}
                    onClick={() => setBatchUrlsText(BATCH_DEMO_URLS)}
                    className="caption-4 rounded-lg border border-[#272727] bg-[#1F1F1F] px-3 py-1 text-[#D4D4D8] hover:bg-[#272727] hover:text-white disabled:opacity-40"
                  >
                    Load 3 site batch demo
                  </button>
                  <button
                    type="button"
                    disabled={batchRunning}
                    onClick={() => {
                      setBatchUrlsText(WIKI_BATCH_DEMO_URLS);
                      setScrapeEngineMode('no-ai');
                    }}
                    className="caption-4 rounded-lg border border-[#272727] bg-[#1F1F1F] px-3 py-1 text-[#D4D4D8] hover:bg-[#272727] hover:text-white disabled:opacity-40"
                  >
                    Load 5 Wikipedia batch
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  {batchRunning && (
                    <button
                      type="button"
                      onClick={() => batchAbortRef.current?.abort()}
                      className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-[#FCA5A5] transition hover:bg-[#272727]"
                    >
                      <span>Cancel batch</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={isBusy || !batchUrlsText.trim()}
                    onClick={() => void handleBatchScrape()}
                    className="button-sm inline-flex items-center gap-2 rounded-lg bg-white px-3 py-2 text-[#181818] transition hover:bg-[#E5E5E5] disabled:opacity-40"
                  >
                    <Globe size={16} weight="regular" />
                    <span>Extract batch</span>
                  </button>
                </div>
              </div>

              {batchReport.length > 0 && (
                <div className="space-y-1 rounded-xl border border-[#272727] bg-[#1F1F1F] p-3">
                  <div className="flex items-center justify-between">
                    <span className="caption-5 text-[#A1A1AA]">
                      Batch summary ({batchReport.filter((r) => r.status === 'ok').length} of {batchReport.length} succeeded)
                    </span>
                    <button
                      type="button"
                      onClick={() => setBatchReport([])}
                      className="caption-5 text-[#A1A1AA] hover:text-white"
                    >
                      Dismiss
                    </button>
                  </div>
                  <div className="max-h-36 space-y-1 overflow-y-auto pt-1">
                    {batchReport.map((item) => (
                      <div
                        key={item.url}
                        className="caption-5 flex items-center justify-between gap-2 rounded-lg bg-[#181818] px-2 py-1"
                      >
                        <span className="truncate font-mono text-[#E4E4E7]" title={item.url}>
                          {item.url}
                        </span>
                        <span className="flex shrink-0 items-center gap-2 font-mono">
                          {item.browser && (
                            <span className="rounded bg-[#3B82F6]/20 px-2 py-0.5 text-[#93C5FD]">
                              JS DOM
                            </span>
                          )}
                          <span
                            className={
                              item.status === 'ok'
                                ? 'text-[#93C5FD]'
                                : item.status === 'cancelled'
                                  ? 'text-[#A1A1AA]'
                                  : 'text-[#FCA5A5]'
                            }
                          >
                            {item.status === 'ok'
                              ? `${item.rows} rows, ${item.ms} ms`
                              : item.status === 'cancelled'
                                ? 'Cancelled'
                                : 'Skipped'}
                          </span>
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="caption-5 text-[#A1A1AA]">Examples:</span>
              {DEMO_URLS.map((demo) => (
                <button
                  key={demo.url}
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleScrape(demo.url, demo.mode)}
                  className="caption-4 rounded-lg border border-[#272727] bg-[#1F1F1F] px-3 py-1 text-[#D4D4D8] transition duration-300 hover:border-[#313131] hover:bg-[#272727] hover:text-white focus-visible:outline-2 focus-visible:outline-[#3B82F6] disabled:opacity-40"
                >
                  {demo.label}
                </button>
              ))}
            </div>

            <div
              role="radiogroup"
              aria-label="Extraction engine mode"
              className="flex items-center gap-1 rounded-xl border border-[#272727] bg-[#1F1F1F] p-1"
            >
              <button
                type="button"
                role="radio"
                aria-checked={scrapeEngineMode === 'ai'}
                onClick={() => setScrapeEngineMode('ai')}
                className={`button-xsm rounded-lg px-3 py-1 transition duration-200 focus-visible:outline-2 focus-visible:outline-[#3B82F6] ${
                  scrapeEngineMode === 'ai'
                    ? 'bg-white text-[#181818]'
                    : 'text-[#D4D4D8] hover:text-white'
                }`}
              >
                AI framed
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={scrapeEngineMode === 'no-ai'}
                onClick={() => setScrapeEngineMode('no-ai')}
                className={`button-xsm rounded-lg px-3 py-1 transition duration-200 focus-visible:outline-2 focus-visible:outline-[#3B82F6] ${
                  scrapeEngineMode === 'no-ai'
                    ? 'bg-white text-[#181818]'
                    : 'text-[#D4D4D8] hover:text-white'
                }`}
              >
                No AI (Engine and Regex)
              </button>
            </div>
          </div>

          {fallbackHint && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#313131] bg-[#1F1F1F] px-4 py-3">
              <span className="caption-4 text-[#E4E4E7]">{fallbackHint}</span>
              <button
                type="button"
                onClick={() => setActiveTab('file')}
                className="button-xsm rounded-lg bg-white px-3 py-2 text-[#181818] transition duration-300 hover:bg-[#E5E5E5]"
              >
                Open text tab
              </button>
            </div>
          )}
        </div>
      )}

      {/* Files and text tab */}
      {activeTab === 'file' && (
        <div className="grid gap-4 lg:grid-cols-2">
          <button
            type="button"
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              void handleFileSelected(e.dataTransfer.files?.[0]);
            }}
            onClick={() => fileInputRef.current?.click()}
            className={`flex flex-col items-center justify-center rounded-xl border p-6 text-center transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] focus-visible:outline-2 focus-visible:outline-[#3B82F6] ${
              isDragging
                ? 'border-[#3B82F6] bg-[#272727]'
                : 'border-[#313131] bg-[#1F1F1F] hover:bg-[#272727]'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.tsv,.json,.jsonl,.ndjson,.parquet,.txt,.log"
              className="hidden"
              onChange={(e) => void handleFileSelected(e.target.files?.[0])}
            />
            <UploadSimple size={24} weight="regular" className="text-white" />
            <span className="title-4 mt-2 text-white">Drop a CSV, Parquet, JSON, or log file</span>
            <span className="caption-5 mt-1 text-[#A1A1AA]">
              Streamed straight into browser DuckDB with zero server upload.
            </span>
          </button>

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="caption-5 text-[#A1A1AA]">Samples:</span>
                <button
                  type="button"
                  onClick={() => {
                    setRawTextDraft(SAMPLE_NGINX_LOGS);
                    setTextParseMode('regex');
                  }}
                  className="caption-4 rounded-lg border border-[#272727] bg-[#1F1F1F] px-2 py-1 text-[#D4D4D8] hover:bg-[#272727] hover:text-white"
                >
                  Nginx logs
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setRawTextDraft(SAMPLE_APP_LOGS);
                    setTextParseMode('regex');
                  }}
                  className="caption-4 rounded-lg border border-[#272727] bg-[#1F1F1F] px-2 py-1 text-[#D4D4D8] hover:bg-[#272727] hover:text-white"
                >
                  App logs
                </button>
              </div>
              <select
                aria-label="Text parse mode"
                value={textParseMode}
                onChange={(e) => setTextParseMode(e.target.value as 'regex' | 'csv')}
                className="caption-4 rounded-lg border border-[#313131] bg-[#1F1F1F] px-2 py-1 text-white outline-none focus-visible:outline-2 focus-visible:outline-[#3B82F6]"
              >
                <option value="regex">Regex parser</option>
                <option value="csv">CSV sniffer</option>
              </select>
            </div>
            <textarea
              aria-label="Raw text input"
              value={rawTextDraft}
              onChange={(e) => setRawTextDraft(e.target.value)}
              rows={4}
              placeholder="Paste raw logs, delimited rows, or copied page text"
              className="caption-5 w-full resize-none rounded-lg border border-[#313131] bg-[#1F1F1F] p-3 font-mono text-white placeholder:text-[#71717A] outline-none focus-visible:border-[#3B82F6] focus-visible:outline-2 focus-visible:outline-[#3B82F6]/30"
            />
            <button
              type="button"
              disabled={isBusy || !rawTextDraft.trim()}
              onClick={handleParseRawText}
              className="button-sm inline-flex items-center justify-center gap-2 self-end rounded-lg bg-white px-3 py-2 text-[#181818] transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#E5E5E5] focus-visible:outline-2 focus-visible:outline-[#3B82F6] active:scale-[0.98] disabled:opacity-40"
            >
              <MagicWand size={16} weight="regular" />
              <span>Parse text</span>
            </button>
          </div>
        </div>
      )}

      {/* Images tab */}
      {activeTab === 'images' && (
        <div className="space-y-3">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={async (e) => {
              e.preventDefault();
              setIsDragging(false);
              const files = await readDroppedEntries(e.dataTransfer);
              await handleImageFiles(files);
            }}
            className={`flex flex-col items-center justify-center rounded-xl border p-6 text-center transition duration-300 ${
              isDragging
                ? 'border-[#3B82F6] bg-[#272727]'
                : 'border-[#313131] bg-[#1F1F1F]'
            }`}
          >
            <input
              ref={imgFilesInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={(e) => void handleImageFiles(Array.from(e.target.files ?? []))}
            />
            <input
              ref={imgFolderInputRef}
              type="file"
              webkitdirectory=""
              multiple
              className="hidden"
              onChange={(e) => void handleImageFiles(Array.from(e.target.files ?? []))}
            />

            <Images size={24} weight="regular" className="text-white" />
            <p className="title-4 mt-2 text-white">
              Drop labeled folders or a batch of images
            </p>
            <p className="caption-5 mt-1 text-[#A1A1AA]">
              Subfolder names become labels automatically. You can edit any label inline in the preview table.
            </p>

            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => imgFolderInputRef.current?.click()}
                className="button-sm inline-flex items-center gap-2 rounded-lg bg-white px-3 py-2 text-[#181818] transition duration-300 hover:bg-[#E5E5E5] active:scale-[0.98]"
              >
                <FolderOpen size={16} weight="regular" />
                <span>Upload folder</span>
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => imgFilesInputRef.current?.click()}
                className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#272727] px-3 py-2 text-white transition duration-300 hover:bg-[#313131] active:scale-[0.98]"
              >
                <UploadSimple size={16} weight="regular" />
                <span>Upload images</span>
              </button>
              <button
                type="button"
                disabled={isBusy || columns.length === 0}
                onClick={handlePullScrapedImages}
                className="button-sm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#272727] px-3 py-2 text-white transition duration-300 hover:bg-[#313131] disabled:opacity-40"
              >
                <Globe size={16} weight="regular" />
                <span>Use extracted images</span>
              </button>
            </div>
          </div>

          {localImages.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#272727] bg-[#1F1F1F] px-4 py-3">
              <span className="caption-4 text-[#E4E4E7]">
                {localImages.length} images ready for preview and archive export.
              </span>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleCompileFilenameRegex}
                  className="button-xsm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#181818] px-3 py-2 text-white transition duration-300 hover:bg-[#272727] disabled:opacity-40"
                >
                  <MagicWand size={14} weight="regular" />
                  <span>Label from filenames</span>
                </button>
                <button
                  type="button"
                  disabled={isBusy || !localImages.some((i) => i.file)}
                  onClick={handleVisionAutoLabel}
                  title={
                    visionEnabled
                      ? 'Label up to 15 images per request using Gemini 3.5 Flash Lite'
                      : 'Add GOOGLE_GENERATIVE_AI_API_KEY to enable Vision labeling'
                  }
                  className="button-xsm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#181818] px-3 py-2 text-white transition duration-300 hover:bg-[#272727] disabled:opacity-40"
                >
                  <Sparkle size={14} weight="regular" />
                  <span>Vision label (up to 15)</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
