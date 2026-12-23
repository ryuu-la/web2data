import * as cheerio from 'cheerio';
import type { SelectorBlueprint, SelectorBlueprintColumn } from '@/types/dataset';
import { sanitizeIdentifier } from '@/lib/utils';

function resolveMaybeUrl(value: string, baseUrl: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/^javascript:/i.test(trimmed)) return '';
  if (trimmed.startsWith('data:')) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

function extractImageAttr($el: cheerio.Cheerio<any>, baseUrl: string): string {
  const oldHires = $el.attr('data-old-hires')?.trim();
  if (oldHires && /^https?:|^\/\//.test(oldHires)) {
    return resolveMaybeUrl(oldHires, baseUrl);
  }
  const dynamicImg = $el.attr('data-a-dynamic-image')?.trim();
  if (dynamicImg) {
    try {
      const parsed = JSON.parse(dynamicImg) as Record<string, unknown>;
      const firstUrl = Object.keys(parsed)[0];
      if (firstUrl) return resolveMaybeUrl(firstUrl, baseUrl);
    } catch {
      // ignore malformed JSON
    }
  }
  const candidate =
    $el.attr('src')?.trim() ||
    $el.attr('data-src')?.trim() ||
    $el.attr('data-lazy-src')?.trim() ||
    $el.attr('content')?.trim() ||
    '';
  return resolveMaybeUrl(candidate, baseUrl);
}

function extractSingleCellValue(
  $scope: cheerio.Cheerio<any>,
  col: SelectorBlueprintColumn,
  baseUrl: string
): string {
  const isSelf = !col.selector || col.selector === ':self' || col.selector === '.' || col.selector === ':root';
  const $matches = isSelf ? $scope : $scope.find(col.selector);

  if ($matches.length === 0) return '';

  if (col.attr === 'list') {
    const items: string[] = [];
    $matches.slice(0, 10).each((_, node) => {
      const txt = $scope.find(node).text().replace(/\s+/g, ' ').trim();
      if (txt && !items.includes(txt)) items.push(txt);
    });
    return items.join(' • ').slice(0, 1500);
  }

  const $target = $matches.first();
  if (col.attr === 'text' || !col.attr) {
    return $target.text().replace(/\s+/g, ' ').trim();
  }
  if (col.attr === 'html') {
    return $target.html()?.trim() ?? '';
  }
  if (col.attr === 'src' || col.type === 'IMAGE') {
    const imgUrl = extractImageAttr($target, baseUrl);
    if (imgUrl) return imgUrl;
  }

  let raw = $target.attr(col.attr)?.trim() ?? '';
  if (raw && (col.attr === 'href' || col.attr === 'src' || col.type === 'URL' || col.type === 'IMAGE')) {
    raw = resolveMaybeUrl(raw, baseUrl);
  }
  if (/^javascript:/i.test(raw)) return '';
  return raw;
}

export function runSelectorBlueprint(
  html: string,
  blueprint: SelectorBlueprint,
  baseUrl: string
): Record<string, string>[] {
  const $ = cheerio.load(html);
  const mode = blueprint.mode ?? 'list';

  if (mode === 'detail') {
    const isRoot =
      !blueprint.rowSelector ||
      blueprint.rowSelector === 'body' ||
      blueprint.rowSelector === ':root' ||
      blueprint.rowSelector === 'html';
    const $scope = isRoot ? $('body').first() : $(blueprint.rowSelector).first();
    const effectiveScope = $scope.length > 0 ? $scope : $('body').first();

    const record: Record<string, string> = {};
    let nonEmpty = 0;

    for (const col of blueprint.columns) {
      const colName = sanitizeIdentifier(col.name, 'field');
      let raw = '';
      if (col.attr === 'list') {
        const items: string[] = [];
        effectiveScope
          .find(col.selector)
          .slice(0, 10)
          .each((_, node) => {
            const txt = $(node).text().replace(/\s+/g, ' ').trim();
            if (txt && !items.includes(txt)) items.push(txt);
          });
        raw = items.join(' • ').slice(0, 1500);
      } else {
        raw = extractSingleCellValue(effectiveScope, col, baseUrl);
      }
      record[colName] = raw;
      if (raw) nonEmpty += 1;
    }

    return nonEmpty > 0 ? [record] : [];
  }

  const rows: Record<string, string>[] = [];

  $(blueprint.rowSelector).each((_, el) => {
    const $row = $(el);
    const record: Record<string, string> = {};
    let nonEmptyCount = 0;
    let onlyBadLinks = true;
    let sawLink = false;

    for (const col of blueprint.columns) {
      const colName = sanitizeIdentifier(col.name, 'field');
      const raw = extractSingleCellValue($row, col, baseUrl);
      if (col.attr === 'href' || col.type === 'URL') {
        sawLink = true;
        if (raw && !raw.includes('#') && !/^javascript:/i.test(raw)) {
          onlyBadLinks = false;
        }
      }
      record[colName] = raw;
      if (raw) nonEmptyCount += 1;
    }

    if (nonEmptyCount > 0 && !(sawLink && onlyBadLinks && blueprint.columns.length <= 2)) {
      rows.push(record);
    }
  });

  return rows;
}

