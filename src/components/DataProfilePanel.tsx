'use client';

import { useEffect, useState } from 'react';
import { ArrowsClockwise, ChartBar, X } from '@phosphor-icons/react';
import { useDatasetStore } from '@/store/useDatasetStore';
import { profilePipeline, type ColumnProfile } from '@/lib/duckdb/client';
import { formatDuration, formatNumber } from '@/lib/utils';

export function DataProfilePanel() {
  const compiledSql = useDatasetStore((s) => s.compiledSql);
  const columns = useDatasetStore((s) => s.columns);
  const sourceLabel = useDatasetStore((s) => s.metrics.sourceLabel);
  const outputRowCount = useDatasetStore((s) => s.metrics.outputRowCount);
  const isBusy = useDatasetStore((s) => s.isBusy);

  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<ColumnProfile[]>([]);
  const [profileMs, setProfileMs] = useState<number>(0);
  const [profiledSql, setProfiledSql] = useState<string>('');

  const datasetKey = `${sourceLabel}|${columns.map((c) => c.sourceName).join(',')}`;

  useEffect(() => {
    setProfiles([]);
    setProfiledSql('');
    setError(null);
    setOpen(false);
  }, [datasetKey]);

  useEffect(() => {
    if (!compiledSql) {
      setProfiles([]);
      setProfiledSql('');
      setError(null);
      setOpen(false);
    }
  }, [compiledSql]);

  if (!compiledSql || columns.length === 0) {
    return null;
  }

  const isStale = profiles.length > 0 && profiledSql !== compiledSql;

  const runProfile = async () => {
    setOpen(true);
    setLoading(true);
    setError(null);
    try {
      const res = await profilePipeline(compiledSql);
      setProfiles(res.profiles);
      setProfileMs(res.profileMs);
      setProfiledSql(compiledSql);
    } catch (err) {
      setError(
        err instanceof Error
          ? `Profiling failed. ${err.message}`
          : 'Profiling failed on the active DuckDB query.'
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <section
      aria-label="Column profiler"
      className="rounded-2xl border border-[#272727] bg-[#181818] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#313131] bg-[#1F1F1F]">
            <ChartBar size={16} weight="regular" className="text-[#3B82F6]" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="title-4 text-white">Column profiler</h2>
              {profiles.length > 0 && (
                <span className="caption-5 rounded bg-[#272727] px-2 py-0.5 font-mono text-[#E4E4E7]">
                  {formatDuration(profileMs)}
                </span>
              )}
              {profiles.length > 0 && (
                <span className="caption-5 rounded bg-[#272727] px-2 py-0.5 font-mono text-[#A1A1AA]">
                  0 rows sent to AI
                </span>
              )}
              {isStale && (
                <span className="caption-5 rounded bg-[#313131] px-2 py-0.5 text-[#D4D4D8]">
                  Outdated
                </span>
              )}
            </div>
            <p className="caption-5 text-[#A1A1AA]">
              Local DuckDB summary across all {formatNumber(outputRowCount)} rows
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={loading || isBusy}
            onClick={() => void runProfile()}
            className="button-xsm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowsClockwise size={14} weight="regular" />
            <span>{loading ? 'Profiling...' : profiles.length > 0 ? 'Refresh' : 'Run profile'}</span>
          </button>

          {open && (
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Hide column profiler"
              className="rounded-lg border border-[#272727] bg-[#1F1F1F] p-2 text-[#A1A1AA] transition duration-300 hover:bg-[#272727] hover:text-white focus-visible:outline-2 focus-visible:outline-[#3B82F6]"
            >
              <X size={14} weight="regular" />
            </button>
          )}
        </div>
      </div>

      {open && (
        <>
          <div className="my-3 h-px bg-[#272727]" />

          {error && (
            <p className="caption-4 rounded-xl border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-[#FCA5A5]">
              {error}
            </p>
          )}

          {loading && profiles.length === 0 && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {columns.slice(0, 3).map((c) => (
                <div
                  key={c.id}
                  className="space-y-2 rounded-xl border border-[#272727] bg-[#1F1F1F] p-3"
                >
                  <div className="skeleton-bar h-3 w-28 rounded bg-[#272727]" />
                  <div className="skeleton-bar h-2 w-full rounded bg-[#272727]" />
                  <div className="skeleton-bar h-3 w-20 rounded bg-[#272727]" />
                </div>
              ))}
            </div>
          )}

          {!error && profiles.length > 0 && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {profiles.map((col) => {
                const fillPct = Math.max(0, Math.min(100, Math.round((100 - col.nullPercentage) * 10) / 10));
                return (
                  <div
                    key={col.columnName}
                    className="space-y-2 rounded-xl border border-[#272727] bg-[#1F1F1F] p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        title={col.columnName}
                        className="caption-3 truncate font-mono text-white"
                      >
                        {col.columnName}
                      </span>
                      <span className="caption-5 shrink-0 rounded bg-[#272727] px-2 py-0.5 font-mono text-[#A1A1AA]">
                        {col.columnType}
                      </span>
                    </div>

                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="caption-5 text-[#A1A1AA]">Populated</span>
                        <span className="caption-5 font-mono text-[#E4E4E7]">
                          {fillPct.toFixed(1)}%
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-[#272727]">
                        <div
                          className="h-full rounded-full bg-[#3B82F6] transition-opacity duration-300"
                          style={{ width: `${fillPct}%` }}
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1">
                      <span className="caption-5 text-[#A1A1AA]">
                        Distinct:{' '}
                        <strong className="font-mono font-medium text-[#E4E4E7]">
                          {formatNumber(col.approxUnique)}
                        </strong>
                      </span>
                      {col.avg && (
                        <span className="caption-5 text-[#A1A1AA]">
                          Avg:{' '}
                          <strong className="font-mono font-medium text-[#E4E4E7]">
                            {col.avg}
                          </strong>
                        </span>
                      )}
                      {col.q50 && (
                        <span className="caption-5 text-[#A1A1AA]">
                          Median:{' '}
                          <strong className="font-mono font-medium text-[#E4E4E7]">
                            {col.q50}
                          </strong>
                        </span>
                      )}
                    </div>

                    {(col.min !== null || col.max !== null) && (
                      <div className="caption-5 flex items-center justify-between gap-2 rounded-lg bg-[#181818] px-2 py-1 font-mono text-[#A1A1AA]">
                        <span className="truncate" title={col.min ?? ''}>
                          {col.min ?? 'NULL'}
                        </span>
                        <span className="shrink-0 text-[#71717A]">to</span>
                        <span className="truncate" title={col.max ?? ''}>
                          {col.max ?? 'NULL'}
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}
