'use client';

import { downloadZip, type InputWithSizeMeta } from 'client-zip';
import type { LocalImageEntry } from '@/types/dataset';
import { sanitizeFolderLabel } from '@/lib/images/imageUtils';

export type ZipLayoutMode = 'metadata' | 'imagefolder';

function csvEscape(val: string): string {
  if (/[",\n\r]/.test(val)) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

function guessExtension(url: string, contentType?: string): string {
  if (contentType?.includes('png')) return 'png';
  if (contentType?.includes('webp')) return 'webp';
  if (contentType?.includes('gif')) return 'gif';
  const match = url.match(/\.(png|jpe?g|webp|gif|avif)(\?|$)/i);
  return match ? match[1].toLowerCase() : 'jpg';
}

export async function exportImagesAsZip(params: {
  entries: LocalImageEntry[];
  layout: ZipLayoutMode;
  baseName?: string;
  remoteCap?: number;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ includedCount: number; failedCount: number; capped: boolean }> {
  const { entries, layout, baseName = 'ml_image_dataset', remoteCap = 100, onProgress } = params;

  const localItems = entries.filter((e) => e.file);
  const remoteItemsAll = entries.filter((e) => !e.file && e.remoteUrl);
  const capped = remoteItemsAll.length > remoteCap;
  const remoteItems = remoteItemsAll.slice(0, remoteCap);
  const total = localItems.length + remoteItems.length;

  if (total === 0) {
    throw new Error('No image files or image URLs available to package.');
  }

  const zipFiles: InputWithSizeMeta[] = [];
  const manifestRows: Array<{ filename: string; label: string; original_source: string }> = [];
  const usedNames = new Set<string>();
  let includedCount = 0;
  let failedCount = 0;

  const makeUniqueName = (rawName: string): string => {
    const clean = rawName.replace(/[^a-zA-Z0-9._-]+/g, '_');
    if (!usedNames.has(clean)) {
      usedNames.add(clean);
      return clean;
    }
    const dot = clean.lastIndexOf('.');
    const stem = dot > 0 ? clean.slice(0, dot) : clean;
    const ext = dot > 0 ? clean.slice(dot) : '.jpg';
    let idx = 2;
    while (usedNames.has(`${stem}_${idx}${ext}`)) idx += 1;
    const unique = `${stem}_${idx}${ext}`;
    usedNames.add(unique);
    return unique;
  };

  let done = 0;

  // Local image files (zero network, instant)
  for (const item of localItems) {
    const file = item.file!;
    const safeFile = makeUniqueName(item.filename || `image_${done + 1}.jpg`);
    const safeLabel = sanitizeFolderLabel(item.label || 'unlabeled');
    const zipPath =
      layout === 'imagefolder' ? `dataset/${safeLabel}/${safeFile}` : `images/${safeFile}`;

    // client-zip stores entries uncompressed (STORE method) by default!
    zipFiles.push({ name: zipPath, input: file, lastModified: new Date() });
    manifestRows.push({
      filename: zipPath,
      label: safeLabel,
      original_source: item.filename,
    });
    includedCount += 1;
    done += 1;
    onProgress?.(done, total);
  }

  // Remote image URLs (bounded via SSRF-safe proxy route)
  for (const item of remoteItems) {
    try {
      const resp = await fetch(`/api/proxy-image?url=${encodeURIComponent(item.remoteUrl!)}`);
      if (!resp.ok) {
        failedCount += 1;
      } else {
        const blob = await resp.blob();
        const ext = guessExtension(item.remoteUrl!, resp.headers.get('content-type') ?? undefined);
        const safeFile = makeUniqueName(item.filename || `remote_${done + 1}.${ext}`);
        const safeLabel = sanitizeFolderLabel(item.label || 'unlabeled');
        const zipPath =
          layout === 'imagefolder' ? `dataset/${safeLabel}/${safeFile}` : `images/${safeFile}`;

        zipFiles.push({ name: zipPath, input: blob, lastModified: new Date() });
        manifestRows.push({
          filename: zipPath,
          label: safeLabel,
          original_source: item.remoteUrl!,
        });
        includedCount += 1;
      }
    } catch {
      failedCount += 1;
    }
    done += 1;
    onProgress?.(done, total);
  }

  if (includedCount === 0) {
    throw new Error('Could not fetch any images for the ZIP archive.');
  }

  if (layout === 'metadata') {
    const csvLines = [
      'image_filename,label,original_source',
      ...manifestRows.map(
        (r) => `${csvEscape(r.filename)},${csvEscape(r.label)},${csvEscape(r.original_source)}`
      ),
    ];
    zipFiles.push({
      name: 'labels.csv',
      input: new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8' }),
      lastModified: new Date(),
    });
  } else {
    const readme = [
      '# Raw2Dataset ImageFolder Export',
      '',
      `Layout: dataset/<label>/<image_file>`,
      `Images included: ${includedCount}`,
      `Ready for PyTorch torchvision.datasets.ImageFolder, TensorFlow image_dataset_from_directory, or Hugging Face datasets.`,
    ].join('\n');
    zipFiles.push({
      name: 'README.txt',
      input: new Blob([readme], { type: 'text/plain;charset=utf-8' }),
      lastModified: new Date(),
    });
  }

  const blob = await downloadZip(zipFiles).blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${baseName}_${layout}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  return { includedCount, failedCount, capped };
}