const NAV_DUMP_TEXT_RE =
  /^(main content|about this item|buying options|compare with similar|videos|reviews|search\s+alt|cart\s+shift|home\s+shift|orders\s+shift|skip to|sign in|menu|privacy|terms|keyboard shortcuts)/i;

export function isLowQualityLinkDump(rows: Record<string, string>[]): boolean {
  if (rows.length === 0) return true;

  const keys = Object.keys(rows[0]).map((k) => k.toLowerCase());
  const urlLikeKeys = keys.filter((k) => /(url|href|link)$/.test(k));
  const textKeys = keys.filter((k) => /(text|title|name|label)$/.test(k));

  // Count javascript: and jump-anchor URLs across all cells
  let urlValues = 0;
  let badUrls = 0;
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      const val = String(row[key] ?? '').trim();
      if (!val) continue;
      if (/^javascript:/i.test(val)) {
        urlValues += 1;
        badUrls += 1;
      } else if (urlLikeKeys.includes(key.toLowerCase())) {
        urlValues += 1;
        if (val.includes('#') && !val.includes('#/')) {
          badUrls += 1;
        }
      }
    }
  }

  if (urlValues > 0 && badUrls / urlValues > 0.4) {
    return true;
  }

  // Only link_text + link_url columns where text looks like nav shortcuts
  const onlyLinkCols = keys.every(
    (k) => /^(link_text|link_url|href|url|text|anchor|label)$/.test(k)
  );
  if (onlyLinkCols && keys.length <= 2) {
    let navMatches = 0;
    let totalChecked = 0;
    for (const row of rows) {
      const label = textKeys.map((tk) => String(row[tk] ?? '')).find(Boolean) ?? '';
      if (!label) continue;
      totalChecked += 1;
      if (NAV_DUMP_TEXT_RE.test(label.trim())) navMatches += 1;
    }
    if (totalChecked > 0 && navMatches / totalChecked >= 0.35) {
      return true;
    }
  }

  return false;
}

function firstText($: cheerio.CheerioAPI, selectors: string[]): string {
  for (const sel of selectors) {
    const el = $(sel).first();
    if (el.length === 0) continue;
    const text = el.text().replace(/\s+/g, ' ').trim();
    if (text) return text;
  }
  return '';
}

function firstAttr($: cheerio.CheerioAPI, selectors: string[], attr: string): string {
  for (const sel of selectors) {
    const el = $(sel).first();
    if (el.length === 0) continue;
    const val = el.attr(attr)?.trim();
    if (val) return val;
  }
  return '';
}

