'use client';

import { useMemo, useRef } from 'react';
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowSquareOut, FileText, Globe, Lightning } from '@phosphor-icons/react';
import { useDatasetStore } from '@/store/useDatasetStore';
import { updateRawSourceLabel } from '@/lib/duckdb/client';
import { PreviewModeSwitcher, RawContentView } from '@/components/RawContentView';
import { isImageUrl } from '@/lib/utils';

export function VirtualPreviewTable() {
  const rows = useDatasetStore((s) => s.previewRows);
  const fieldNames = useDatasetStore((s) => s.previewFieldNames);
  const columnsMeta = useDatasetStore((s) => s.columns);
  const isBusy = useDatasetStore((s) => s.isBusy);
  const busyMessage = useDatasetStore((s) => s.busyMessage);
  const keepImages = useDatasetStore((s) => s.toggles.keepImages);
  const imageLabelMode = useDatasetStore((s) => s.toggles.imageLabelMode);
  const localImages = useDatasetStore((s) => s.localImages);
  const updateImageLabel = useDatasetStore((s) => s.updateImageLabel);
  const bumpPipelineVersion = useDatasetStore((s) => s.bumpPipelineVersion);
  const setActiveTab = useDatasetStore((s) => s.setActiveTab);
  const previewMode = useDatasetStore((s) => s.previewMode);
  const fullDocument = useDatasetStore((s) => s.fullDocument);
  const rawTextDraft = useDatasetStore((s) => s.rawTextDraft);

  const parentRef = useRef<HTMLDivElement>(null);

  const localUrlByFilename = useMemo(() => {
    const map = new Map<string, { id: string; objectUrl: string }>();
    for (const img of localImages) {
      if (img.objectUrl) {
        map.set(img.filename, { id: img.id, objectUrl: img.objectUrl });
      }
    }
    return map;
  }, [localImages]);

  const typeMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of columnsMeta) {
      map.set(c.outputName, c.targetType);
    }
    return map;
  }, [columnsMeta]);

  const tableColumns = useMemo<ColumnDef<Record<string, unknown>>[]>(() => {
    return fieldNames.map((name) => {
      const colType = typeMap.get(name) ?? 'TEXT';
      const isImgCol = colType === 'IMAGE' || /(^|_)(image|img|thumb|photo|avatar|cover)(_|$)/i.test(name);
      const isLabelCol = imageLabelMode && /^(label|class|tag)$/i.test(name);

      return {
        id: name,
        accessorFn: (row) => row[name],
        header: () => (
          <div className="flex items-center justify-between gap-2 overflow-hidden">
            <span className="caption-3 truncate font-mono text-white">{name}</span>
            <span className="caption-5 shrink-0 rounded bg-[#272727] px-2 py-0.5 font-mono text-[#A1A1AA]">
              {colType}
            </span>
          </div>
        ),
        cell: ({ getValue, row }) => {
          const val = getValue();
          if (val === null || val === undefined || val === '') {
            return (
              <span className="caption-5 rounded bg-[#272727] px-2 py-0.5 font-mono text-[#A1A1AA]">
                NULL
              </span>
            );
          }

          const strVal = String(val);

          if (isLabelCol) {
            const imgFileKey = String(row.original.image_file ?? row.original.filename ?? '');
            const localEntry = localUrlByFilename.get(imgFileKey);
            if (localEntry) {
              return (
                <input
                  type="text"
                  aria-label={`Label for ${imgFileKey}`}
                  defaultValue={strVal}
                  onBlur={(e) => {
                    const next = e.target.value.trim();
                    if (next && next !== strVal) {
                      updateImageLabel(localEntry.id, next);
                      void updateRawSourceLabel(imgFileKey, next)
                        .then((updated) => {
                          if (updated) bumpPipelineVersion();
                        })
                        .catch(() => {
                          // DuckDB table may not hold image_file/label columns on custom queries
                        });
                    }
                  }}
                  className="caption-4 w-full rounded-lg border border-[#313131] bg-[#1F1F1F] px-2 py-1 font-mono text-white outline-none focus-visible:outline-2 focus-visible:outline-[#3B82F6]"
                />
              );
            }
          }

          if (keepImages && isImgCol) {
            const localEntry = localUrlByFilename.get(strVal);
            const src = localEntry?.objectUrl ?? (isImageUrl(strVal) ? strVal : null);
            if (src) {
              return (
                <div className="flex items-center gap-2 overflow-hidden">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={src}
                    alt={name}
                    loading="lazy"
                    className="h-10 w-10 shrink-0 rounded-lg border border-[#313131] bg-[#000000] object-cover"
                    onError={(e) => {
                      (e.currentTarget as HTMLImageElement).style.display = 'none';
                    }}
                  />
                  <span className="caption-5 truncate font-mono text-[#A1A1AA]" title={strVal}>
                    {strVal}
                  </span>
                </div>
              );
            }
          }

          if ((colType === 'URL' || /^https?:\/\//i.test(strVal)) && !isImgCol) {
            return (
              <a
                href={strVal}
                target="_blank"
                rel="noopener noreferrer"
                className="caption-4 inline-flex max-w-full items-center gap-1 overflow-hidden text-[#60A5FA] hover:underline focus-visible:outline-2 focus-visible:outline-[#3B82F6]"
                title={strVal}
              >
                <span className="truncate">{strVal.replace(/^https?:\/\/(www\.)?/, '')}</span>
                <ArrowSquareOut size={12} weight="regular" className="shrink-0" />
              </a>
            );
          }

          return (
            <span className="body-6 line-clamp-2 break-words text-[#E4E4E7]" title={strVal}>
              {strVal}
            </span>
          );
        },
      };
    });
  }, [
    fieldNames,
    typeMap,
    keepImages,
    imageLabelMode,
    localUrlByFilename,
    updateImageLabel,
    bumpPipelineVersion,
  ]);

  const table = useReactTable({
    data: rows,
    columns: tableColumns,
    getCoreRowModel: getCoreRowModel(),
  });

  const tableRows = table.getRowModel().rows;

  const rowVirtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 56,
    overscan: 10,
  });

  // Loading skeleton state shaped like the table (no circular spinners)
  if (isBusy && fieldNames.length === 0) {
    return (
      <section
        aria-label="Loading preview"
        className="overflow-hidden rounded-2xl border border-[#272727] bg-[#181818]"
      >
        <div className="flex items-center justify-between px-4 py-3">
          <span className="title-4 text-white">{busyMessage || 'Preparing dataset preview.'}</span>
          <span className="caption-5 font-mono text-[#A1A1AA]">Working locally</span>
        </div>
        <div className="h-px bg-[#272727]" />
        <div className="space-y-3 p-4">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div key={idx} className="grid grid-cols-4 gap-4">
              <div className="skeleton-bar h-6 rounded-lg bg-[#272727]" />
              <div className="skeleton-bar h-6 rounded-lg bg-[#272727]" />
              <div className="skeleton-bar h-6 rounded-lg bg-[#272727]" />
              <div className="skeleton-bar h-6 rounded-lg bg-[#272727]" />
            </div>
          ))}
        </div>
      </section>
    );
  }

  // Delegate to Raw text or Q&A pairs view whenever selected and content exists
  if (previewMode !== 'table' && (fieldNames.length > 0 || fullDocument || rawTextDraft.trim())) {
    return <RawContentView />;
  }

  // Composed empty getting-started view
  if (fieldNames.length === 0) {
    return (
      <section
        aria-label="Getting started"
        className="rounded-2xl border border-[#272727] bg-[#181818] p-6 sm:p-8"
      >
        <div className="max-w-2xl">
          <h2 className="heading-6 text-white">Start from any source</h2>
          <p className="body-6 mt-2 text-[#A1A1AA]">
            Raw data stays in browser DuckDB WebAssembly memory. Only column names, a short masked sample, or a stripped content skeleton ever reach the rule compiler.
          </p>
        </div>

        <div className="mt-6 grid gap-3 sm:grid-cols-3">
          <button
            type="button"
            onClick={() => setActiveTab('url')}
            className="flex flex-col items-start gap-2 rounded-xl border border-[#272727] bg-[#1F1F1F] p-4 text-left transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-[#313131] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-[#3B82F6] active:scale-[0.98]"
          >
            <Globe size={20} weight="regular" className="text-white" />
            <div className="title-4 text-white">Extract a web page</div>
            <p className="caption-5 text-[#A1A1AA]">
              Pull product specs, article text, tables, or repeating catalog items.
            </p>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('file')}
            className="flex flex-col items-start gap-2 rounded-xl border border-[#272727] bg-[#1F1F1F] p-4 text-left transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-[#313131] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-[#3B82F6] active:scale-[0.98]"
          >
            <FileText size={20} weight="regular" className="text-white" />
            <div className="title-4 text-white">Load files or raw logs</div>
            <p className="caption-5 text-[#A1A1AA]">
              Stream CSV, Parquet, JSON, or parse unstructured text lines with RE2 regex.
            </p>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('images')}
            className="flex flex-col items-start gap-2 rounded-xl border border-[#272727] bg-[#1F1F1F] p-4 text-left transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-[#313131] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-[#3B82F6] active:scale-[0.98]"
          >
            <Lightning size={20} weight="regular" className="text-white" />
            <div className="title-4 text-white">Package image folders</div>
            <p className="caption-5 text-[#A1A1AA]">
              Label from folder names or filename patterns and export an ImageFolder archive.
            </p>
          </button>
        </div>
      </section>
    );
  }

  // Synchronized grid template guarantees headers ALWAYS align with cell columns!
  const gridCols = `48px repeat(${fieldNames.length}, minmax(180px, 1fr))`;

  return (
    <section
      aria-label="Dataset preview"
      className="overflow-hidden rounded-2xl border border-[#272727] bg-[#181818]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <PreviewModeSwitcher />
          <span className="title-4 text-white">
            {rows.length} {rows.length === 1 ? 'row' : 'rows'} shown
          </span>
        </div>
        <span className="caption-5 font-mono text-[#A1A1AA]">{fieldNames.length} columns</span>
      </div>

      <div className="h-px bg-[#272727]" />

      <div ref={parentRef} className="max-h-[480px] overflow-auto bg-[#000000]">
        <div className="min-w-max">
          {/* Synchronized sticky header */}
          {table.getHeaderGroups().map((hg) => (
            <div
              key={hg.id}
              role="row"
              className="sticky top-0 z-10 grid items-center bg-[#181818]"
              style={{ gridTemplateColumns: gridCols }}
            >
              <div className="caption-5 px-3 py-3 font-mono text-[#71717A]">#</div>
              {hg.headers.map((header) => (
                <div key={header.id} role="columnheader" className="min-w-0 px-3 py-3">
                  {header.isPlaceholder
                    ? null
                    : flexRender(header.column.columnDef.header, header.getContext())}
                </div>
              ))}
              <div className="col-span-full h-px bg-[#272727]" />
            </div>
          ))}

          {/* Virtualized rows using exact same grid columns */}
          <div className="relative" style={{ height: `${rowVirtualizer.getTotalSize()}px` }}>
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const row = tableRows[virtualRow.index];
              return (
                <div
                  key={row.id}
                  role="row"
                  data-index={virtualRow.index}
                  ref={rowVirtualizer.measureElement}
                  className="grid items-center transition duration-200 hover:bg-[#181818]"
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualRow.start}px)`,
                    gridTemplateColumns: gridCols,
                  }}
                >
                  <div className="caption-5 px-3 py-3 font-mono text-[#71717A]">
                    {virtualRow.index + 1}
                  </div>
                  {row.getVisibleCells().map((cell) => (
                    <div key={cell.id} role="cell" className="min-w-0 px-3 py-3">
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </div>
                  ))}
                  <div className="col-span-full h-px bg-[#1F1F1F]" />
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
