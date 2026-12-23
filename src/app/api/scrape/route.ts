import { NextResponse } from 'next/server';
import { generateObject } from 'ai';
import { z } from 'zod';
import { getRuleCompilerModel } from '@/lib/ai/provider';
import { assertSafePublicUrl, safeFetch, safeFetchHtml } from '@/lib/scraper/ssrfGuard';
import { runAdvancedDomEngine, type AdvancedDomEngineResult } from '@/lib/scraper/advancedDomEngine';
import {
  hasBrowserSupport,
  renderFullDomWithBrowser,
} from '@/lib/scraper/browserRenderer';
import { checkRateLimit } from '@/lib/server/rateLimit';
import { looksLikeEmptyJsShell } from '@/lib/scraper/hydrationExtractor';
import { heuristicCurateVariables } from '@/lib/scraper/pageScanner';
import { ALL_REGEX_PRESET_IDS } from '@/lib/text/regexToolkit';
import type {
  FullDocumentExtract,
  RenderMode,
  ScannedDatasetSection,
  SelectorBlueprint,
} from '@/types/dataset';

export const runtime = 'nodejs';

const ScrapeRequestSchema = z.object({
  url: z.string().min(4).max(2048),
  desiredColumns: z.string().max(400).optional(),
  extractionMode: z.enum(['auto', 'list', 'detail']).optional().default('auto'),
  engineMode: z.enum(['ai', 'no-ai']).optional().default('ai'),
  renderMode: z.enum(['auto', 'browser', 'fast']).optional().default('auto'),
  maxPages: z.number().int().min(1).max(10).optional().default(1),
});

async function tryJinaFallback(targetUrl: string): Promise<string | null> {
  try {
    const jinaUrl = `https://r.jina.ai/${targetUrl}`;
    const res = await safeFetch(jinaUrl, {
      timeoutMs: 10000,
      maxBytes: 2 * 1024 * 1024,
      accept: 'text/plain,text/markdown,*/*',
    });
    if (res.status >= 200 && res.status < 300) {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(res.body).trim();
      if (text.length > 80) return text;
    }
  } catch {
    // Jina fallback unavailable
  }
  return null;
}

async function fetchAndParseSinglePage(
  url: string,
  renderMode: RenderMode
): Promise<
  | {
      ok: true;
      finalUrl: string;
      status: number;
      engine: AdvancedDomEngineResult;
      renderedWithBrowser: boolean;
    }
  | { ok: false; reason: string; status?: number; ssrfBlocked?: boolean; captchaBlocked?: boolean }