export function extractDetailPageData(
  html: string,
  baseUrl: string
): { rows: Record<string, string>[]; blueprint: SelectorBlueprint } | null {
  const $ = cheerio.load(html);

  const title =
    firstText($, [
      '#productTitle',
      'h1[itemprop="name"]',
      'article h1',
      'main h1',
      '.product_main h1',
      'h1',
    ]) ||
    firstAttr($, ['meta[property="og:title"]'], 'content') ||
    $('title').first().text().replace(/\s+/g, ' ').trim();

  if (!title) return null;

  const brand =
    firstText($, ['#bylineInfo', '[itemprop="brand"] [itemprop="name"]', '[itemprop="brand"]'])
      .replace(/^(Visit the |Brand:\s*)/i, '')
      .replace(/\s+Store$/i, '')
      .trim() || firstAttr($, ['meta[property="product:brand"]'], 'content');

  const rawPrice =
    firstText($, [
      '.a-price .a-offscreen',
      '#priceblock_dealprice',
      '#priceblock_ourprice',
      '.price_color',
      '[data-price-amount]',
      '[itemprop="price"]',
      '.product-price',
      '.price',
    ]) ||
    firstAttr($, ['[itemprop="price"]', 'meta[property="product:price:amount"]'], 'content');

  const price = rawPrice.slice(0, 60);

  const rating =
    firstAttr($, ['#acrPopover'], 'title') ||
    firstText($, ['#acrPopover .a-icon-alt', '[itemprop="ratingValue"]', '.star-rating']) ||
    firstAttr($, ['[itemprop="ratingValue"]'], 'content');

  const reviewsCount =
    firstText($, ['#acrCustomerReviewText', '[itemprop="reviewCount"]', '#reviews-medley-footer']) ||
    firstAttr($, ['[itemprop="reviewCount"]'], 'content');

  const availability =
    firstText($, ['#availability span', '#availability', '.instock.availability', '[itemprop="availability"]'])
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);

  const landingImg = $('#landingImage, #imgTagWrapperId img, .product_gallery img, main img').first();
  const imageUrl =
    (landingImg.length > 0 ? extractImageAttr(landingImg, baseUrl) : '') ||
    resolveMaybeUrl(firstAttr($, ['meta[property="og:image"]'], 'content'), baseUrl);

  const bulletItems: string[] = [];
  $('#feature-bullets li span.a-list-item, .feature-bullets li, [itemprop="description"] li')
    .slice(0, 8)
    .each((_, el) => {
      const txt = $(el).text().replace(/\s+/g, ' ').trim();
      if (txt && txt.length > 4 && !bulletItems.includes(txt)) bulletItems.push(txt);
    });

  let description =
    firstText($, ['#productDescription p', '#product_description ~ p', '[itemprop="description"]']) ||
    firstAttr($, ['meta[property="og:description"]', 'meta[name="description"]'], 'content');

  if (!description) {
    const paras: string[] = [];
    $('article p, main p')
      .slice(0, 4)
      .each((_, p) => {
        const txt = $(p).text().replace(/\s+/g, ' ').trim();
        if (txt.length >= 40) paras.push(txt);
      });
    description = paras.join(' ');
  }

  // Extract up to 8 key specs from product/infobox tables
  const specs: Array<{ key: string; val: string }> = [];
  const seenKeys = new Set<string>();
  const reservedKeys = new Set([
    'title',
    'brand',
    'price',
    'rating',
    'reviews_count',
    'availability',
    'highlights',
    'description',
    'image_url',
    'source_url',
  ]);

  const addSpec = (rawKey: string, rawVal: string) => {
    if (specs.length >= 8) return;
    const key = sanitizeIdentifier(rawKey, '');
    const val = rawVal.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!key || !val || key.length > 32 || reservedKeys.has(key) || seenKeys.has(key)) return;
    seenKeys.add(key);
    specs.push({ key, val });
  };

  $(
    '#productDetails_techSpec_section_1 tr, #productDetails_detailBullets_sections1 tr, .prodDetTable tr, table.table-striped tr, table.infobox tr'
  ).each((_, tr) => {
    const k = $(tr).find('th').first().text().replace(/\s+/g, ' ').trim();
    const v = $(tr).find('td').first().text().replace(/\u200e|\u200f/g, '').replace(/\s+/g, ' ').trim();
    if (k && v) addSpec(k, v);
  });

  if (specs.length < 4) {
    $('dl').each((_, dl) => {
      const dts = $(dl).find('dt');
      const dds = $(dl).find('dd');
      const n = Math.min(dts.length, dds.length);
      for (let i = 0; i < n; i += 1) {
        addSpec($(dts[i]).text(), $(dds[i]).text());
      }
    });
  }

  const record: Record<string, string> = {
    title: title.slice(0, 300),
  };
  const bpCols: SelectorBlueprintColumn[] = [
    { name: 'title', selector: '#productTitle, h1', attr: 'text', type: 'TEXT' },
  ];

  const pushField = (name: string, val: string, selector: string, attr: string, type: SelectorBlueprintColumn['type']) => {
    if (!val) return;
    record[name] = val;
    bpCols.push({ name, selector, attr, type });
  };

  pushField('brand', brand, '#bylineInfo, [itemprop="brand"]', 'text', 'TEXT');
  pushField('price', price, '.a-price .a-offscreen, [itemprop="price"]', 'text', 'CURRENCY');
  pushField('rating', rating, '#acrPopover, [itemprop="ratingValue"]', 'title', 'NUMBER');
  pushField('reviews_count', reviewsCount, '#acrCustomerReviewText, [itemprop="reviewCount"]', 'text', 'NUMBER');
  pushField('availability', availability, '#availability span, [itemprop="availability"]', 'text', 'TEXT');
  pushField('highlights', bulletItems.join(' • ').slice(0, 1200), '#feature-bullets li', 'list', 'TEXT');
  pushField('description', description.slice(0, 1200), '#productDescription p, meta[name="description"]', 'text', 'TEXT');
  pushField('image_url', imageUrl, '#landingImage, meta[property="og:image"]', 'src', 'IMAGE');

  for (const s of specs) {
    pushField(s.key, s.val, 'table tr', 'text', 'TEXT');
  }

  pushField('source_url', baseUrl, ':self', 'href', 'URL');

  if (Object.keys(record).length < 2) {
    return null;
  }

  return {
    rows: [record],
    blueprint: {
      mode: 'detail',
      rowSelector: 'body',
      source: 'detail',
      columns: bpCols,
    },
  };
}

