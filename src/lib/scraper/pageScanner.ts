import * as cheerio from 'cheerio';
import type {
  DocumentImage,
  DocumentSection,
  ExtractionMode,
  FullDocumentExtract,
  ScannedDatasetSection,
  ScannedVariable,
  VariableImportance,
} from '@/types/dataset';
import {
  inferHeuristicBlueprint,
  isLowQualityLinkDump,
  runSelectorBlueprint,
} from '@/lib/scraper/cheerioRunner';
import { extractJsonLdItems } from '@/lib/scraper/skeletonizer';
import { sanitizeIdentifier } from '@/lib/utils';

const CHROME_IGNORE =
  'script, style, svg, noscript, iframe, header, nav, footer, [role="navigation"], [role="banner"], [role="contentinfo"], #nav-belt, #nav-main, #navbar, #navFooter';

function cleanText(raw: string, maxLen = 400): string {
  return raw
    .replace(/[\u200e\u200f\u202a-\u202e]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function resolveUrl(value: string, baseUrl: string): string {
  const trimmed = value.trim();
  if (!trimmed || /^javascript:/i.test(trimmed)) return '';
  if (trimmed.startsWith('data:')) return '';
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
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
    const text = cleanText(el.text(), 600);
    if (text) return text;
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

function buildVariablesFromTabularRows(
  rows: Record<string, string>[],
  sectionName: string
): ScannedVariable[] {
  if (rows.length === 0) return [];
  const keys = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
  return keys.map((name) => {
    const sample =
      rows
        .map((r) => String(r[name] ?? '').trim())
        .find((v) => v.length > 0) ?? '';
    return {
      name,
      section: sectionName,
      sampleValue: sample.slice(0, 140),
      keep: true,
      importance: 'medium' as VariableImportance,
      reason: 'Extracted field',
    };
  });
}

function isSingleProductOrEntityPage($: cheerio.CheerioAPI): boolean {
  return (
    $('#productTitle').length > 0 ||
    $('#dp-container').length > 0 ||
    $('#ppd').length > 0 ||
    $('.product_main h1').length > 0 ||
    $('meta[property="og:type"]').attr('content') === 'product'
  );
}

const HIGH_VALUE_VAR_RE =
  /(title|name|quote|author|brand|price|mrp|discount|savings|rating|stars|review|availability|stock|description|highlight|heading|question|content|word_count|image_caption|image_url|main_image|category|model|weight|dimension|connectivity|dpi|sensor|battery|capacity|size|color|colour|material|resolution|memory|storage|processor|cpu|ram|upc|isbn|product_type|sku|warranty|tags|site|rank)/i;

const LOW_VALUE_VAR_RE =
  /(packer|importer|manufacturer_contact|best_sellers_rank|date_first_available|asin|generic_name|country_of_origin|customer_reviews|link_url|source_url|author_url|item_part_number|delivery|shipping_note|net_quantity|included_components_note)/i;

export function classifyVariableHeuristic(varName: string, sampleValue: string): {
  keep: boolean;
  importance: VariableImportance;
  reason: string;
} {
  const name = varName.toLowerCase();
  const sample = sampleValue.trim();

  if (!sample) {
    return { keep: false, importance: 'low', reason: 'Empty value on page' };
  }
  if (/^javascript:/i.test(sample)) {
    return { keep: false, importance: 'low', reason: 'Non data script link' };
  }
  if (LOW_VALUE_VAR_RE.test(name)) {
    return { keep: false, importance: 'low', reason: 'Boilerplate or packaging metadata' };
  }
  if (HIGH_VALUE_VAR_RE.test(name)) {
    return { keep: true, importance: 'high', reason: 'Core product or content attribute' };
  }
  return { keep: true, importance: 'medium', reason: 'Useful secondary attribute' };
}

const BOILERPLATE_HEADING_RE =
  /^(references|external links|see also|notes|further reading|navigation menu|citations|sources|bibliography|footnotes|gallery)$/i;

const DOC_ROOT_SELECTORS = [
  '#mw-content-text .mw-parser-output',
  'article',
  'main',
  '[role="main"]',
  '#content',
  '.post-content',
  '.entry-content',
];

const DOC_CLUTTER_SELECTORS = [
  'script',
  'style',
  'svg',
  'noscript',
  'iframe',
  'header',
  'nav',
  'footer',
  '.mw-editsection',
  'sup.reference',
  '.reference',
  '.reflist',
  '.navbox',
  '.vertical-navbox',
  '.sistersitebox',
  '.metadata',
  '.ambox',
  '.toc',
  '#toc',
  '.hatnote',
  '.shortdescription',
  '.mw-jump-link',
  '.noprint',
  '.infobox',
  '[role="navigation"]',
].join(', ');

export function extractFullDocument(html: string, baseUrl: string): FullDocumentExtract | null {
  const $ = cheerio.load(html);
  const title =
    cleanText($('#firstHeading').first().text(), 220) ||
    cleanText($('#productTitle').first().text(), 220) ||
    cleanText($('article h1, main h1, h1').first().text(), 220) ||
    cleanText($('meta[property="og:title"]').attr('content') ?? '', 220) ||
    cleanText($('title').first().text(), 220) ||
    'Untitled page';

  let root: cheerio.Cheerio<any> = $('body').first();
  for (const sel of DOC_ROOT_SELECTORS) {
    const cand = $(sel).first();
    if (cand.length > 0 && cand.text().replace(/\s+/g, ' ').trim().length >= 160) {
      root = cand;
      break;
    }
  }

  const rootHtml = root.html();
  if (!rootHtml) return null;

  const $doc = cheerio.load(`<div id="_r2d_root">${rootHtml}</div>`);
  $doc(DOC_CLUTTER_SELECTORS).remove();

  const sections: DocumentSection[] = [];
  let current: DocumentSection = {
    index: 0,
    heading: 'Overview',
    level: 2,
    paragraphs: [],
    text: '',
    wordCount: 0,
    images: [],
  };
  const seenImg = new Set<string>();
  const seenPara = new Set<string>();
  let totalChars = 0;
  let skippingBoilerplate = false;
  const MAX_TOTAL_CHARS = 180000;

  const flushSection = () => {
    current.text = current.paragraphs.join('\n\n');
    current.wordCount = current.text.trim() ? current.text.trim().split(/\s+/).length : 0;
    if (current.wordCount > 0 || current.images.length > 0) {
      current.index = sections.length;
      sections.push(current);
    }
  };

  const addParagraph = (raw: string) => {
    if (skippingBoilerplate || totalChars >= MAX_TOTAL_CHARS) return;
    const text = raw
      .replace(/\[\d+\]/g, '')
      .replace(/\[\s*edit\s*\]/gi, '')
      .replace(/[\u200e\u200f\u202a-\u202e]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length < 20) return;
    const sig = text.slice(0, 90);
    if (seenPara.has(sig)) return;
    seenPara.add(sig);

    const allowed = Math.max(0, MAX_TOTAL_CHARS - totalChars);
    const clipped = text.length > allowed ? text.slice(0, allowed) : text;
    current.paragraphs.push(clipped);
    totalChars += clipped.length;
  };

  const addImage = ($img: cheerio.Cheerio<any>, captionHint = '') => {
    if (skippingBoilerplate) return;
    const src = readHighResImage($img, baseUrl);
    if (!src || seenImg.has(src)) return;
    if (/sprite|pixel|1x1|transparent|icon|logo|wikimedia-button|poweredby|math\/render|static\/images/i.test(src)) {
      return;
    }
    const w = Number($img.attr('width') ?? 0);
    const h = Number($img.attr('height') ?? 0);
    if ((w > 0 && w < 60) || (h > 0 && h < 45)) return;
    seenImg.add(src);
    const caption = cleanText(captionHint || $img.attr('alt') || '', 220);
    current.images.push({ url: src, caption });
  };

  // Traverse content nodes in document order
  $doc('#_r2d_root')
    .find('h2, h3, h4, p, ul, ol, blockquote, figure, .thumb, img')
    .each((_, el) => {
      if (totalChars >= MAX_TOTAL_CHARS) return false;
      const $el = $doc(el);
      const tag = ((el as unknown as { tagName?: string }).tagName ?? '').toLowerCase();

      if (tag === 'h2' || tag === 'h3' || tag === 'h4') {
        const headingText = cleanText(
          $el.text().replace(/\[\s*edit\s*\]/gi, ''),
          140
        );
        if (!headingText) return;

        // Avoid breaking into boilerplate sections at h2 level
        if (BOILERPLATE_HEADING_RE.test(headingText)) {
          flushSection();
          skippingBoilerplate = true;
          current = {
            index: sections.length,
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
        flushSection();
        current = {
          index: sections.length,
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
        $el.find('img').each((_, img) => addImage($doc(img), caption));
        return;
      }

      if (tag === 'img') {
        if ($el.closest('figure, .thumb').length > 0) return;
        addImage($el);
        return;
      }

      if (tag === 'p' || tag === 'blockquote') {
        if ($el.closest('figure, .thumb, blockquote').length > 0 && tag === 'p') {
          if ($el.closest('figure, .thumb').length > 0) return;
        }
        addParagraph($el.text());
        return;
      }

      if (tag === 'ul' || tag === 'ol') {
        if ($el.parents('ul, ol').length > 0) return;
        const items: string[] = [];
        $el.find('> li').slice(0, 40).each((_, li) => {
          const itemTxt = cleanText($doc(li).text().replace(/\[\d+\]/g, ''), 360);
          if (itemTxt.length >= 6) items.push(`- ${itemTxt}`);
        });
        if (items.length > 0) {
          addParagraph(items.join('\n'));
        }
      }
    });

  flushSection();

  if (sections.length === 0) return null;

  const wordCount = sections.reduce((sum, s) => sum + s.wordCount, 0);
  const imageCount = sections.reduce((sum, s) => sum + s.images.length, 0);

  if (wordCount < 15 && imageCount === 0) return null;

  return {
    title,
    url: baseUrl,
    wordCount,
    sectionCount: sections.length,
    imageCount,
    sections,
  };
}

export function heuristicCurateVariables(
  sections: ScannedDatasetSection[],
  extractionMode: ExtractionMode,
  isDetailPage = false,
  fullDocument: FullDocumentExtract | null = null
): {
  activeSectionId: string;
  sections: ScannedDatasetSection[];
} {
  const curatedSections = sections.map((sec) => ({
    ...sec,
    variables: sec.variables.map((v) => {
      const verdict = classifyVariableHeuristic(v.name, v.sampleValue);
      return {
        ...v,
        keep: verdict.keep,
        importance: verdict.importance,
        reason: verdict.reason,
      };
    }),
  }));

  const findByKind = (kind: ScannedDatasetSection['kind']) =>
    curatedSections.find((s) => s.kind === kind && s.rowCount > 0);

  let chosen: ScannedDatasetSection | undefined;

  if (extractionMode === 'list') {
    chosen =
      findByKind('catalog') ??
      findByKind('content') ??
      findByKind('tables') ??
      findByKind('reviews') ??
      findByKind('attributes') ??
      findByKind('images');
  } else if (extractionMode === 'detail') {
    chosen =
      findByKind('attributes') ??
      findByKind('content') ??
      findByKind('tables') ??
      findByKind('reviews') ??
      findByKind('images');
  } else {
    const catalog = findByKind('catalog');
    const content = findByKind('content');
    const tables = findByKind('tables');
    const attrs = findByKind('attributes');
    const catalogHasRichCols = Boolean(catalog && catalog.variables.length >= 2);
    const hasRichProductAttrs = Boolean(attrs && isDetailPage && attrs.rowCount >= 4);
    const isDataTablePage = Boolean(
      tables &&
        tables.rowCount >= 8 &&
        !isDetailPage &&
        (!fullDocument ||
          fullDocument.wordCount < 2500 ||
          (tables.rowCount >= 15 && (content?.rowCount ?? 0) <= 6))
    );
    const isRichArticle = Boolean(
      content &&
        !isDetailPage &&
        fullDocument &&
        (fullDocument.wordCount >= 250 || fullDocument.sections.length >= 3)
    );
    const hasSubstantialContent = Boolean(
      content && !hasRichProductAttrs && fullDocument && fullDocument.wordCount >= 80
    );

    if (hasRichProductAttrs) {
      chosen = attrs;
    } else if (isDataTablePage) {
      chosen = tables;
    } else if (catalog && catalog.rowCount >= 4 && catalogHasRichCols && !isDetailPage) {
      // On prose-heavy encyclopedic pages (like Wikipedia), prefer full article content
      // unless catalog cards clearly represent a store/feed (e.g. have price/quote/rank/author).
      const looksLikeStoreOrFeed = catalog.variables.some((v) =>
        /^(price|quote|author|rank|site|rating)$/i.test(v.name)
      );
      chosen = isRichArticle && !looksLikeStoreOrFeed ? content : catalog;
    } else if (isRichArticle) {
      chosen = content;
    } else if (tables && tables.rowCount >= 4) {
      chosen = tables;
    } else if (hasSubstantialContent) {
      chosen = content;
    } else if (attrs && attrs.rowCount >= 2) {
      chosen = attrs;
    } else {
      chosen =
        content ??
        catalog ??
        tables ??
        findByKind('reviews') ??
        attrs ??
        findByKind('links') ??
        findByKind('images');
    }
  }

  return {
    activeSectionId: chosen?.id ?? curatedSections[0]?.id ?? 'attributes',
    sections: curatedSections,
  };
}

export function heuristicFilterVariablesByInstruction(
  variables: Array<{ name: string; section: string; sampleValue: string }>,
  instruction: string
): Array<{ name: string; keep: boolean; importance: VariableImportance; reason: string }> {
  const lower = instruction.toLowerCase();
  const removeSplit = lower.split(/\b(?:remove|drop|exclude|hide|without)\b/);
  const keepPart = removeSplit[0] ?? '';
  const removePart = removeSplit.slice(1).join(' ');

  const wantsOnlyHigh = /\b(important|essential|key|core|high priority|main only)\b/.test(lower);

  const tokensFrom = (text: string) =>
    text
      .split(/[^a-z0-9_]+/)
      .filter((t) => t.length >= 2 && !/^(only|keep|show|the|and|with|for|from|all|variables|fields|columns|info|information|data)$/.test(t));

  const keepTokens = tokensFrom(keepPart);
  const removeTokens = tokensFrom(removePart);

  return variables.map((v) => {
    const hay = `${v.name} ${v.section}`.toLowerCase();
    const hitRemove = removeTokens.some((tok) => hay.includes(tok));
    const hitKeep = keepTokens.some((tok) => hay.includes(tok));

    if (hitRemove && !hitKeep) {
      return {
        name: v.name,
        keep: false,
        importance: 'low',
        reason: 'Matched exclusion terms',
      };
    }
    if (wantsOnlyHigh && !hitKeep) {
      const h = classifyVariableHeuristic(v.name, v.sampleValue);
      return {
        name: v.name,
        keep: h.importance === 'high',
        importance: h.importance,
        reason: h.reason,
      };
    }
    if (keepTokens.length > 0 && !wantsOnlyHigh) {
      if (hitKeep) {
        return {
          name: v.name,
          keep: true,
          importance: 'high',
          reason: 'Matched requested terms',
        };
      }
      return {
        name: v.name,
        keep: false,
        importance: 'low',
        reason: 'Not requested in filter prompt',
      };
    }

    const h = classifyVariableHeuristic(v.name, v.sampleValue);
    return { name: v.name, ...h };
  });
}

export function scanEntirePage(html: string, baseUrl: string): {
  sections: ScannedDatasetSection[];
  isDetailPage: boolean;
  fullDocument: FullDocumentExtract | null;
} {
  const $ = cheerio.load(html);
  const isDetailPage = isSingleProductOrEntityPage($);
  const jsonLdItems = extractJsonLdItems(html);
  const fullDocument = extractFullDocument(html, baseUrl);

  // Strip chrome scripts/nav/headers/footers on a cloned instance for clean table/bullet/image scanning
  const $clean = cheerio.load(html);
  $clean(CHROME_IGNORE).remove();

  // --- SECTION 1: ATTRIBUTES & SPECS (Multi-row key-value dataset) ---
  const attrRows: Record<string, string>[] = [];
  const seenAttrKeys = new Set<string>();
  const attrVars: ScannedVariable[] = [];

  const mainImageUrl =
    (() => {
      const img = $('#landingImage, #imgTagWrapperId img, .product_gallery img').first();
      return img.length > 0 ? readHighResImage(img, baseUrl) : '';
    })() ||
    resolveUrl(firstAttr($, ['meta[property="og:image"]'], 'content'), baseUrl);

  const pushAttr = (section: string, rawVar: string, rawVal: string, attachImg = false) => {
    const variable = sanitizeIdentifier(rawVar, '');
    const value = cleanText(rawVal, 600);
    if (!variable || !value || variable.length > 48) return;
    const dedupeKey = `${variable}::${value.slice(0, 80)}`;
    if (seenAttrKeys.has(dedupeKey)) return;
    // Also skip duplicate exact variable keys for non-highlight core entries
    if (section === 'Core' && attrRows.some((r) => r.variable === variable)) return;
    seenAttrKeys.add(dedupeKey);

    attrRows.push({
      section,
      variable,
      value,
      image_url: attachImg ? mainImageUrl : '',
    });

    if (!attrVars.some((v) => v.name === variable)) {
      attrVars.push({
        name: variable,
        section,
        sampleValue: value.slice(0, 140),
        keep: true,
        importance: 'medium',
        reason: 'Scanned from page',
      });
    }
  };

  // Core entity fields
  const title =
    firstText($, [
      '#productTitle',
      'h1[itemprop="name"]',
      '.product_main h1',
      'article h1',
      'main h1',
      'h1',
    ]) ||
    firstAttr($, ['meta[property="og:title"]'], 'content') ||
    cleanText($('title').first().text(), 260);

  if (title) pushAttr('Core', 'title', title, Boolean(mainImageUrl));

  const brand =
    firstText($, ['#bylineInfo', '[itemprop="brand"] [itemprop="name"]', '[itemprop="brand"]'])
      .replace(/^(Visit the |Brand:\s*)/i, '')
      .replace(/\s+Store$/i, '')
      .trim() || firstAttr($, ['meta[property="product:brand"]'], 'content');
  if (brand) pushAttr('Core', 'brand', brand);

  const price =
    firstText($, [
      '.a-price .a-offscreen',
      '#priceblock_dealprice',
      '#priceblock_ourprice',
      '.price_color',
      '[itemprop="price"]',
      '.product-price',
      '.price',
    ]) || firstAttr($, ['[itemprop="price"]', 'meta[property="product:price:amount"]'], 'content');
  if (price) pushAttr('Core', 'price', price.slice(0, 60));

  const mrp = firstText($, ['.basisPrice .a-offscreen', '.a-text-price .a-offscreen']);
  if (mrp && mrp !== price) pushAttr('Core', 'mrp', mrp.slice(0, 60));

  const discount = firstText($, ['.savingsPercentage']);
  if (discount) pushAttr('Core', 'discount', discount.slice(0, 40));

  const rating =
    firstAttr($, ['#acrPopover'], 'title') ||
    firstText($, ['#acrPopover .a-icon-alt', '[itemprop="ratingValue"]', '.star-rating']) ||
    firstAttr($, ['[itemprop="ratingValue"]'], 'content');
  if (rating) {
    // Handle books.toscrape class="star-rating Three"
    if (/^star-rating/i.test(rating) || rating === '') {
      const cls = $('.star-rating').first().attr('class') ?? '';
      if (cls) pushAttr('Core', 'rating', cls.replace('star-rating', '').trim());
    } else {
      pushAttr('Core', 'rating', rating.slice(0, 60));
    }
  } else {
    const starCls = $('.star-rating').first().attr('class');
    if (starCls) {
      pushAttr('Core', 'rating', starCls.replace('star-rating', '').trim());
    }
  }

  const reviewsCount =
    firstText($, ['#acrCustomerReviewText', '[itemprop="reviewCount"]']) ||
    firstAttr($, ['[itemprop="reviewCount"]'], 'content');
  if (reviewsCount) pushAttr('Core', 'reviews_count', reviewsCount.slice(0, 60));

  const availability = firstText($, [
    '#availability span',
    '#availability',
    '.instock.availability',
    '[itemprop="availability"]',
  ]);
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

  const description =
    firstText($, ['#productDescription p', '#product_description ~ p', '[itemprop="description"]']) ||
    firstAttr($, ['meta[property="og:description"]', 'meta[name="description"]'], 'content');
  if (description) pushAttr('Core', 'description', description);

  if (mainImageUrl) {
    pushAttr('Media', 'main_image', mainImageUrl, true);
  }

  // Merge single-item JSON-LD fields
  if (jsonLdItems.length === 1) {
    for (const [k, v] of Object.entries(jsonLdItems[0])) {
      if (v) pushAttr('Structured Data', k, v, k === 'image_url');
    }
  }

  // Technical spec & overview tables across the ENTIRE document
  $(
    '#productDetails_techSpec_section_1 tr, #productDetails_detailBullets_sections1 tr, #productOverview_feature_div tr, .prodDetTable tr, table.table-striped tr, table.infobox tr'
  ).each((_, tr) => {
    const k = cleanText($(tr).find('th, td.a-span3').first().text(), 80);
    const v = cleanText($(tr).find('td').last().text(), 280);
    if (k && v && k !== v) {
      pushAttr('Specifications', k, v);
    }
  });

  // Amazon detail bullets (Key : Value format)
  $('#detailBullets_feature_div li span.a-list-item').each((_, el) => {
    const raw = cleanText($(el).text(), 280);
    const colonIdx = raw.indexOf(':');
    if (colonIdx > 1 && colonIdx < 48) {
      pushAttr('Specifications', raw.slice(0, colonIdx), raw.slice(colonIdx + 1));
    }
  });

  // Definition lists (<dl><dt><dd>)
  $clean('dl').each((_, dl) => {
    const dts = $clean(dl).find('dt');
    const dds = $clean(dl).find('dd');
    const n = Math.min(dts.length, dds.length, 30);
    for (let i = 0; i < n; i += 1) {
      const k = cleanText($clean(dts[i]).text(), 80);
      const v = cleanText($clean(dds[i]).text(), 240);
      if (k && v) pushAttr('Specifications', k, v);
    }
  });

  // Product highlights / bullet points
  let hIdx = 0;
  $('#feature-bullets li span.a-list-item, .feature-bullets li').each((_, el) => {
    const txt = cleanText($(el).text(), 320);
    if (txt && txt.length >= 10 && hIdx < 12) {
      hIdx += 1;
      pushAttr('Highlights', `highlight_${hIdx}`, txt);
    }
  });

  // If sparse (e.g. article/blog/wiki page), pull main heading + paragraph pairs
  if (attrRows.length < 6) {
    let secIdx = 0;
    $clean('main h2, main h3, article h2, article h3').each((_, heading) => {
      if (secIdx >= 10) return;
      const hText = cleanText($clean(heading).text(), 80);
      const nextP = cleanText($clean(heading).nextAll('p').first().text(), 360);
      if (hText && nextP && nextP.length >= 30) {
        secIdx += 1;
        pushAttr('Page Sections', hText, nextP);
      }
    });
  }

  const sections: ScannedDatasetSection[] = [];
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

  // --- SECTION 2: CATALOG & RELATED ITEMS ---
  let catalogRows: Record<string, string>[] = [];

  // Try heuristic listing blueprint first (books.toscrape, quotes.toscrape, HN, generic cards)
  const heuristic = inferHeuristicBlueprint(html);
  if (heuristic) {
    const candidate = runSelectorBlueprint(html, heuristic, baseUrl);
    if (!isLowQualityLinkDump(candidate) && candidate.length >= 2) {
      catalogRows = candidate;
    }
  }

  // Amazon search results / related product carousels
  if (catalogRows.length === 0) {
    const amzCards = $(
      '[data-component-type="s-search-result"], .p13n-sc-uncoverable-faceout, .a-carousel-card'
    );
    const items: Record<string, string>[] = [];
    amzCards.slice(0, 60).each((_, card) => {
      const $c = $(card);
      const cTitle = cleanText(
        $c.find('h2 a span, ._cDEzb_p13n-sc-css-line-clamp-3_g3dy1, .a-truncate-full, img').first().text() ||
          $c.find('img').first().attr('alt') ||
          '',
        220
      );
      const cPrice = cleanText($c.find('.a-price .a-offscreen, ._cDEzb_p13n-sc-price_3mJ9Z, .p13n-sc-price').first().text(), 40);
      const cRating = cleanText($c.find('.a-icon-alt').first().text(), 40);
      const cImg = $c.find('img').first().length > 0 ? readHighResImage($c.find('img').first(), baseUrl) : '';
      const cUrl = resolveUrl($c.find('a[href]').first().attr('href') ?? '', baseUrl);
      if (cTitle && cTitle.length >= 8 && (cPrice || cImg)) {
        items.push({
          title: cTitle,
          price: cPrice,
          rating: cRating,
          image_url: cImg,
          product_url: cUrl,
        });
      }
    });
    if (items.length >= 2) {
      catalogRows = items;
    }
  }

  // JSON-LD multi-item fallback
  if (catalogRows.length === 0 && jsonLdItems.length >= 2) {
    catalogRows = jsonLdItems;
  }

  // Ignore bogus 1-column catalog dumps (such as bare heading lists)
  const catalogColCount = catalogRows.length > 0 ? Object.keys(catalogRows[0]).length : 0;
  if (catalogRows.length >= 2 && catalogColCount >= 2) {
    sections.push({
      id: 'catalog',
      title: isDetailPage ? 'Related items' : 'Catalog items',
      kind: 'catalog',
      rowCount: catalogRows.length,
      rows: catalogRows.slice(0, 500),
      variables: buildVariablesFromTabularRows(catalogRows, 'Catalog'),
    });
  }

  // --- SECTION 3: CUSTOMER REVIEWS ---
  const reviewRows: Record<string, string>[] = [];
  $('[data-hook="review"], [itemprop="review"], .review-card').slice(0, 40).each((_, el) => {
    const $r = $(el);
    const reviewer = cleanText($r.find('.a-profile-name, [itemprop="author"]').first().text(), 80);
    const rRating = cleanText($r.find('[data-hook="review-star-rating"], .review-rating, [itemprop="ratingValue"]').first().text(), 40);
    const rTitle = cleanText($r.find('[data-hook="review-title"] span:not(.a-letter-space), .review-title').first().text(), 140);
    const rText = cleanText($r.find('[data-hook="review-body"] span, [itemprop="reviewBody"], .review-text').first().text(), 400);
    const rDate = cleanText($r.find('[data-hook="review-date"], [itemprop="datePublished"]').first().text(), 60);
    if (rText || rTitle) {
      reviewRows.push({
        reviewer,
        rating: rRating,
        title: rTitle,
        review_text: rText,
        date: rDate,
      });
    }
  });

  if (reviewRows.length > 0) {
    sections.push({
      id: 'reviews',
      title: 'Customer reviews',
      kind: 'reviews',
      rowCount: reviewRows.length,
      rows: reviewRows,
      variables: buildVariablesFromTabularRows(reviewRows, 'Reviews'),
    });
  }

  // --- SECTION 4: DATA TABLES (3+ rows, 2+ data columns) ---
  let bestTableRows: Record<string, string>[] = [];
  $clean('table').each((_, tbl) => {
    const $tbl = $clean(tbl);
    // Skip key-value spec tables already captured
    const idAttr = ($tbl.attr('id') ?? '').toLowerCase();
    if (/productdetails|productoverview|infobox/.test(idAttr)) return;
    const bodyTrs = $tbl.find('tbody tr');
    if (bodyTrs.length < 3) return;
    const firstCells = bodyTrs.first().find('td');
    if (firstCells.length < 3) return;

    const headers = $tbl
      .find('thead th, tr:first-child th')
      .slice(0, 10)
      .map((i, th) => sanitizeIdentifier($clean(th).text(), `col_${i + 1}`))
      .get();

    const rows: Record<string, string>[] = [];
    bodyTrs.slice(0, 200).each((_, tr) => {
      const tds = $clean(tr).find('td');
      if (tds.length < 2) return;
      const obj: Record<string, string> = {};
      tds.slice(0, 10).each((i, td) => {
        const key = headers[i] || `col_${i + 1}`;
        obj[key] = cleanText($clean(td).text(), 220);
      });
      if (Object.values(obj).some(Boolean)) rows.push(obj);
    });

    if (rows.length > bestTableRows.length) {
      bestTableRows = rows;
    }
  });

  if (bestTableRows.length >= 3) {
    sections.push({
      id: 'tables',
      title: 'Data tables',
      kind: 'tables',
      rowCount: bestTableRows.length,
      rows: bestTableRows,
      variables: buildVariablesFromTabularRows(bestTableRows, 'Table'),
    });
  }

  // --- SECTION 5: PAGE IMAGES ---
  const imageRows: Record<string, string>[] = [];
  const seenImg = new Set<string>();
  $clean('img').each((_, img) => {
    if (imageRows.length >= 80) return;
    const $img = $clean(img);
    const url = readHighResImage($img, baseUrl);
    if (!url || seenImg.has(url)) return;
    if (/sprite|pixel|transparent-pixel|1x1|grey-pixel|nav-logo|icon/i.test(url)) return;
    const alt = cleanText($img.attr('alt') ?? '', 120);
    seenImg.add(url);
    imageRows.push({
      image_url: url,
      alt_text: alt || 'product_image',
      section: $img.closest('#imageBlock, #imgTagWrapperId, #ppd').length > 0 ? 'Gallery' : 'Content',
    });
  });

  if (imageRows.length > 0) {
    sections.push({
      id: 'images',
      title: 'Page images',
      kind: 'images',
      rowCount: imageRows.length,
      rows: imageRows,
      variables: buildVariablesFromTabularRows(imageRows, 'Images'),
    });
  }

  // --- SECTION 6: FULL ARTICLE / DOCUMENT CONTENT (Wikipedia, blogs, docs) ---
  if (fullDocument && fullDocument.sections.length >= 2) {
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
    const contentVars = buildVariablesFromTabularRows(contentRows, 'Content').map((v) => ({
      ...v,
      keep: true,
      importance:
        /^(heading|question|content|image_url)$/.test(v.name)
          ? ('high' as VariableImportance)
          : ('medium' as VariableImportance),
      reason: 'Full article section field',
    }));
    sections.unshift({
      id: 'content',
      title: 'Full article content',
      kind: 'content',
      rowCount: contentRows.length,
      rows: contentRows,
      variables: contentVars,
    });
  }

  return { sections, isDetailPage, fullDocument };
}
