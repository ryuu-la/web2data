'use client';

import { useState } from 'react';
import { Check, Code, Copy, Globe, ShieldCheck, X } from '@phosphor-icons/react';
import { useDatasetStore } from '@/store/useDatasetStore';
import { formatBytes } from '@/lib/utils';

type DrawerTab = 'sql' | 'blueprint' | 'privacy';

export function TransparencyDrawer() {
  const open = useDatasetStore((s) => s.drawerOpen);
  const setOpen = useDatasetStore((s) => s.setDrawerOpen);
  const compiledSql = useDatasetStore((s) => s.compiledSql);
  const skippedSteps = useDatasetStore((s) => s.skippedSteps);
  const selectorBlueprint = useDatasetStore((s) => s.selectorBlueprint);
  const skeletonStats = useDatasetStore((s) => s.skeletonStats);
  const skeletonPreview = useDatasetStore((s) => s.skeletonPreview);
  const regexBlueprint = useDatasetStore((s) => s.regexBlueprint);
  const privacyAudit = useDatasetStore((s) => s.privacyAudit);

  const [tab, setTab] = useState<DrawerTab>('sql');
  const [copied, setCopied] = useState(false);

  if (!open) return null;

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-[#000000]/75 p-2 backdrop-blur-sm sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Pipeline inspector"
    >
      <div className="drawer-enter flex h-full w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[#272727] bg-[#181818]">
        <div className="flex items-center justify-between gap-4 px-6 py-4">
          <div>
            <h2 className="title-2 text-white">Pipeline inspector</h2>
            <p className="caption-5 mt-1 text-[#A1A1AA]">
              Inspect the exact SQL, extractor rules, and outbound AI payload.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#313131] bg-[#1F1F1F] text-[#D4D4D8] transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98]"
            aria-label="Close inspector"
          >
            <X size={16} weight="regular" />
          </button>
        </div>

        <div className="h-px bg-[#272727]" />

        <div className="flex gap-2 px-6 py-3">
          {(
            [
              { id: 'sql', label: 'Compiled SQL', icon: Code },
              { id: 'blueprint', label: 'Extractor blueprint', icon: Globe },
              { id: 'privacy', label: 'Privacy proof', icon: ShieldCheck },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`button-xsm inline-flex items-center gap-2 rounded-lg px-3 py-2 transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] ${
                tab === id
                  ? 'bg-white text-[#181818]'
                  : 'border border-[#272727] bg-[#1F1F1F] text-[#D4D4D8] hover:bg-[#272727] hover:text-white'
              }`}
            >
              <Icon size={14} weight="regular" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        <div className="h-px bg-[#272727]" />

        <div className="flex-1 overflow-y-auto p-6">
          {tab === 'sql' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="caption-5 text-[#A1A1AA]">
                  Layered CTE query executed locally inside DuckDB WebAssembly.
                </p>
                <button
                  type="button"
                  onClick={() => copyText(compiledSql)}
                  disabled={!compiledSql}
                  className="button-xsm inline-flex items-center gap-2 rounded-lg border border-[#313131] bg-[#1F1F1F] px-3 py-2 text-[#E4E4E7] transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] disabled:opacity-40"
                >
                  {copied ? <Check size={14} weight="regular" /> : <Copy size={14} weight="regular" />}
                  <span>{copied ? 'Copied' : 'Copy SQL'}</span>
                </button>
              </div>
              <pre className="overflow-x-auto rounded-xl border border-[#272727] bg-[#000000] p-4 font-mono text-xs text-[#E4E4E7]">
                {compiledSql || 'Load a dataset to inspect the generated DuckDB query.'}
              </pre>
              {skippedSteps.length > 0 && (
                <div className="rounded-xl border border-[#313131] bg-[#1F1F1F] p-4">
                  <p className="title-5 text-white">Skipped steps</p>
                  <ul className="caption-5 mt-2 list-disc space-y-1 pl-4 text-[#D4D4D8]">
                    {skippedSteps.map((s) => (
                      <li key={s.id}>{s.reason}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {tab === 'blueprint' && (
            <div className="space-y-4">
              {selectorBlueprint ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="title-4 text-white">
                      Selector blueprint ({selectorBlueprint.source}, {selectorBlueprint.mode ?? 'list'})
                    </h3>
                    {skeletonStats && (
                      <span className="caption-5 rounded-lg border border-[#272727] bg-[#1F1F1F] px-2 py-1 font-mono text-[#D4D4D8]">
                        {formatBytes(skeletonStats.originalBytes)} to {formatBytes(skeletonStats.skeletonBytes)}
                      </span>
                    )}
                  </div>
                  <pre className="overflow-x-auto rounded-xl border border-[#272727] bg-[#000000] p-4 font-mono text-xs text-[#E4E4E7]">
                    {JSON.stringify(selectorBlueprint, null, 2)}
                  </pre>
                  {skeletonPreview && (
                    <div className="space-y-2">
                      <h4 className="title-5 text-[#A1A1AA]">
                        Cleaned main content skeleton sent to compiler
                      </h4>
                      <pre className="max-h-72 overflow-auto rounded-xl border border-[#272727] bg-[#000000] p-4 font-mono text-xs text-[#D4D4D8]">
                        {skeletonPreview}
                      </pre>
                    </div>
                  )}
                </>
              ) : regexBlueprint ? (
                <>
                  <h3 className="title-4 text-white">
                    RE2 regex blueprint ({regexBlueprint.source})
                  </h3>
                  <pre className="overflow-x-auto rounded-xl border border-[#272727] bg-[#000000] p-4 font-mono text-xs text-[#E4E4E7]">
                    {JSON.stringify(regexBlueprint, null, 2)}
                  </pre>
                  <p className="caption-5 text-[#A1A1AA]">
                    Executed inside DuckDB using linear time Google RE2 matching.
                  </p>
                </>
              ) : (
                <div className="rounded-xl border border-[#272727] bg-[#000000] p-6 text-center">
                  <p className="body-6 text-[#A1A1AA]">
                    Extract a website URL or parse raw text to view the compiled blueprint here.
                  </p>
                </div>
              )}
            </div>
          )}

          {tab === 'privacy' && (
            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-3">
                <div className="rounded-xl border border-[#272727] bg-[#1F1F1F] p-4">
                  <div className="caption-5 text-[#A1A1AA]">Rows sent</div>
                  <div className="title-1 mt-1 font-mono text-white">{privacyAudit.rowsSent}</div>
                </div>
                <div className="rounded-xl border border-[#272727] bg-[#1F1F1F] p-4">
                  <div className="caption-5 text-[#A1A1AA]">Payload size</div>
                  <div className="title-1 mt-1 font-mono text-white">
                    {formatBytes(privacyAudit.bytesSent)}
                  </div>
                </div>
                <div className="rounded-xl border border-[#272727] bg-[#1F1F1F] p-4">
                  <div className="caption-5 text-[#A1A1AA]">Values redacted</div>
                  <div className="title-1 mt-1 font-mono text-white">
                    {privacyAudit.piiRedactedCount}
                  </div>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="title-5 text-[#A1A1AA]">Last outbound payload</span>
                  <span className="caption-5 rounded-lg border border-[#272727] bg-[#1F1F1F] px-2 py-1 font-mono text-[#D4D4D8]">
                    {privacyAudit.mode}
                  </span>
                </div>
                <pre className="max-h-96 overflow-auto rounded-xl border border-[#272727] bg-[#000000] p-4 font-mono text-xs text-[#E4E4E7]">
                  {privacyAudit.lastPayloadPreview}
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