const KNOWN_SITE_BLUEPRINTS: Array<{ match: string; blueprint: SelectorBlueprint }> = [
  {
    match: 'article.product_pod',
    blueprint: {
      mode: 'list',
      rowSelector: 'article.product_pod',
      source: 'heuristic',
      columns: [
        { name: 'title', selector: 'h3 a', attr: 'title', type: 'TEXT' },
        { name: 'price', selector: '.price_color', attr: 'text', type: 'CURRENCY' },
        { name: 'availability', selector: '.availability', attr: 'text', type: 'TEXT' },
        { name: 'product_url', selector: 'h3 a', attr: 'href', type: 'URL' },
        { name: 'image_url', selector: 'img', attr: 'src', type: 'IMAGE' },
      ],
    },
  },
  {
    match: 'div.quote',
    blueprint: {
      mode: 'list',
      rowSelector: 'div.quote',
      source: 'heuristic',
      columns: [
        { name: 'quote', selector: 'span.text', attr: 'text', type: 'TEXT' },
        { name: 'author', selector: 'small.author', attr: 'text', type: 'TEXT' },
        { name: 'tags', selector: '.tags', attr: 'text', type: 'TEXT' },
        { name: 'author_url', selector: 'a', attr: 'href', type: 'URL' },
      ],
    },
  },
  {
    match: 'tr.athing',
    blueprint: {
      mode: 'list',
      rowSelector: 'tr.athing',
      source: 'heuristic',
      columns: [
        { name: 'rank', selector: 'span.rank', attr: 'text', type: 'NUMBER' },
        { name: 'title', selector: 'span.titleline > a', attr: 'text', type: 'TEXT' },
        { name: 'url', selector: 'span.titleline > a', attr: 'href', type: 'URL' },
        { name: 'site', selector: 'span.sitestr', attr: 'text', type: 'TEXT' },
      ],
    },
  },
  {
    match: 'div.thumbnail',
    blueprint: {
      mode: 'list',
      rowSelector: 'div.thumbnail',
      source: 'heuristic',
      columns: [
        { name: 'title', selector: 'a.title', attr: 'title', type: 'TEXT' },
        { name: 'price', selector: 'h4.price', attr: 'text', type: 'CURRENCY' },
        { name: 'description', selector: 'p.description', attr: 'text', type: 'TEXT' },
        { name: 'product_url', selector: 'a.title', attr: 'href', type: 'URL' },
        { name: 'image_url', selector: 'img', attr: 'src', type: 'IMAGE' },
      ],
    },
  },
];

