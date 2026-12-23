import * as cheerio from 'cheerio';
import type {
  DocumentImage,
  DocumentSection,
  EngineStats,
  FullDocumentExtract,
  ScannedDatasetSection,
  ScannedVariable,
  VariableImportance,
} from '@/types/dataset';
import { isLowQualityLinkDump } from '@/lib/scraper/cheerioRunner';
import { extractHydrationData } from '@/lib/scraper/hydrationExtractor';
import { applyRegexCleanToText } from '@/lib/text/regexToolkit';
import { sanitizeIdentifier } from '@/lib/utils';

type RawNode = {
  type?: string;
  name?: string;
  tagName?: string;
  attribs?: Record<string, string>;
  parent?: RawNode | null;
};

const IGNORED_TAGS = new Set([
  'script',
  'style',
  'svg',
  'noscript',
  'iframe',
  'canvas',
  'header',
  'nav',
  'footer',
  'template',
]);

const IGNORED_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'search']);

const IGNORED_IDS = new Set(['nav-belt', 'nav-main', 'navbar', 'navFooter', 'toc']);

const IGNORED_CLASS_RE =
  /(^|\s)(mw-editsection|reference|reflist|navbox|vertical-navbox|sistersitebox|metadata|ambox|toc|hatnote|shortdescription|mw-jump-link|noprint|skiplink|skip-link|cookie|consent)(\s|$)/i;

const BOILERPLATE_HEADING_RE =
  /^(references|external links|see also|notes|further reading|navigation menu|citations|sources|bibliography|footnotes|gallery)$/i;

const SKIP_LINK_RE =
  /^(skip to|main content|keyboard shortcuts|cart\s+shift|home\s+shift|orders\s+shift|search\s+alt|go to main|accessibility|edit)/i;

function isInsideIgnoredChrome(node: RawNode | null | undefined, skipInfobox = false): boolean {
  let cur: RawNode | null | undefined = node;
  let depth = 0;
  while (cur && depth < 40) {
    const tag = (cur.name ?? cur.tagName ?? '').toLowerCase();
    if (IGNORED_TAGS.has(tag)) return true;
    const attrs = cur.attribs;
    if (attrs) {
      if (attrs['aria-hidden'] === 'true' || 'hidden' in attrs) return true;
      const role = (attrs.role ?? '').toLowerCase();
      if (role && IGNORED_ROLES.has(role)) return true;
      const id = attrs.id ?? '';
      if (id && IGNORED_IDS.has(id)) return true;
      const cls = attrs.class ?? '';
      if (cls) {
        if (IGNORED_CLASS_RE.test(cls)) return true;
        if (skipInfobox && /(^|\s)infobox(\s|$)/i.test(cls)) return true;
      }
    }
    cur = cur.parent;
    depth += 1;
  }
  return false;
}

