'use client';

import { CheckCircle, Lightning, Lock } from '@phosphor-icons/react';
import { useDatasetStore } from '@/store/useDatasetStore';
import { formatDuration, formatNumber } from '@/lib/utils';

export function TrustBanner() {
  const metrics = useDatasetStore((s) => s.metrics);
  const privacyAudit = useDatasetStore((s) => s.privacyAudit);
  const engineStats = useDatasetStore((s) => s.engineStats);

  if (metrics.rawRowCount === 0 && !metrics.sourceType) {
    return null;
  }

  const rowSummary =
    metrics.outputRowCount !== metrics.rawRowCount
      ? `${formatNumber(metrics.outputRowCount)} of ${formatNumber(metrics.rawRowCount)} rows`
      : `${formatNumber(metrics.outputRowCount)} ${metrics.outputRowCount === 1 ? 'row' : 'rows'}`;

  const aiExposureText =
    privacyAudit.rowsSent === 0
      ? '0 data rows sent to AI'
      : privacyAudit.mode === 'html-skeleton'
        ? '1 cleaned skeleton sent to AI'
        : `${privacyAudit.rowsSent} masked sample rows sent`;

  return (
    <section
      aria-label="Dataset metrics"
      className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-[#272727] bg-[#181818] px-4 py-3"
    >
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <div className="caption-4 flex items-center gap-2 text-[#E4E4E7]">
          <Lightning size={16} weight="regular" className="shrink-0 text-[#3B82F6]" />
          <span>{rowSummary}</span>
          <span className="rounded bg-[#272727] px-2 py-0.5 font-mono text-white">
            {formatDuration(metrics.executionMs)}
          </span>
        </div>

        <div className="caption-4 flex items-center gap-2 text-[#D4D4D8]">
          <Lock size={16} weight="regular" className="shrink-0 text-[#A1A1AA]" />
          <span>{aiExposureText}</span>
          {privacyAudit.piiRedactedCount > 0 && (
            <span className="rounded bg-[#272727] px-2 py-0.5 font-mono text-[#E4E4E7]">
              {privacyAudit.piiRedactedCount} redacted
            </span>
          )}
        </div>

        <div className="caption-4 flex items-center gap-2 text-[#D4D4D8]">
          <CheckCircle size={16} weight="regular" className="shrink-0 text-[#A1A1AA]" />
          <span className="font-mono">{metrics.cleanPct.toFixed(1)}%</span>
          <span>populated</span>
        </div>

        {engineStats && (
          <div className="caption-4 flex flex-wrap items-center gap-2 text-[#D4D4D8]">
            <span className="rounded bg-[#272727] px-2 py-0.5 font-mono text-white">
              DOM engine {engineStats.parseMs} ms
            </span>
            {engineStats.pagesScraped && engineStats.pagesScraped > 1 && (
              <span className="rounded bg-[#272727] px-2 py-0.5 font-mono text-white">
                {engineStats.pagesScraped} pages
              </span>
            )}
            {engineStats.renderedWithBrowser && (
              <span className="rounded bg-[#3B82F6]/20 px-2 py-0.5 font-mono text-[#93C5FD]">
                JS browser DOM
              </span>
            )}
            {engineStats.hydrationExtracted && !engineStats.renderedWithBrowser && (
              <span className="rounded bg-[#272727] px-2 py-0.5 font-mono text-[#E4E4E7]">
                Hydration JSON
              </span>
            )}
            <span className="caption-5 text-[#A1A1AA]">
              {engineStats.sectionsFound} sections, {engineStats.linkCount} links, {engineStats.imageCount} images
            </span>
          </div>
        )}
      </div>

      <span
        title={metrics.sourceLabel || 'raw_source'}
        className="caption-5 max-w-xs truncate rounded-lg border border-[#272727] bg-[#1F1F1F] px-2 py-1 font-mono text-[#A1A1AA]"
      >
        {metrics.sourceLabel || 'raw_source'}
      </span>
    </section>
  );
}
