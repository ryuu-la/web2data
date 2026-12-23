import type * as cheerio from 'cheerio';
import { sanitizeIdentifier } from '@/lib/utils';

const MEANINGFUL_KEY_RE =
  /^(title|name|headline|price|mrp|cost|amount|description|summary|url|href|image|image_url|thumbnail|author|rating|score|text|quote|category|brand|date|published|id|slug)$/i;

function flattenScalarObject(obj: Record<string, unknown>, baseUrl: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  let meaningfulHits = 0;

  for (const [rawKey, val] of Object.entries(obj)) {
    if (Object.keys(out).length >= 10) break;
    const key = sanitizeIdentifier(rawKey, '');
    if (!key || key.startsWith('__')) continue;

    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      const str = String(val).replace(/\s+/g, ' ').trim();
      if (!str || str.length > 400) continue;
      if (MEANINGFUL_KEY_RE.test(key)) meaningfulHits += 1;
      if ((key === 'url' || key === 'href' || key.includes('image')) && str.startsWith('/')) {
        try {
          out[key] = new URL(str, baseUrl).toString();
          continue;
        } catch {
          // keep original
        }
      }
      out[key] = str;
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      const nested = val as Record<string, unknown>;
      if (typeof nested.name === 'string' && nested.name.trim()) {
        out[key] = nested.name.trim().slice(0, 120);
        if (MEANINGFUL_KEY_RE.test(key)) meaningfulHits += 1;
      } else if (typeof nested.url === 'string' && nested.url.trim()) {
        out[key] = nested.url.trim().slice(0, 260);
        if (MEANINGFUL_KEY_RE.test(key)) meaningfulHits += 1;
      }
    }
  }

  if (Object.keys(out).length < 2 || meaningfulHits === 0) return null;
  return out;
}

function findRichestArray(root: unknown, baseUrl: string): Record<string, string>[] {
  let bestRows: Record<string, string>[] = [];
  let bestScore = 0;
  let visited = 0;

  const visit = (node: unknown, depth: number) => {
    if (depth > 10 || visited > 2000 || !node || typeof node !== 'object') return;
    visited += 1;

    if (Array.isArray(node)) {
      if (node.length >= 2 && node.length <= 500) {
        const objItems = node.filter(
          (item): item is Record<string, unknown> =>
            Boolean(item && typeof item === 'object' && !Array.isArray(item))
        );
        if (objItems.length >= 2 && objItems.length >= Math.floor(node.length * 0.7)) {
          const flattened = objItems
            .slice(0, 300)
            .map((o) => flattenScalarObject(o, baseUrl))
            .filter((r): r is Record<string, string> => r !== null);

          if (flattened.length >= 2) {
            const colCount = Object.keys(flattened[0]).length;
            const score = flattened.length * Math.min(colCount, 6);
            if (score > bestScore) {
              bestScore = score;
              bestRows = flattened;
            }
          }
        }
      }
      for (const item of node.slice(0, 40)) {
        visit(item, depth + 1);
      }
      return;
    }

    for (const val of Object.values(node as Record<string, unknown>)) {
      visit(val, depth + 1);
    }
  };

  visit(root, 0);
  return bestRows;
}

function extractInlineJsonAssignment(scriptText: string, marker: string): unknown | null {
  const idx = scriptText.indexOf(marker);
  if (idx === -1) return null;
  const braceStart = scriptText.indexOf('{', idx + marker.length);
  if (braceStart === -1) return null;

  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = braceStart; i < scriptText.length && i < braceStart + 600_000; i += 1) {
    const ch = scriptText[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(scriptText.slice(braceStart, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function extractHydrationData(
  $: cheerio.CheerioAPI,
  baseUrl: string
): Record<string, string>[] {
  const blobs: unknown[] = [];

  $('#__NEXT_DATA__, #__NUXT_DATA__, script[type="application/json"][id*="state" i]').each(
    (_, el) => {
      const raw = $(el).text().trim();
      if (!raw || raw.length > 1_500_000) return;
      try {
        blobs.push(JSON.parse(raw));
      } catch {
        // ignore invalid JSON
      }
    }
  );

  const stateMarkers = [
    'window.__INITIAL_STATE__ =',
    'window.__INITIAL_STATE__=',
    'window.__PRELOADED_STATE__ =',
    'window.__PRELOADED_STATE__=',
    'window.__APOLLO_STATE__ =',
    'window.__APOLLO_STATE__=',
  ];

  $('script:not([src])').each((_, el) => {
    const text = $(el).text();
    if (!text || text.length < 40) return;
    for (const marker of stateMarkers) {
      if (text.includes(marker)) {
        const parsed = extractInlineJsonAssignment(text, marker);
        if (parsed) blobs.push(parsed);
      }
    }
  });

  let best: Record<string, string>[] = [];
  for (const blob of blobs) {
    const candidate = findRichestArray(blob, baseUrl);
    if (candidate.length > best.length) {
      best = candidate;
    }
  }
  return best;
}

export function looksLikeEmptyJsShell(
  html: string,
  wordCount: number,
  catalogCount: number
): boolean {
  if (catalogCount >= 2 || wordCount >= 40) return false;
  if (/enable javascript|you need to enable javascript|id="__next"|id="root"|id="app"|quotes\.toscrape\.com\/js|var data = \[\{/i.test(html)) {
    return true;
  }
  // Any page with 0 extracted words, 0 catalog cards, and at least 1 <script> tag is worth rendering via browser
  const scriptCount = (html.match(/<script\b/gi) ?? []).length;
  if (scriptCount >= 1 && wordCount === 0) return true;
  return scriptCount >= 3 && wordCount < 25;
}