function cleanText(raw: string, maxLen = 600): string {
  return raw
    .replace(/[\u200e\u200f\u202a-\u202e]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function resolveUrl(value: string, baseUrl: string): string {
  const trimmed = value.trim();
  if (!trimmed || /^javascript:/i.test(trimmed) || trimmed.startsWith('data:')) return '';
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return '';
  }
}

function pickBestFromSrcset(srcset: string): string {
  let bestUrl = '';
  let bestScore = -1;
  for (const part of srcset.split(',')) {
    const tokens = part.trim().split(/\s+/);
    const url = tokens[0];
    if (!url) continue;
    const descriptor = tokens[1] ?? '1x';
    const num = parseFloat(descriptor) || 1;
    const score = descriptor.endsWith('w') ? num : num * 500;
    if (score > bestScore) {
      bestScore = score;
      bestUrl = url;
    }
  }
  return bestUrl;
}

function readHighResImage($el: cheerio.Cheerio<any>, baseUrl: string): string {
  const oldHires = $el.attr('data-old-hires')?.trim();
  if (oldHires && /^https?:|^\/\//.test(oldHires)) {
    return resolveUrl(oldHires, baseUrl);
  }
  const dynamicImg = $el.attr('data-a-dynamic-image')?.trim();
  if (dynamicImg) {
    try {
      const parsed = JSON.parse(dynamicImg) as Record<string, unknown>;
      const firstUrl = Object.keys(parsed)[0];
      if (firstUrl) return resolveUrl(firstUrl, baseUrl);
    } catch {
      // ignore invalid JSON
    }
  }
  const srcset = $el.attr('srcset')?.trim();
  if (srcset) {
    const best = pickBestFromSrcset(srcset);
    if (best) return resolveUrl(best, baseUrl);
  }
  const src =
    $el.attr('src')?.trim() ||
    $el.attr('data-src')?.trim() ||
    $el.attr('data-lazy-src')?.trim() ||
    '';
  return resolveUrl(src, baseUrl);
}

function firstText($: cheerio.CheerioAPI, selectors: string[]): string {
  for (const sel of selectors) {
    const el = $(sel).first();
    if (el.length === 0) continue;
    const txt = cleanText(el.text(), 600);
    if (txt) return txt;
  }
  return '';
}

function firstAttr($: cheerio.CheerioAPI, selectors: string[], attr: string): string {
  for (const sel of selectors) {
    const el = $(sel).first();
    if (el.length === 0) continue;
    const val = cleanText(el.attr(attr) ?? '', 600);
    if (val) return val;
  }
  return '';
}

function flattenJsonLd($: cheerio.CheerioAPI): Record<string, string>[] {
  const items: Record<string, string>[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).text().trim();
    if (!raw) return;
    try {
      const parsed: unknown = JSON.parse(raw);
      const visit = (node: unknown) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach(visit);
          return;
        }
        const obj = node as Record<string, unknown>;
        if (Array.isArray(obj['@graph'])) {
          visit(obj['@graph']);
          return;
        }
        if (obj['@type'] === 'ItemList' && Array.isArray(obj.itemListElement)) {
          for (const entry of obj.itemListElement) {
            if (entry && typeof entry === 'object') {
              const e = entry as Record<string, unknown>;
              visit(e.item ?? e);
            }
          }
          return;
        }
        const typeStr = Array.isArray(obj['@type'])
          ? obj['@type'].join(',')
          : String(obj['@type'] ?? '');
        if (/Product|Article|NewsArticle|Recipe|Book|Event|Offer|ListItem|Movie|Course|FAQPage/i.test(typeStr)) {
          const out: Record<string, string> = {};
          for (const key of ['name', 'headline', 'description', 'sku', 'brand', 'url', 'datePublished', 'author', 'category']) {
            const val = obj[key];
            if (typeof val === 'string' && val.trim()) {
              out[key] = cleanText(val, 400);
            } else if (val && typeof val === 'object' && typeof (val as Record<string, unknown>).name === 'string') {
              out[key] = cleanText(String((val as Record<string, unknown>).name), 200);
            }
          }
          const img = obj.image;
          if (typeof img === 'string') out.image_url = img;
          else if (Array.isArray(img) && typeof img[0] === 'string') out.image_url = img[0];
          else if (img && typeof img === 'object' && typeof (img as Record<string, unknown>).url === 'string') {
            out.image_url = String((img as Record<string, unknown>).url);
          }
          const offers = Array.isArray(obj.offers) ? obj.offers[0] : obj.offers;
          if (offers && typeof offers === 'object') {
            const o = offers as Record<string, unknown>;
            if (o.price !== undefined) out.price = String(o.price);
            if (o.priceCurrency !== undefined) out.currency = String(o.priceCurrency);
            if (o.availability !== undefined) out.availability = String(o.availability).replace('https://schema.org/', '');
          }
          const rating = obj.aggregateRating;
          if (rating && typeof rating === 'object') {
            const r = rating as Record<string, unknown>;
            if (r.ratingValue !== undefined) out.rating = String(r.ratingValue);
            if (r.reviewCount !== undefined) out.reviews_count = String(r.reviewCount);
          }
          if (Object.keys(out).length >= 2) items.push(out);
        }
      };
      visit(parsed);
    } catch {
      // ignore malformed JSON-LD
    }
  });
  return items;
}

function buildVarsFromRows(rows: Record<string, string>[], sectionName: string): ScannedVariable[] {
  if (rows.length === 0) return [];
  const keys = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
  return keys.map((name) => ({
    name,
    section: sectionName,
    sampleValue: (rows.map((r) => String(r[name] ?? '').trim()).find((v) => v.length > 0) ?? '').slice(0, 140),
    keep: true,
    importance: 'medium' as VariableImportance,
    reason: 'Extracted by DOM engine',
  }));
}