> {
  const hasBrowser = hasBrowserSupport();

  if (renderMode === 'browser' && hasBrowser) {
    try {
      const rendered = await renderFullDomWithBrowser(url, { scrollPasses: 2, timeoutMs: 22000 });
      if (rendered.captchaBlocked) {
        return {
          ok: false,
          status: 403,
          captchaBlocked: true,
          reason: 'This site displays a CAPTCHA or human verification gate and cannot be scraped automatically.',
        };
      }
      const engine = runAdvancedDomEngine(rendered.html, rendered.finalUrl, {
        applyRegexClean: true,
      });
      engine.engineStats.renderedWithBrowser = true;
      return {
        ok: true,
        finalUrl: rendered.finalUrl,
        status: 200,
        engine,
        renderedWithBrowser: true,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Browser rendering failed.';
      if (/Blocked|private|loopback|internal|Invalid URL|credentials/i.test(msg)) {
        return { ok: false, reason: msg, ssrfBlocked: true };
      }
      // Fall through to HTTP fetch if browser failed unexpectedly
    }
  }

  let fetched: { finalUrl: string; status: number; html: string };
  try {
    fetched = await safeFetchHtml(url);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to fetch URL.';
    if (/Blocked|private|loopback|internal|Invalid URL|credentials/i.test(msg)) {
      return { ok: false, reason: msg, ssrfBlocked: true };
    }
    return { ok: false, reason: msg };
  }

  if (fetched.status === 403 || fetched.status === 429 || fetched.status >= 500) {
    return {
      ok: false,
      status: fetched.status,
      reason: `Target returned HTTP ${fetched.status}`,
    };
  }

  let engine = runAdvancedDomEngine(fetched.html, fetched.finalUrl, {
    applyRegexClean: true,
  });
  let renderedWithBrowser = false;

  // Smart auto-upgrade to local headless Chrome/Edge when HTML is an empty JS SPA shell!
  const catalogSec = engine.sections.find((s) => s.id === 'catalog');
  if (
    renderMode === 'auto' &&
    hasBrowser &&
    looksLikeEmptyJsShell(fetched.html, engine.engineStats.wordCount, catalogSec?.rowCount ?? 0)
  ) {
    try {
      const rendered = await renderFullDomWithBrowser(fetched.finalUrl, {
        scrollPasses: 2,
        timeoutMs: 22000,
      });
      if (rendered.captchaBlocked) {
        return {
          ok: false,
          status: 403,
          captchaBlocked: true,
          reason: 'This site displays a CAPTCHA or human verification gate and cannot be scraped automatically.',
        };
      }
      const browserEngine = runAdvancedDomEngine(rendered.html, rendered.finalUrl, {
        applyRegexClean: true,
      });
      if (
        browserEngine.engineStats.totalRowsExtracted > engine.engineStats.totalRowsExtracted ||
        browserEngine.engineStats.wordCount > engine.engineStats.wordCount
      ) {
        browserEngine.engineStats.renderedWithBrowser = true;
        engine = browserEngine;
        renderedWithBrowser = true;
      }
    } catch {
      // Keep fast HTTP result
    }
  }

  return {
    ok: true,
    finalUrl: fetched.finalUrl,
    status: fetched.status,
    engine,
    renderedWithBrowser,
  };
}

function mergeScrapedPages(
  pages: Array<{ url: string; engine: AdvancedDomEngineResult }>
): {
  sections: ScannedDatasetSection[];
  fullDocument: FullDocumentExtract | null;
  engineStats: AdvancedDomEngineResult['engineStats'];
  aiFramingBrief: AdvancedDomEngineResult['aiFramingBrief'];
} {
  if (pages.length === 1) {
    return {
      sections: pages[0].engine.sections,
      fullDocument: pages[0].engine.fullDocument,
      engineStats: pages[0].engine.engineStats,
      aiFramingBrief: pages[0].engine.aiFramingBrief,
    };
  }

  const sectionMap = new Map<string, ScannedDatasetSection>();
  const rowSeenMap = new Map<string, Set<string>>();

  const mergeDocSections: FullDocumentExtract['sections'] = [];
  let totalParseMs = 0;
  let totalHtmlBytes = 0;
  let anyBrowser = false;
  let anyHydration = false;

  pages.forEach((p, pageIdx) => {
    const pageNum = String(pageIdx + 1);
    totalParseMs += p.engine.engineStats.parseMs;
    totalHtmlBytes += p.engine.engineStats.htmlBytes;
    if (p.engine.engineStats.renderedWithBrowser) anyBrowser = true;
    if (p.engine.engineStats.hydrationExtracted) anyHydration = true;

    for (const sec of p.engine.sections) {
      let target = sectionMap.get(sec.id);
      let seen = rowSeenMap.get(sec.id);
      if (!target) {
        target = {
          ...sec,
          rows: [],
          rowCount: 0,
          variables: [
            ...sec.variables,
            {
              name: 'page_number',
              section: sec.title,
              sampleValue: '1',
              keep: true,
              importance: 'medium',
              reason: 'Pagination page index',
            },
          ],
        };
        seen = new Set<string>();
        sectionMap.set(sec.id, target);
        rowSeenMap.set(sec.id, seen);
      }

      for (const r of sec.rows) {
        if (target.rows.length >= 1000) break;
        const sig = JSON.stringify(r);
        if (seen!.has(sig)) continue;
        seen!.add(sig);
        target.rows.push({ ...r, page_number: pageNum });
      }
      target.rowCount = target.rows.length;
    }

    if (p.engine.fullDocument) {
      for (const ds of p.engine.fullDocument.sections) {
        mergeDocSections.push({
          ...ds,
          index: mergeDocSections.length,
          heading: `Page ${pageNum}: ${ds.heading}`,
        });
      }
    }
  });

  const sections = Array.from(sectionMap.values());
  const firstDoc = pages.find((p) => p.engine.fullDocument)?.engine.fullDocument;
  const fullDocument: FullDocumentExtract | null =
    mergeDocSections.length > 0 && firstDoc
      ? {
          title: firstDoc.title,
          url: firstDoc.url,
          sectionCount: mergeDocSections.length,
          wordCount: mergeDocSections.reduce((s, x) => s + x.wordCount, 0),
          imageCount: mergeDocSections.reduce((s, x) => s + x.images.length, 0),
          sections: mergeDocSections,
        }
      : null;

  const engineStats = {
    parseMs: Math.round(totalParseMs * 10) / 10,
    htmlBytes: totalHtmlBytes,
    sectionsFound: sections.length,
    totalRowsExtracted: sections.reduce((s, x) => s + x.rowCount, 0),
    wordCount: fullDocument?.wordCount ?? 0,
    imageCount: sectionMap.get('images')?.rowCount ?? 0,
    linkCount: sectionMap.get('links')?.rowCount ?? 0,
    tableCount: pages.reduce((s, p) => s + p.engine.engineStats.tableCount, 0),
    pagesScraped: pages.length,
    renderedWithBrowser: anyBrowser,
    hydrationExtracted: anyHydration,
  };

  return {
    sections,
    fullDocument,
    engineStats,
    aiFramingBrief: {
      title: pages[0].engine.aiFramingBrief.title,
      url: pages[0].url,
      isDetailPage: pages[0].engine.isDetailPage,
      wordCount: engineStats.wordCount,
      sectionCount: sections.length,
      imageCount: engineStats.imageCount,
      linkCount: engineStats.linkCount,
      tableCount: engineStats.tableCount,
      sectionSummaries: sections.map((s) => ({
        id: s.id,
        title: s.title,
        kind: s.kind,
        rowCount: s.rowCount,
        columns: s.variables.slice(0, 10).map((v) => v.name),
      })),
    },
  };
}

export async function POST(req: Request) {
  const rl = checkRateLimit(req, 'scrape', 25, 60_000);
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Please wait before extracting more pages.' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = ScrapeRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Please provide a valid URL.' }, { status: 400 });
  }

  const { desiredColumns, extractionMode, engineMode, renderMode, maxPages } = parsed.data;
  const targetUrl = parsed.data.url.trim();

  const first = await fetchAndParseSinglePage(targetUrl, renderMode);
  if (!first.ok) {
    if (first.ssrfBlocked) {
      return NextResponse.json({ error: first.reason }, { status: 400 });
    }
    if (first.captchaBlocked) {
      return NextResponse.json(
        {
          fallbackMode: 'paste-required',
          blockedReason: first.reason,
          error: first.reason,
        },
        { status: 403 }
      );
    }
    const markdown = await tryJinaFallback(targetUrl);
    if (markdown) {
      return NextResponse.json({
        fallbackMode: 'jina-markdown',
        blockedReason: first.reason,
        markdown: markdown.slice(0, 60000),
      });
    }
    return NextResponse.json(
      {
        fallbackMode: 'paste-required',
        blockedReason: first.reason,
        error: `${first.reason} Paste the page HTML or text into the Files and text tab.`,
      },
      { status: 502 }
    );
  }

  // Follow pagination links safely up to maxPages
  const scrapedPages: Array<{ url: string; engine: AdvancedDomEngineResult }> = [
    { url: first.finalUrl, engine: first.engine },
  ];
  const visited = new Set<string>([first.finalUrl.replace(/#.*$/, '')]);
  let nextUrl = first.engine.nextPageUrl;

  while (scrapedPages.length < maxPages && nextUrl) {
    const cleanNext = nextUrl.replace(/#.*$/, '');
    if (visited.has(cleanNext)) break;
    visited.add(cleanNext);

    try {
      await assertSafePublicUrl(nextUrl);
    } catch {
      break;
    }

    const nextPage = await fetchAndParseSinglePage(
      nextUrl,
      first.renderedWithBrowser ? 'browser' : renderMode
    );
    if (!nextPage.ok) break;
    scrapedPages.push({ url: nextPage.finalUrl, engine: nextPage.engine });
    visited.add(nextPage.finalUrl.replace(/#.*$/, ''));
    nextUrl = nextPage.engine.nextPageUrl;
  }

  const merged = mergeScrapedPages(scrapedPages);

  if (merged.sections.length === 0) {
    const markdown = await tryJinaFallback(first.finalUrl);
    if (markdown) {
      return NextResponse.json({
        fallbackMode: 'jina-markdown',
        blockedReason: 'Page appears client rendered or had no readable content sections.',
        engineStats: merged.engineStats,
        markdown: markdown.slice(0, 60000),
      });
    }
    return NextResponse.json({
      fallbackMode: 'paste-required',
      blockedReason: 'No readable structured data sections found on this page.',
      engineStats: merged.engineStats,
      error: 'No readable structured data found. Paste the page text into the Files and text tab.',
    });
  }

  const baseCurated = heuristicCurateVariables(
    merged.sections,
    extractionMode,
    first.engine.isDetailPage,
    merged.fullDocument
  );
  let sections = baseCurated.sections;
  let activeSectionId = baseCurated.activeSectionId;
  let usedProvider: string = 'dom-engine';
  let recommendedView: 'table' | 'raw' | 'qa' = 'table';
  const modeNote = merged.engineStats.renderedWithBrowser
    ? ' via JS browser DOM'
    : merged.engineStats.hydrationExtracted
      ? ' via hydration JSON'
      : '';
  let framingSummary = `Parsed ${merged.engineStats.pagesScraped ?? 1} ${
    (merged.engineStats.pagesScraped ?? 1) === 1 ? 'page' : 'pages'
  } (${merged.engineStats.sectionsFound} sections) locally in ${merged.engineStats.parseMs} ms${modeNote} with 0 AI calls.`;
  let recommendedRegexPresets: string[] = [];

  if (engineMode === 'ai') {
    const { model, provider } = getRuleCompilerModel();
    if (model) {
      try {
        const candidateSection =
          sections.find((s) => s.id === activeSectionId) ?? sections[0];
        const varInventory = candidateSection.variables.slice(0, 60).map((v) => ({
          name: v.name,
          section: v.section,
          sampleValue: v.sampleValue.slice(0, 100),
        }));

        const briefPayload = {
          ...merged.aiFramingBrief,
          pagesScraped: merged.engineStats.pagesScraped ?? 1,
          extractionMode,
          desiredColumns: desiredColumns?.trim() ?? null,
          candidateSectionId: candidateSection.id,
          candidateVariables: varInventory,
          availableRegexPresets: ALL_REGEX_PRESET_IDS,
        };

        const triage = await generateObject({
          model,
          schema: z.object({
            recommendedSectionId: z.string(),
            recommendedView: z.enum(['table', 'raw', 'qa']),
            framingSummary: z.string(),
            recommendedRegexPresets: z.array(z.string()).max(5),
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
            'You are a dataset framing architect. The local DOM engine already scraped the full rendered page(s).',
            'Inspect ONLY the compact framing brief below (never bulk data) and decide:',
            '1. recommendedSectionId: Pick the best primary dataset section (prefer "content" on articles/Wikipedia with >=3 sections and no store/feed catalog; prefer "catalog" on stores/feeds with price/quote/author/rank; prefer "attributes" on single product detail pages).',
            '2. recommendedView: "table", "raw", or "qa" (default "table").',
            '3. framingSummary: 1 short plain sentence describing how you framed the extracted page(s).',
            '4. recommendedRegexPresets: Pick 0 to 4 IDs strictly from availableRegexPresets.',
            '5. decisions: Keep important data variables, remove boilerplate/legal/tracking noise.',
            JSON.stringify(briefPayload),
          ].join('\n\n'),
        });

        const validSec = sections.find((s) => s.id === triage.object.recommendedSectionId);
        const switchedSection = Boolean(validSec && validSec.id !== candidateSection.id);
        if (validSec) activeSectionId = validSec.id;

        recommendedView = triage.object.recommendedView;
        framingSummary = triage.object.framingSummary.slice(0, 180);
        recommendedRegexPresets = triage.object.recommendedRegexPresets.filter((id) =>
          ALL_REGEX_PRESET_IDS.includes(id)
        );

        if (!switchedSection) {
          const decisionMap = new Map(
            triage.object.decisions.map((d) => [d.name.toLowerCase(), d])
          );
          sections = sections.map((sec) => {
            if (sec.id !== candidateSection.id) return sec;
            return {
              ...sec,
              variables: sec.variables.map((v) => {
                const hit = decisionMap.get(v.name.toLowerCase());
                if (!hit) return v;
                return {
                  ...v,
                  keep: hit.keep,
                  importance: hit.importance,
                  reason: hit.reason.slice(0, 120),
                };
              }),
            };
          });
        }

        usedProvider = provider;
      } catch {
        // Stay on deterministic dom-engine baseline
      }
    }
  }

  const activeSection = sections.find((s) => s.id === activeSectionId) ?? sections[0];
  const blueprint: SelectorBlueprint = {
    mode: activeSection.kind === 'attributes' ? 'detail' : 'list',
    rowSelector: `advanced-dom-engine:${activeSection.id}`,
    source: activeSection.kind === 'attributes' ? 'detail' : 'heuristic',
    columns: activeSection.variables.map((v) => ({
      name: v.name,
      selector: v.section,
      attr: 'text',
      type: v.name.includes('image') ? 'IMAGE' : v.name.includes('url') ? 'URL' : 'TEXT',
    })),
  };

  const briefText = JSON.stringify(merged.aiFramingBrief, null, 2);

  return NextResponse.json({
    provider: usedProvider,
    engineMode,
    renderMode,
    fallbackMode: 'none',
    finalUrl: first.finalUrl,
    activeSectionId: activeSection.id,
    recommendedView,
    framingSummary,
    recommendedRegexPresets,
    engineStats: merged.engineStats,
    sections,
    totalExtracted: activeSection.rowCount,
    rows: activeSection.rows,
    variables: activeSection.variables,
    blueprint,
    skeletonStats: {
      originalBytes: merged.engineStats.htmlBytes,
      skeletonBytes: engineMode === 'no-ai' ? 0 : Buffer.byteLength(briefText, 'utf8'),
      collapsedGroups: merged.engineStats.sectionsFound,
    },
    skeletonPreview: engineMode === 'no-ai' ? '' : briefText,
    fullDocument: merged.fullDocument,
  });
}
