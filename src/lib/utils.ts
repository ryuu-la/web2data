import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import type { ColumnRole, ColumnType } from '@/types/dataset';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return '0';
  return new Intl.NumberFormat('en-US').format(n);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function sanitizeIdentifier(name: string, fallback = 'col'): string {
  const cleaned = name
    .trim()
    .replace(/[^a-zA-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  if (!cleaned) return fallback;
  return /^[0-9]/.test(cleaned) ? `c_${cleaned}` : cleaned;
}

export function inferColumnType(name: string, duckdbType: string): { targetType: ColumnType; role: ColumnRole } {
  const lower = name.toLowerCase();
  const dbType = duckdbType.toUpperCase();

  if (
    /(^|_)(img|image|thumbnail|thumb|photo|avatar|cover|pic)(_|$)/.test(lower) ||
    lower.includes('image_url')
  ) {
    return { targetType: 'IMAGE', role: 'image' };
  }
  if (/(^|_)(label|class|tag|category_label|target_label)(_|$)/.test(lower)) {
    return { targetType: 'TEXT', role: 'label' };
  }
  // Never misclassify link_text, link_title, or link_label as URL
  if (
    /(^|_)(url|href|website)$/.test(lower) ||
    lower === 'link' ||
    lower.endsWith('_link') ||
    lower.endsWith('_page_url')
  ) {
    return { targetType: 'URL', role: 'default' };
  }
  if (/(^|_)(price|mrp|cost|amount|revenue|salary|usd|eur|inr|fee|total_spend|discount_price)(_|$)/.test(lower)) {
    return { targetType: 'CURRENCY', role: 'default' };
  }
  if (
    /(^|_)(rating|ratings|stars|score|rank|review_count|reviews_count|num_reviews|count|quantity|qty)(_|$)/.test(lower)
  ) {
    return { targetType: 'NUMBER', role: 'default' };
  }
  if (
    dbType.includes('DATE') ||
    dbType.includes('TIME') ||
    /(^|_)(date|created_at|updated_at)(_|$)/.test(lower)
  ) {
    return { targetType: 'DATE', role: 'default' };
  }
  if (/(INT|DOUBLE|FLOAT|DECIMAL|NUMERIC|BIGINT|SMALLINT|TINYINT|HUGEINT|REAL)/.test(dbType)) {
    return { targetType: 'NUMBER', role: 'default' };
  }
  return { targetType: 'TEXT', role: 'default' };
}

export function makeId(prefix = 'id'): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

export function isImageUrl(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('blob:') || trimmed.startsWith('data:image/')) return true;
  if (/^https?:\/\/.+\.(png|jpe?g|webp|gif|avif|svg)(\?.*)?$/i.test(trimmed)) return true;
  if (/^https?:\/\/(picsum\.photos|images\.unsplash\.com|dummyimage\.com|via\.placeholder\.com|m\.media-amazon\.com|images-na\.ssl-images-amazon\.com)\//i.test(trimmed)) {
    return true;
  }
  return false;
}
