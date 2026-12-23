import * as cheerio from 'cheerio';
import type { SkeletonStats } from '@/types/dataset';

function flattenJsonLdNode(node: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const scalarKeys = [
    'name',
    'headline',
    'description',
    'sku',
    'brand',
    'url',
    'datePublished',
    'author',
    'category',
  ];

  for (const key of scalarKeys) {
    const val = node[key];
    if (typeof val === 'string' && val.trim()) {
      out[key] = val.trim().slice(0, 400);
    } else if (val && typeof val === 'object' && 'name' in (val as Record<string, unknown>)) {
      const n = (val as Record<string, unknown>).name;
      if (typeof n === 'string' && n.trim()) out[key] = n.trim();
    }
  }

  const img = node.image;
  if (typeof img === 'string') {
    out.image_url = img;
  } else if (Array.isArray(img) && typeof img[0] === 'string') {
    out.image_url = img[0];
  } else if (img && typeof img === 'object' && typeof (img as Record<string, unknown>).url === 'string') {
    out.image_url = String((img as Record<string, unknown>).url);
  }

  const offers = node.offers;
  if (offers && typeof offers === 'object') {
    const offerObj = Array.isArray(offers) ? offers[0] : offers;
    if (offerObj && typeof offerObj === 'object') {
      const o = offerObj as Record<string, unknown>;
      if (o.price !== undefined) out.price = String(o.price);
      if (o.priceCurrency !== undefined) out.currency = String(o.priceCurrency);
      if (o.availability !== undefined) {
        out.availability = String(o.availability).replace('https://schema.org/', '');
      }
    }
  }

  const rating = node.aggregateRating;
  if (rating && typeof rating === 'object') {
    const r = rating as Record<string, unknown>;
    if (r.ratingValue !== undefined) out.rating = String(r.ratingValue);
    if (r.reviewCount !== undefined) out.reviews_count = String(r.reviewCount);
  }

  return out;
}

export function extractJsonLdItems(html: string): Record<string, string>[] {
  const $ = cheerio.load(html);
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
        if (/Product|Article|NewsArticle|Recipe|Book|Event|Offer|ListItem|Movie|Course/i.test(typeStr)) {
          const flat = flattenJsonLdNode(obj);
          if (Object.keys(flat).length >= 2) {
            items.push(flat);
          }
        }
      };
      visit(parsed);
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  });

  return items;
}

const KEEP_ATTRS = new Set([
  'id',
  'class',
  'href',
  'src',
  'alt',
  'title',
  'data-src',
  'data-old-hires',
  'itemprop',
]);

const CHROME_SELECTORS = [
  'script',
  'style',
  'svg',
  'noscript',
  'iframe',
  'canvas',
  'path',
  'link',
  'meta',
  'template',
  'header',
  'nav',
  'footer',
  'form',
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '[role="search"]',
  '[role="complementary"]',
  '[aria-hidden="true"]',
  '[hidden]',
  '[style*="display:none"]',
  '[style*="display: none"]',
  '.skip-link',
  '[class*="skiplink"]',
  '[id*="skiplink"]',
  '[id*="shortcut"]',
  '[class*="shortcut"]',
  '#nav-belt',
  '#nav-main',
  '#navbar',
  '#navFooter',
  '[class*="cookie"]',
  '[class*="consent"]',
  '[class*="popover-preload"]',
  '[class*="breadcrumb"]',
].join(', ');

const SKIP_LINK_TEXT_RE =
  /^(skip to|main content|keyboard shortcuts|cart\s+shift|home\s+shift|orders\s+shift|search\s+alt|go to main|accessibility)/i;

const MAIN_CONTAINER_SELECTORS = [
  '#dp-container',
  '#ppd',
  '#centerCol',
  '#search',
  'main',
  '[role="main"]',
  'article',
  '#content',
  '#main-content',
  '.main-content',
];

function extractPageMetaHint($: cheerio.CheerioAPI): string {
  const title = $('title').first().text().replace(/\s+/g, ' ').trim().slice(0, 120);
  const h1 = $('h1').first().text().replace(/\s+/g, ' ').trim().slice(0, 120);
  const ogImage =
    $('meta[property="og:image"]').attr('content')?.trim().slice(0, 120) ||
    $('#landingImage').attr('data-old-hires')?.trim().slice(0, 120) ||
    '';
  const priceHint =
    $('.a-price .a-offscreen').first().text().trim() ||
    $('[itemprop="price"]').first().attr('content')?.trim() ||
    $('meta[property="product:price:amount"]').attr('content')?.trim() ||
    '';

  const parts: string[] = [];
  if (title) parts.push(`title=${title}`);
  if (h1 && h1 !== title) parts.push(`h1=${h1}`);
  if (priceHint) parts.push(`price_hint=${priceHint}`);
  if (ogImage) parts.push(`og:image=${ogImage}`);
  return parts.length > 0 ? `<!-- PAGE META: ${parts.join(' | ')} -->\n` : '';
}

