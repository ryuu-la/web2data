'use client';

import type { LocalImageEntry } from '@/types/dataset';
import { makeId } from '@/lib/utils';

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp']);

export function isImageFile(file: File): boolean {
  if (file.type.startsWith('image/')) return true;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return IMAGE_EXTENSIONS.has(ext);
}

export function sanitizeFolderLabel(label: string): string {
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'unlabeled';
}

export function inferLabelFromFilename(filename: string): string {
  const stem = filename.replace(/\.[^.]+$/, '');
  const match = stem.match(/^([a-zA-Z]+)[-_ .0-9]/);
  if (match && match[1] && !/^(img|dsc|photo|image|pic|screenshot)$/i.test(match[1])) {
    return match[1].toLowerCase();
  }
  return 'unlabeled';
}

export function filesToImageEntries(files: File[]): LocalImageEntry[] {
  const entries: LocalImageEntry[] = [];
  for (const file of files) {
    if (!isImageFile(file)) continue;
    const relPath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    const segments = relPath.split('/').filter(Boolean);
    const folder = segments.length >= 2 ? segments[segments.length - 2] : '';
    const label = folder ? folder : inferLabelFromFilename(file.name);

    entries.push({
      id: makeId('img'),
      filename: file.name,
      label: sanitizeFolderLabel(label),
      folder: folder || 'root',
      sizeKb: Math.max(1, Math.round(file.size / 1024)),
      objectUrl: URL.createObjectURL(file),
      file,
    });
  }
  return entries;
}

export function applyRegexLabels(entries: LocalImageEntry[], pattern: string): LocalImageEntry[] {
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch {
    return entries;
  }

  return entries.map((entry) => {
    const m = entry.filename.match(re);
    const extracted = m?.[1]?.trim();
    return extracted ? { ...entry, label: sanitizeFolderLabel(extracted) } : entry;
  });
}

export async function readDroppedEntries(dataTransfer: DataTransfer): Promise<File[]> {
  const files: File[] = [];
  const items = Array.from(dataTransfer.items ?? []);

  type WebkitEntry = {
    isFile: boolean;
    isDirectory: boolean;
    name: string;
    fullPath: string;
    file: (cb: (f: File) => void, err?: (e: unknown) => void) => void;
    createReader: () => {
      readEntries: (cb: (entries: WebkitEntry[]) => void, err?: (e: unknown) => void) => void;
    };
  };

  async function walkEntry(entry: WebkitEntry, prefix: string): Promise<void> {
    if (entry.isFile) {
      await new Promise<void>((resolve) => {
        entry.file(
          (file) => {
            // Attach pseudo webkitRelativePath for subfolder labeling
            Object.defineProperty(file, 'webkitRelativePath', {
              value: prefix ? `${prefix}/${file.name}` : file.name,
              configurable: true,
            });
            files.push(file);
            resolve();
          },
          () => resolve()
        );
      });
      return;
    }

    if (entry.isDirectory) {
      const reader = entry.createReader();
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      const readBatch = async (): Promise<void> => {
        const batch = await new Promise<WebkitEntry[]>((resolve) => {
          reader.readEntries(
            (entries) => resolve(entries),
            () => resolve([])
          );
        });
        if (batch.length === 0) return;
        for (const child of batch) {
          await walkEntry(child, nextPrefix);
        }
        await readBatch();
      };
      await readBatch();
    }
  }

  let usedEntries = false;
  for (const item of items) {
    const entry = item.webkitGetAsEntry?.() as unknown as WebkitEntry | null | undefined;
    if (entry) {
      usedEntries = true;
      await walkEntry(entry, '');
    }
  }

  if (!usedEntries) {
    return Array.from(dataTransfer.files ?? []);
  }
  return files;
}

export async function resizeImageToBase64(file: File, maxDim = 512): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height, 1));
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          throw new Error('Could not acquire 2D canvas context.');
        }
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
        resolve(dataUrl);
      } catch (err) {
        reject(err);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`Failed to decode image: ${file.name}`));
    };
    img.src = url;
  });
}

export function revokeImageUrls(entries: LocalImageEntry[]) {
  for (const entry of entries) {
    if (entry.objectUrl && entry.objectUrl.startsWith('blob:')) {
      URL.revokeObjectURL(entry.objectUrl);
    }
  }
}