function extractKnownCatalog($: cheerio.CheerioAPI, baseUrl: string): Record<string, string>[] {
  // Fast templates for popular benchmark/catalog structures
  if ($('article.product_pod').length >= 2) {
    const out: Record<string, string>[] = [];
    $('article.product_pod').each((_, el) => {
      const $r = $(el);
      out.push({
        title: cleanText($r.find('h3 a').first().attr('title') || $r.find('h3 a').first().text(), 220),
        price: cleanText($r.find('.price_color').first().text(), 40),
        availability: cleanText($r.find('.availability').first().text(), 60),
        product_url: resolveUrl($r.find('h3 a').first().attr('href') ?? '', baseUrl),
        image_url: readHighResImage($r.find('img').first(), baseUrl),
      });
    });
    return out;
  }

  if ($('div.quote').length >= 2) {
    const out: Record<string, string>[] = [];
    $('div.quote').each((_, el) => {
      const $r = $(el);
      const tags = $r
        .find('.tag')
        .map((_, t) => cleanText($(t).text(), 40))
        .get()
        .filter(Boolean)
        .join(', ');
      out.push({
        quote: cleanText($r.find('span.text').first().text(), 400),
        author: cleanText($r.find('small.author').first().text(), 100),
        tags: tags || cleanText($r.find('.tags').first().text().replace(/^Tags:\s*/i, ''), 160),
        author_url: resolveUrl($r.find('a').first().attr('href') ?? '', baseUrl),
      });
    });
    return out;
  }

  if ($('tr.athing').length >= 2) {
    const out: Record<string, string>[] = [];
    $('tr.athing').each((_, el) => {
      const $r = $(el);
      out.push({
        rank: cleanText($r.find('span.rank').first().text(), 20).replace(/\.$/, ''),
        title: cleanText($r.find('span.titleline > a').first().text(), 240),
        url: resolveUrl($r.find('span.titleline > a').first().attr('href') ?? '', baseUrl),
        site: cleanText($r.find('span.sitestr').first().text(), 80),
      });
    });
    return out;
  }

  if ($('div.thumbnail').length >= 2) {
    const out: Record<string, string>[] = [];
    $('div.thumbnail').each((_, el) => {
      const $r = $(el);
      out.push({
        title: cleanText($r.find('a.title').first().attr('title') || $r.find('a.title').first().text(), 220),
        price: cleanText($r.find('h4.price').first().text(), 40),
        description: cleanText($r.find('p.description').first().text(), 280),
        product_url: resolveUrl($r.find('a.title').first().attr('href') ?? '', baseUrl),
        image_url: readHighResImage($r.find('img').first(), baseUrl),
      });
    });
    return out;
  }

  // Amazon search results & carousels
  const amzCards = $(
    '[data-component-type="s-search-result"], .p13n-sc-uncoverable-faceout, .a-carousel-card'
  );
  if (amzCards.length >= 2) {
    const items: Record<string, string>[] = [];
    amzCards.slice(0, 60).each((_, card) => {
      const $c = $(card);
      const cTitle = cleanText(
        $c.find('h2 a span, .a-truncate-full').first().text() || $c.find('img').first().attr('alt') || '',
        220
      );
      const cPrice = cleanText($c.find('.a-price .a-offscreen, .p13n-sc-price').first().text(), 40);
      const cRating = cleanText($c.find('.a-icon-alt').first().text(), 40);
      const cImg = $c.find('img').first().length > 0 ? readHighResImage($c.find('img').first(), baseUrl) : '';
      const cUrl = resolveUrl($c.find('a[href]').first().attr('href') ?? '', baseUrl);
      if (cTitle && cTitle.length >= 8 && (cPrice || cImg)) {
        items.push({ title: cTitle, price: cPrice, rating: cRating, image_url: cImg, product_url: cUrl });
      }
    });
    if (items.length >= 2) return items;
  }

  // Fast generic card detector (excludes nav/header/footer/mw-heading/TOC)
  const counts = new Map<string, { count: number; score: number }>();
  $('article, li, section').each((_, el) => {
    const raw = el as unknown as RawNode;
    if (isInsideIgnoredChrome(raw, true)) return;
    const clsRaw = raw.attribs?.class ?? '';
    if (!clsRaw || /(mw-heading|heading|toc|reflist|reference|citation|navbox)/i.test(clsRaw)) return;
    const cls = clsRaw
      .trim()
      .split(/\s+/)
      .filter((c) => /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(c))
      .slice(0, 2);
    if (cls.length === 0) return;

    const $el = $(el);
    const text = cleanText($el.text(), 1200);
    if (text.length < 28 || text.length > 1000) return;
    const tag = (raw.tagName ?? raw.name ?? 'article').toLowerCase();
    const sel = `${tag}.${cls.join('.')}`;
    const entry = counts.get(sel) ?? { count: 0, score: 0 };
    const hasHeading = $el.find('h2,h3,h4').length > 0 ? 3 : 0;
    const hasP = $el.find('p').length > 0 ? 2 : 0;
    const hasImg = $el.find('img').length > 0 ? 2 : 0;
    if (hasHeading + hasP + hasImg < 3) return;
    entry.count += 1;
    entry.score += 1 + hasHeading + hasP + hasImg;
    counts.set(sel, entry);
  });

  let bestSel = '';
  let bestScore = 0;
  for (const [sel, info] of counts.entries()) {
    if (info.count >= 3 && info.score > bestScore) {
      bestScore = info.score;
      bestSel = sel;
    }
  }
  if (!bestSel) return [];

  const rows: Record<string, string>[] = [];
  $(bestSel).slice(0, 300).each((_, el) => {
    const $r = $(el);
    const rec: Record<string, string> = {};
    const h = cleanText($r.find('h1,h2,h3,h4').first().text(), 220);
    const p = cleanText($r.find('p').first().text(), 360);
    const img = $r.find('img').first().length > 0 ? readHighResImage($r.find('img').first(), baseUrl) : '';
    const href = resolveUrl($r.find('a[href]').first().attr('href') ?? '', baseUrl);
    if (h) rec.title = h;
    if (p) rec.description = p;
    if (img) rec.image_url = img;
    if (href) rec.page_url = href;
    if (Object.keys(rec).length >= 2) rows.push(rec);
  });

  return isLowQualityLinkDump(rows) ? [] : rows;
}