export function buildDomSkeleton(
  html: string,
  maxBytes = 12000
): { skeleton: string; stats: SkeletonStats } {
  const originalBytes = Buffer.byteLength(html, 'utf8');
  const $ = cheerio.load(html);

  // Capture page metadata before stripping <meta>/<title>
  const metaHint = extractPageMetaHint($);

  // Strip navigation, headers, footers, scripts, and hidden/skip chrome
  $(CHROME_SELECTORS).remove();

  // Remove javascript:, hash-only, and skip-navigation anchors
  $('a').each((_, el) => {
    const $el = $(el);
    const href = ($el.attr('href') ?? '').trim();
    const text = $el.text().replace(/\s+/g, ' ').trim();
    if (
      /^javascript:/i.test(href) ||
      href === '#' ||
      (/^#/.test(href) && SKIP_LINK_TEXT_RE.test(text)) ||
      SKIP_LINK_TEXT_RE.test(text)
    ) {
      $el.remove();
    }
  });

  // Pick the richest main content container (or fall back to body)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let root: cheerio.Cheerio<any> = $('body').first();
  for (const sel of MAIN_CONTAINER_SELECTORS) {
    const candidate = $(sel).first();
    if (candidate.length > 0 && candidate.text().replace(/\s+/g, ' ').trim().length >= 80) {
      root = candidate;
      break;
    }
  }

  // Prune noisy attributes and truncate long values within the selected root
  root.find('*').addBack().each((_, el) => {
    const attribs = (el as unknown as { attribs?: Record<string, string> }).attribs;
    if (!attribs) return;
    for (const attr of Object.keys(attribs)) {
      if (!KEEP_ATTRS.has(attr)) {
        $(el).removeAttr(attr);
        continue;
      }
      const val = attribs[attr] ?? '';
      if (attr === 'class') {
        const trimmed = val.trim().split(/\s+/).slice(0, 4).join(' ');
        if (trimmed) {
          $(el).attr('class', trimmed);
        } else {
          $(el).removeAttr('class');
        }
      } else if ((attr === 'href' || attr === 'src' || attr === 'data-src' || attr === 'data-old-hires') && val.length > 96) {
        $(el).attr(attr, `${val.slice(0, 93)}...`);
      } else if (val.length > 100) {
        $(el).attr(attr, `${val.slice(0, 97)}...`);
      }
    }
  });

  // Truncate long text nodes
  root.find('*')
    .contents()
    .filter(function () {
      return this.type === 'text';
    })
    .each((_, textNode) => {
      const node = textNode as unknown as { data: string };
      const cleaned = node.data.replace(/\s+/g, ' ').trim();
      if (!cleaned) {
        node.data = '';
      } else if (cleaned.length > 100) {
        node.data = `${cleaned.slice(0, 97)}...`;
      } else {
        node.data = cleaned;
      }
    });

  // Collapse repeated sibling elements sharing tag + classSignature after first 2 occurrences
  let collapsedGroups = 0;
  root.find('*').addBack().each((_, parent) => {
    const $parent = $(parent);
    const children = $parent.children();
    if (children.length < 4) return;

    const groups = new Map<string, (typeof children)[number][]>();
    children.each((_, child) => {
      const tag = (child as unknown as { tagName?: string }).tagName ?? 'node';
      const cls = ($(child).attr('class') ?? '').trim().split(/\s+/).filter(Boolean).sort().join('.');
      const sig = cls ? `${tag}.${cls}` : tag;
      const arr = groups.get(sig) ?? [];
      arr.push(child);
      groups.set(sig, arr);
    });

    for (const [sig, els] of groups.entries()) {
      if (els.length > 2) {
        collapsedGroups += 1;
        const hiddenCount = els.length - 2;
        const second = els[1];
        for (let i = 2; i < els.length; i += 1) {
          $(els[i]).remove();
        }
        $(second).after(`\n<!-- ... ${hiddenCount} more similar <${sig}> items ... -->\n`);
      }
    }
  });

  const bodyHtml = (root.html() ?? '').replace(/>\s+</g, '>\n<').replace(/\n{2,}/g, '\n').trim();
  let skeleton = `${metaHint}${bodyHtml}`.trim();

  if (Buffer.byteLength(skeleton, 'utf8') > maxBytes) {
    skeleton = skeleton.slice(0, maxBytes - 40);
    while (Buffer.byteLength(skeleton, 'utf8') > maxBytes - 40) {
      skeleton = skeleton.slice(0, -120);
    }
    skeleton += '\n<!-- skeleton truncated -->';
  }

  return {
    skeleton,
    stats: {
      originalBytes,
      skeletonBytes: Buffer.byteLength(skeleton, 'utf8'),
      collapsedGroups,
    },
  };
}