export function inferHeuristicBlueprint(html: string): SelectorBlueprint | null {
  const $ = cheerio.load(html);

  for (const known of KNOWN_SITE_BLUEPRINTS) {
    if ($(known.match).length >= 2) {
      return known.blueprint;
    }
  }

  // Generic table fallback (ignore tables inside nav/header/footer)
  const tableRows = $('table tbody tr').filter((_, tr) => {
    return $(tr).closest('header, nav, footer, [role="navigation"]').length === 0;
  });
  if (tableRows.length >= 2) {
    const firstRow = tableRows.first();
    const cells = firstRow.find('td');
    if (cells.length >= 2) {
      const table = firstRow.closest('table');
      const headers = table
        .find('thead th')
        .map((_, th) => sanitizeIdentifier($(th).text(), 'col'))
        .get();
      const columns: SelectorBlueprintColumn[] = [];
      for (let i = 0; i < Math.min(cells.length, 8); i += 1) {
        const colName = headers[i] || `col_${i + 1}`;
        columns.push({
          name: colName,
          selector: `td:nth-child(${i + 1})`,
          attr: 'text',
          type: 'TEXT',
        });
      }
      return {
        mode: 'list',
        rowSelector: 'table tbody tr',
        source: 'heuristic',
        columns,
      };
    }
  }

  // Generic repeating card detector (strictly excluding navigation/header/footer chrome)
  const counts = new Map<string, { count: number; score: number }>();
  $('article, li, div, section, tr').each((_, el) => {
    const $el = $(el);
    if (
      $el.closest(
        'header, nav, footer, [role="navigation"], [role="banner"], [role="contentinfo"], [id*="nav"], [class*="skiplink"]'
      ).length > 0
    ) {
      return;
    }
    const clsRaw = ($el.attr('class') ?? '').trim();
    // Never treat MediaWiki/article heading wrappers, TOC, or citation blocks as catalog cards
    if (/(mw-heading|heading|toc|mw-editsection|reflist|reference|citation|navbox)/i.test(clsRaw)) {
      return;
    }
    const cls = clsRaw
      .split(/\s+/)
      .filter((c) => c && /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(c))
      .slice(0, 2);
    if (cls.length === 0) return;

    const text = $el.text().replace(/\s+/g, ' ').trim();
    if (text.length < 24 || text.length > 1200) return;
    if (NAV_DUMP_TEXT_RE.test(text)) return;

    // Skip containers whose only links are javascript: or #
    const anchors = $el.find('a[href]');
    if (anchors.length > 0) {
      const realAnchor = anchors.toArray().some((a) => {
        const href = ($(a).attr('href') ?? '').trim();
        return href && !/^javascript:/i.test(href) && !href.startsWith('#');
      });
      if (!realAnchor) return;
    }

    const tag = (el as unknown as { tagName?: string }).tagName ?? 'div';
    const selector = `${tag}.${cls.join('.')}`;
    const entry = counts.get(selector) ?? { count: 0, score: 0 };
    const hasHeading = $el.find('h1,h2,h3,h4').length > 0 ? 3 : 0;
    const hasParagraph = $el.find('p').length > 0 ? 2 : 0;
    const hasImg = $el.find('img').length > 0 ? 2 : 0;
    entry.count += 1;
    entry.score += 1 + hasHeading + hasParagraph + hasImg;
    counts.set(selector, entry);
  });

  let bestSelector = '';
  let bestScore = 0;
  for (const [sel, info] of counts.entries()) {
    if (info.count >= 3 && info.score > bestScore) {
      bestScore = info.score;
      bestSelector = sel;
    }
  }

  if (!bestSelector) return null;

  const sample = $(bestSelector).first();
  const cols: SelectorBlueprintColumn[] = [];
  if (sample.find('h1, h2, h3, h4').length > 0) {
    cols.push({ name: 'title', selector: 'h1, h2, h3, h4', attr: 'text', type: 'TEXT' });
  }
  if (sample.find('p').length > 0) {
    cols.push({ name: 'description', selector: 'p', attr: 'text', type: 'TEXT' });
  }
  if (sample.find('img').length > 0) {
    cols.push({ name: 'image_url', selector: 'img', attr: 'src', type: 'IMAGE' });
    cols.push({ name: 'image_alt', selector: 'img', attr: 'alt', type: 'TEXT' });
  }
  if (sample.find('a[href]').length > 0) {
    cols.push({ name: 'page_url', selector: 'a[href]', attr: 'href', type: 'URL' });
  }
  if (cols.length < 2) {
    return null;
  }

  return {
    mode: 'list',
    rowSelector: bestSelector,
    source: 'heuristic',
    columns: cols,
  };
}