export function detectNextPageUrl($: cheerio.CheerioAPI, baseUrl: string): string | null {
  const candidates: string[] = [];

  const selectors = [
    'link[rel="next"][href]',
    'a[rel="next"][href]',
    'li.next > a[href]',
    '.next a[href]',
    'a.next[href]',
    'a.morelink[href]',
    'a.s-pagination-next[href]',
    'a[aria-label*="Next" i][href]',
  ];

  for (const sel of selectors) {
    const href = $(sel).first().attr('href')?.trim();
    if (href) candidates.push(href);
  }

  if (candidates.length === 0) {
    $('a[href]').each((_, el) => {
      if (candidates.length > 0) return;
      const text = cleanText($(el).text(), 32);
      if (/^(next|next\s*[›»→]|more)$/i.test(text)) {
        const href = $(el).attr('href')?.trim();
        if (href) candidates.push(href);
      }
    });
  }

  const normalizedBase = baseUrl.replace(/#.*$/, '');
  for (const rawHref of candidates) {
    if (!rawHref || rawHref.startsWith('#') || /^javascript:/i.test(rawHref)) continue;
    const resolved = resolveUrl(rawHref, baseUrl);
    if (!resolved) continue;
    if (resolved.replace(/#.*$/, '') === normalizedBase) continue;
    return resolved;
  }
  return null;
}

export interface AdvancedDomEngineResult {
  sections: ScannedDatasetSection[];
  fullDocument: FullDocumentExtract | null;
  isDetailPage: boolean;
  nextPageUrl: string | null;
  engineStats: EngineStats;
  aiFramingBrief: {
    title: string;
    url: string;
    isDetailPage: boolean;
    wordCount: number;
    sectionCount: number;
    imageCount: number;
    linkCount: number;
    tableCount: number;
    sectionSummaries: Array<{
      id: string;
      title: string;
      kind: string;
      rowCount: number;
      columns: string[];
    }>;
  };
}

export function runAdvancedDomEngine(
  html: string,
  baseUrl: string,
  options: { applyRegexClean?: boolean } = {}
): AdvancedDomEngineResult {
  const start = performance.now();
  const applyClean = options.applyRegexClean ?? true;
  const htmlBytes = Buffer.byteLength(html, 'utf8');

  // SINGLE DOM parse for the entire page (no cloning, no redundant cheerio.load!)
  const $ = cheerio.load(html);

  const isDetailPage =
    $('#productTitle').length > 0 ||
    $('#dp-container').length > 0 ||
    $('#ppd').length > 0 ||
    $('.product_main h1').length > 0 ||
    $('meta[property="og:type"]').attr('content') === 'product';

  const stripAnchorGlyphs = (raw: string) =>
    raw
      .replace(/\[\s*edit\s*\]/gi, '')
      .replace(/[¶#🔗]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  // Prefer the first <h1> outside ignored nav/header chrome
  let cleanH1 = '';
  $('#firstHeading, #productTitle, h1[itemprop="name"], article h1, main h1, h1').each((_, el) => {
    if (cleanH1) return;
    if (isInsideIgnoredChrome(el as unknown as RawNode)) return;
    const t = stripAnchorGlyphs($(el).text());
    if (t && t.length >= 2) cleanH1 = t.slice(0, 220);
  });

  const stripSiteAffixes = (raw: string) =>
    stripAnchorGlyphs(
      raw
        .replace(/^GitHub\s*-\s*/i, '')
        .replace(/\s*[-–|]\s*Wikipedia$/i, '')
    );

  const pageTitle =
    cleanH1 ||
    stripSiteAffixes(firstAttr($, ['meta[property="og:title"]'], 'content')).slice(0, 220) ||
    stripSiteAffixes($('title').first().text()).slice(0, 220) ||
    'Untitled page';

  const jsonLdItems = flattenJsonLd($);

  // Pick main prose root
  const docRootSelectors = [
    '#mw-content-text .mw-parser-output',
    '#dp-container',
    'article',
    'main',
    '[role="main"]',
    '#content',
    '.post-content',
    '.entry-content',
  ];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let docRoot: cheerio.Cheerio<any> = $('body').first();
  for (const sel of docRootSelectors) {
    const cand = $(sel).first();
    if (cand.length > 0 && cand.text().length >= 160) {
      docRoot = cand;
      break;
    }
  }

  // --- 1. SINGLE-PASS FULL DOCUMENT PROSE + IMAGES + CONTENT LINKS ---
  const docSections: DocumentSection[] = [];
  let curSec: DocumentSection = {
    index: 0,
    heading: 'Overview',
    level: 2,
    paragraphs: [],
    text: '',
    wordCount: 0,
    images: [],
  };
  const seenPara = new Set<string>();
  const seenDocImg = new Set<string>();
  const contentLinks: Record<string, string>[] = [];
  const seenLinks = new Set<string>();
  let totalDocChars = 0;
  let skippingBoilerplate = false;
  let pendingImages: DocumentImage[] = [];
  const MAX_DOC_CHARS = 350000;

  const flushSec = () => {
    curSec.text = curSec.paragraphs.join('\n\n');
    curSec.wordCount = curSec.text.trim() ? curSec.text.trim().split(/\s+/).length : 0;
    if (curSec.wordCount > 0) {
      if (pendingImages.length > 0) {
        curSec.images = [...pendingImages, ...curSec.images];
        pendingImages = [];
      }
      curSec.index = docSections.length;
      docSections.push(curSec);
    } else if (curSec.images.length > 0) {
      // Hold leading image-only sections (e.g. repo logos) until the first real prose section
      pendingImages.push(...curSec.images);
    }
  };

  const addPara = (raw: string, preserveNewlines = false) => {
    if (skippingBoilerplate || totalDocChars >= MAX_DOC_CHARS) return;
    const normalizedInput = preserveNewlines
      ? raw
      : raw.replace(/\s*\r?\n\s*/g, ' ');
    const cleaned = applyClean
      ? applyRegexCleanToText(normalizedInput, ['strip_citations', 'normalize_whitespace'])
      : cleanText(normalizedInput, 2000);
    if (cleaned.length < 20) return;
    const sig = cleaned.slice(0, 90);
    if (seenPara.has(sig)) return;
    seenPara.add(sig);
    const allowed = Math.max(0, MAX_DOC_CHARS - totalDocChars);
    const finalTxt = cleaned.length > allowed ? cleaned.slice(0, allowed) : cleaned;
    curSec.paragraphs.push(finalTxt);
    totalDocChars += finalTxt.length;
  };

  const addDocImg = ($img: cheerio.Cheerio<any>, captionHint = '') => {
    if (skippingBoilerplate) return;
    const src = readHighResImage($img, baseUrl);
    if (!src || seenDocImg.has(src)) return;
    if (/sprite|pixel|1x1|transparent|icon|logo|wikimedia-button|poweredby|math\/render|static\/images/i.test(src)) {
      return;
    }
    const w = Number($img.attr('width') ?? 0);
    const h = Number($img.attr('height') ?? 0);
    if ((w > 0 && w < 60) || (h > 0 && h < 45)) return;
    seenDocImg.add(src);
    curSec.images.push({
      url: src,
      caption: cleanText(captionHint || $img.attr('alt') || '', 220),
    });
  };

  docRoot
    .find('h2, h3, h4, p, ul, ol, blockquote, figure, .thumb, img, a[href]')
    .each((_, el) => {
      const raw = el as unknown as RawNode;
      if (isInsideIgnoredChrome(raw, true)) return;
      const $el = $(el);
      const tag = (raw.tagName ?? raw.name ?? '').toLowerCase();

      if (tag === 'a') {
        if (skippingBoilerplate || contentLinks.length >= 200) return;
        const hrefRaw = ($el.attr('href') ?? '').trim();
        if (!hrefRaw || hrefRaw.startsWith('#') || /^javascript:/i.test(hrefRaw)) return;
        const anchorText = cleanText($el.text(), 120);
        if (!anchorText || anchorText.length < 3 || SKIP_LINK_RE.test(anchorText)) return;
        const resolved = resolveUrl(hrefRaw, baseUrl);
        if (!resolved || seenLinks.has(resolved)) return;
        seenLinks.add(resolved);
        let domain = '';
        try {
          domain = new URL(resolved).hostname;
        } catch {
          domain = '';
        }
        contentLinks.push({
          anchor_text: anchorText,
          url: resolved,
          domain,
          section: curSec.heading,
        });
        return;
      }

      if (totalDocChars >= MAX_DOC_CHARS) return;

      if (tag === 'h2' || tag === 'h3' || tag === 'h4') {
        // Never treat headings/prices inside catalog product cards as document sections
        if (
          $el.closest('.thumbnail, .product_pod, .card, [data-component-type="s-search-result"]').length > 0
        ) {
          return;
        }
        const headingText = stripAnchorGlyphs($el.text()).slice(0, 140);
        if (!headingText || /^[₹$€£]?\s?\d[\d.,]*$/.test(headingText)) return;
        if (BOILERPLATE_HEADING_RE.test(headingText)) {
          flushSec();
          skippingBoilerplate = true;
          curSec = {
            index: docSections.length,
            heading: headingText,
            level: Number(tag[1]),
            paragraphs: [],
            text: '',
            wordCount: 0,
            images: [],
          };
          return;
        }
        skippingBoilerplate = false;
        flushSec();
        curSec = {
          index: docSections.length,
          heading: headingText,
          level: Number(tag[1]),
          paragraphs: [],
          text: '',
          wordCount: 0,
          images: [],
        };
        return;
      }

      if (skippingBoilerplate) return;

      if (tag === 'figure' || $el.hasClass('thumb')) {
        const caption = cleanText($el.find('figcaption, .thumbcaption').first().text(), 220);
        $el.find('img').each((_, img) => addDocImg($(img), caption));
        return;
      }

      if (tag === 'img') {
        if ($el.closest('figure, .thumb').length > 0) return;
        addDocImg($el);
        return;
      }

      if (tag === 'p' || tag === 'blockquote') {
        if ($el.closest('figure, .thumb').length > 0) return;
        addPara($el.text());
        return;
      }

      if (tag === 'ul' || tag === 'ol') {
        if ($el.parents('ul, ol').length > 0) return;
        const items: string[] = [];
        $el.find('> li').slice(0, 40).each((_, li) => {
          const itemTxt = applyClean
            ? applyRegexCleanToText($(li).text(), ['strip_citations', 'normalize_whitespace'])
            : cleanText($(li).text(), 360);
          if (itemTxt.length >= 6) items.push(`- ${itemTxt}`);
        });
        if (items.length > 0) addPara(items.join('\n'), true);
      }
    });

  flushSec();

  const totalWords = docSections.reduce((sum, s) => sum + s.wordCount, 0);
  const totalDocImages = docSections.reduce((sum, s) => sum + s.images.length, 0);
  const fullDocument: FullDocumentExtract | null =
    docSections.length > 0 && (totalWords >= 15 || totalDocImages > 0)
      ? {
          title: pageTitle,
          url: baseUrl,
          wordCount: totalWords,
          sectionCount: docSections.length,
          imageCount: totalDocImages,
          sections: docSections,
        }
      : null;

  // --- 2. ATTRIBUTES & SPECS ---
  const attrRows: Record<string, string>[] = [];
  const seenAttr = new Set<string>();
  const attrVars: ScannedVariable[] = [];
  const mainImgEl = $(
    '#landingImage, #imgTagWrapperId img, #product_gallery img, .product_gallery img, .item.active img'
  ).first();
  const mainImageUrl =
    (mainImgEl.length > 0 ? readHighResImage(mainImgEl, baseUrl) : '') ||
    resolveUrl(firstAttr($, ['meta[property="og:image"]'], 'content'), baseUrl);

  const pushAttr = (section: string, rawVar: string, rawVal: string, attachImg = false) => {
    const variable = sanitizeIdentifier(rawVar, '');
    const value = cleanText(rawVal, 600);
    if (!variable || !value || variable.length > 48) return;
    const key = `${variable}::${value.slice(0, 80)}`;
    if (seenAttr.has(key)) return;
    if (section === 'Core' && attrRows.some((r) => r.variable === variable)) return;
    seenAttr.add(key);
    attrRows.push({ section, variable, value, image_url: attachImg ? mainImageUrl : '' });
    if (!attrVars.some((v) => v.name === variable)) {
      attrVars.push({
        name: variable,
        section,
        sampleValue: value.slice(0, 140),
        keep: true,
        importance: 'medium',
        reason: 'Extracted by DOM engine',
      });
    }
  };

  if (pageTitle && pageTitle !== 'Untitled page') pushAttr('Core', 'title', pageTitle, Boolean(mainImageUrl));
  const brand = firstText($, ['#bylineInfo', '[itemprop="brand"] [itemprop="name"]', '[itemprop="brand"]'])
    .replace(/^(Visit the |Brand:\s*)/i, '')
    .replace(/\s+Store$/i, '')
    .trim() || firstAttr($, ['meta[property="product:brand"]'], 'content');
  if (brand) pushAttr('Core', 'brand', brand);
  const price =
    firstText($, ['.a-price .a-offscreen', '#priceblock_dealprice', '#priceblock_ourprice', '.price_color', '[itemprop="price"]', '.product-price', '.price']) ||
    firstAttr($, ['[itemprop="price"]', 'meta[property="product:price:amount"]'], 'content');
  if (price) pushAttr('Core', 'price', price.slice(0, 60));
  const mrp = firstText($, ['.basisPrice .a-offscreen', '.a-text-price .a-offscreen']);
  if (mrp && mrp !== price) pushAttr('Core', 'mrp', mrp.slice(0, 60));
  const discount = firstText($, ['.savingsPercentage']);
  if (discount) pushAttr('Core', 'discount', discount.slice(0, 40));
  const rating =
    firstAttr($, ['#acrPopover'], 'title') ||
    firstText($, ['#acrPopover .a-icon-alt', '[itemprop="ratingValue"]']) ||
    firstAttr($, ['[itemprop="ratingValue"]'], 'content');
  const STAR_WORDS: Record<string, string> = {
    one: '1 / 5',
    two: '2 / 5',
    three: '3 / 5',
    four: '4 / 5',
    five: '5 / 5',
  };
  if (rating) pushAttr('Core', 'rating', rating.slice(0, 60));
  else if ($('.star-rating').first().length > 0) {
    const rawWord = ($('.star-rating').first().attr('class') ?? '').replace('star-rating', '').trim();
    pushAttr('Core', 'rating', STAR_WORDS[rawWord.toLowerCase()] ?? rawWord);
  }
  const reviewsCount = firstText($, ['#acrCustomerReviewText', '[itemprop="reviewCount"]']) || firstAttr($, ['[itemprop="reviewCount"]'], 'content');
  if (reviewsCount) pushAttr('Core', 'reviews_count', reviewsCount.slice(0, 60));
  const availability = firstText($, ['#availability span', '#availability', '.instock.availability', '[itemprop="availability"]']);
  if (availability) pushAttr('Core', 'availability', availability.slice(0, 80));
  const seller = firstText($, ['#merchant-info', '#sellerProfileTriggerId']);
  if (seller) pushAttr('Core', 'seller', seller.slice(0, 120));
  const breadcrumb = $('[id*="wayfinding-breadcrumbs"] a, .breadcrumb li a')
    .map((_, a) => cleanText($(a).text(), 40))
    .get()
    .filter((x) => x && !/^home$/i.test(x))
    .slice(0, 5)
    .join(' > ');
  if (breadcrumb) pushAttr('Core', 'category', breadcrumb);
  const desc =
    firstText($, ['#productDescription p', '#product_description ~ p', '[itemprop="description"]']) ||
    firstAttr($, ['meta[property="og:description"]', 'meta[name="description"]'], 'content');
  if (desc) pushAttr('Core', 'description', desc);
  if (mainImageUrl) pushAttr('Media', 'main_image', mainImageUrl, true);
  if (jsonLdItems.length === 1) {
    for (const [k, v] of Object.entries(jsonLdItems[0])) {
      if (v) pushAttr('Structured Data', k, v, k === 'image_url');
    }
  }

  $(
    '#productDetails_techSpec_section_1 tr, #productDetails_detailBullets_sections1 tr, #productOverview_feature_div tr, .prodDetTable tr, table.table-striped tr, table.infobox tr'
  ).each((_, tr) => {
    const k = cleanText($(tr).find('th, td.a-span3').first().text(), 80);
    const v = cleanText($(tr).find('td').last().text(), 280);
    if (k && v && k !== v) pushAttr('Specifications', k, v);
  });

  $('#detailBullets_feature_div li span.a-list-item').each((_, el) => {
    const raw = cleanText($(el).text(), 280);
    const colonIdx = raw.indexOf(':');
    if (colonIdx > 1 && colonIdx < 48) pushAttr('Specifications', raw.slice(0, colonIdx), raw.slice(colonIdx + 1));
  });

  $('dl').each((_, dl) => {
    if (isInsideIgnoredChrome(dl as unknown as RawNode)) return;
    const dts = $(dl).find('dt');
    const dds = $(dl).find('dd');
    for (let i = 0; i < Math.min(dts.length, dds.length, 30); i += 1) {
      const k = cleanText($(dts[i]).text(), 80);
      const v = cleanText($(dds[i]).text(), 240);
      if (k && v) pushAttr('Specifications', k, v);
    }
  });

  let hIdx = 0;
  $('#feature-bullets li span.a-list-item, .feature-bullets li').each((_, el) => {
    const txt = cleanText($(el).text(), 320);
    if (txt && txt.length >= 10 && hIdx < 12) {
      hIdx += 1;
      pushAttr('Highlights', `highlight_${hIdx}`, txt);
    }
  });

  // --- 3. CATALOG (static templates -> JSON-LD -> SPA hydration state) ---
  let hydrationExtracted = false;
  let catalogRows = extractKnownCatalog($, baseUrl);
  if (catalogRows.length === 0 && jsonLdItems.length >= 2) {
    catalogRows = jsonLdItems;
  }
  if (catalogRows.length === 0) {
    const hydrated = extractHydrationData($, baseUrl);
    if (hydrated.length >= 2) {
      catalogRows = hydrated;
      hydrationExtracted = true;
    }
  }

  // --- 4. REVIEWS ---
  const reviewRows: Record<string, string>[] = [];
  $('[data-hook="review"], [itemprop="review"], .review-card').slice(0, 40).each((_, el) => {
    const $r = $(el);
    const review_text = cleanText($r.find('[data-hook="review-body"] span, [itemprop="reviewBody"], .review-text').first().text(), 400);
    const title = cleanText($r.find('[data-hook="review-title"] span:not(.a-letter-space), .review-title').first().text(), 140);
    if (review_text || title) {
      reviewRows.push({
        reviewer: cleanText($r.find('.a-profile-name, [itemprop="author"]').first().text(), 80),
        rating: cleanText($r.find('[data-hook="review-star-rating"], .review-rating, [itemprop="ratingValue"]').first().text(), 40),
        title,
        review_text,
        date: cleanText($r.find('[data-hook="review-date"], [itemprop="datePublished"]').first().text(), 60),
      });
    }
  });

  // --- 5. ALL MULTI-COLUMN DATA TABLES ---
  const tableRowsAll: Record<string, string>[] = [];
  let tableCount = 0;
  $('table').each((_, tbl) => {
    if (tableRowsAll.length >= 500) return;
    if (isInsideIgnoredChrome(tbl as unknown as RawNode, true)) return;
    const $tbl = $(tbl);
    // Real data tables never nest layout tables inside cells (skips Hacker News layout shell)
    if ($tbl.find('table').length > 0) return;
    const idAttr = ($tbl.attr('id') ?? '').toLowerCase();
    if (/productdetails|productoverview/.test(idAttr)) return;
    const tblClass = $tbl.attr('class') ?? '';
    if (/(infobox|navbox|mbox|metadata|sidebar|toc)/i.test(tblClass)) return;

    const allTrs = $tbl.find('tr').toArray();
    const dataTrs = allTrs.filter((tr) => {
      const $tr = $(tr);
      return $tr.children('th, td').length >= 2 && $tr.find('td').length >= 1;
    });
    if (dataTrs.length < 3) return;

    const theadLastTr = $tbl.find('thead tr').last();
    let headerCells = theadLastTr.length > 0 ? theadLastTr.find('th') : $();
    if (headerCells.length < 2) {
      const firstHeaderTr = allTrs.find((tr) => $(tr).children('th').length >= 2);
      if (firstHeaderTr) {
        headerCells = $(firstHeaderTr).children('th');
      }
    }

    const seenHeaders = new Map<string, number>();
    const headers: string[] = [];
    headerCells.slice(0, 10).each((i, th) => {
      const base = sanitizeIdentifier(cleanText($(th).text(), 80), `col_${i + 1}`);
      const count = seenHeaders.get(base) ?? 0;
      seenHeaders.set(base, count + 1);
      headers.push(count > 0 ? `${base}_${count + 1}` : base);
    });

    tableCount += 1;
    for (const tr of dataTrs.slice(0, 250)) {
      if (tableRowsAll.length >= 500) break;
      const cells = $(tr).children('th, td');
      if (cells.length < 2) continue;
      const obj: Record<string, string> = { table_index: String(tableCount) };
      cells.slice(0, 10).each((i, cell) => {
        const key = headers[i] || `col_${i + 1}`;
        obj[key] = cleanText($(cell).text(), 220);
      });
      if (Object.keys(obj).length >= 3 && Object.entries(obj).some(([k, v]) => k !== 'table_index' && v)) {
        tableRowsAll.push(obj);
      }
    }
  });

  // --- 6. ALL PAGE IMAGES ---
  const imageRows: Record<string, string>[] = [];
  const seenImg = new Set<string>();
  $('img').each((_, img) => {
    if (imageRows.length >= 100) return;
    if (isInsideIgnoredChrome(img as unknown as RawNode)) return;
    const $img = $(img);
    const url = readHighResImage($img, baseUrl);
    if (!url || seenImg.has(url)) return;
    if (/sprite|pixel|transparent-pixel|1x1|grey-pixel|nav-logo|icon/i.test(url)) return;
    seenImg.add(url);
    imageRows.push({
      image_url: url,
      alt_text: cleanText($img.attr('alt') ?? '', 140) || 'image',
      section: $img.closest('#imageBlock, #imgTagWrapperId, #ppd').length > 0 ? 'Gallery' : 'Content',
    });
  });

  // Assemble all discovered sections
  const sections: ScannedDatasetSection[] = [];

  if (
    fullDocument &&
    (fullDocument.sections.length >= 2 ||
      (fullDocument.sections.length >= 1 && fullDocument.wordCount >= 40))
  ) {
    const contentRows = fullDocument.sections.map((sec) => ({
      section_index: String(sec.index + 1),
      heading: sec.heading,
      question:
        sec.index === 0 || /^overview$/i.test(sec.heading.trim())
          ? `What is ${fullDocument.title}?`
          : `Explain ${sec.heading} in ${fullDocument.title}.`,
      content: sec.text,
      word_count: String(sec.wordCount),
      image_caption: sec.images[0]?.caption ?? '',
      image_url: sec.images[0]?.url ?? '',
    }));
    const contentVars = buildVarsFromRows(contentRows, 'Content').map((v) => ({
      ...v,
      keep: true,
      importance: (/^(heading|question|content|image_url)$/.test(v.name) ? 'high' : 'medium') as VariableImportance,
      reason: 'Full article section field',
    }));
    sections.push({
      id: 'content',
      title: 'Full article content',
      kind: 'content',
      rowCount: contentRows.length,
      rows: contentRows,
      variables: contentVars,
    });
  }

  if (catalogRows.length >= 2 && Object.keys(catalogRows[0]).length >= 2) {
    sections.push({
      id: 'catalog',
      title: isDetailPage ? 'Related items' : 'Catalog items',
      kind: 'catalog',
      rowCount: catalogRows.length,
      rows: catalogRows.slice(0, 500),
      variables: buildVarsFromRows(catalogRows, 'Catalog'),
    });
  }

  if (attrRows.length > 0) {
    sections.push({
      id: 'attributes',
      title: 'Attributes and specs',
      kind: 'attributes',
      rowCount: attrRows.length,
      rows: attrRows,
      variables: attrVars,
    });
  }

  if (reviewRows.length > 0) {
    sections.push({
      id: 'reviews',
      title: 'Customer reviews',
      kind: 'reviews',
      rowCount: reviewRows.length,
      rows: reviewRows,
      variables: buildVarsFromRows(reviewRows, 'Reviews'),
    });
  }

  if (tableRowsAll.length >= 3) {
    sections.push({
      id: 'tables',
      title: 'Data tables',
      kind: 'tables',
      rowCount: tableRowsAll.length,
      rows: tableRowsAll,
      variables: buildVarsFromRows(tableRowsAll, 'Table'),
    });
  }

  if (contentLinks.length >= 3) {
    sections.push({
      id: 'links',
      title: 'Page links',
      kind: 'links',
      rowCount: contentLinks.length,
      rows: contentLinks,
      variables: buildVarsFromRows(contentLinks, 'Links'),
    });
  }

  if (imageRows.length > 0) {
    sections.push({
      id: 'images',
      title: 'Page images',
      kind: 'images',
      rowCount: imageRows.length,
      rows: imageRows,
      variables: buildVarsFromRows(imageRows, 'Images'),
    });
  }

  const nextPageUrl = detectNextPageUrl($, baseUrl);
  const parseMs = Math.round((performance.now() - start) * 10) / 10;
  const totalRowsExtracted = sections.reduce((sum, s) => sum + s.rowCount, 0);
  const engineStats: EngineStats = {
    parseMs,
    htmlBytes,
    sectionsFound: sections.length,
    totalRowsExtracted,
    wordCount: fullDocument?.wordCount ?? 0,
    imageCount: imageRows.length,
    linkCount: contentLinks.length,
    tableCount,
    pagesScraped: 1,
    renderedWithBrowser: false,
    hydrationExtracted,
  };

  return {
    sections,
    fullDocument,
    isDetailPage,
    nextPageUrl,
    engineStats,
    aiFramingBrief: {
      title: pageTitle,
      url: baseUrl,
      isDetailPage,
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
