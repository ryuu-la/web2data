'use client';

import { Code, Database } from '@phosphor-icons/react';
import { useDatasetStore } from '@/store/useDatasetStore';

export function Header() {
  const aiProvider = useDatasetStore((s) => s.aiProvider);
  const setDrawerOpen = useDatasetStore((s) => s.setDrawerOpen);
  const hasDataset = useDatasetStore((s) => s.columns.length > 0);
  const aiStepCount = useDatasetStore((s) => s.aiSteps.length);

  const providerLabel =
    aiProvider === 'gemini'
      ? 'Gemini 3.5 Flash Lite'
      : aiProvider === 'groq'
        ? 'Groq Llama'
        : 'Local rules';

  return (
    <>
      <a
        href="#workspace"
        className="sr-only fixed left-4 top-4 z-50 rounded-lg bg-white px-3 py-2 text-[#181818] button-sm focus:not-sr-only focus:outline-2 focus:outline-offset-2 focus:outline-[#3B82F6]"
      >
        Skip to workspace
      </a>

      <header className="sticky top-0 z-30 bg-[#000000]/90 pb-2 pt-4 backdrop-blur-md">
        <div className="mx-auto w-full max-w-[1440px] px-4 sm:px-6">
          <nav
            aria-label="Primary"
            className="flex items-center justify-between gap-4 rounded-2xl border border-[#272727] bg-[#181818] px-4 py-2"
          >
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#313131] bg-[#272727] text-white">
                <Database size={16} weight="regular" />
              </div>
              <span className="title-3 truncate text-white">Raw2Dataset</span>
            </div>

            <div className="flex shrink-0 items-center gap-3">
              <span
                className="caption-4 hidden items-center gap-2 whitespace-nowrap rounded-lg border border-[#272727] bg-[#1F1F1F] px-3 py-2 text-[#D4D4D8] sm:inline-flex"
                title="Active rule compiler model"
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    aiProvider === 'heuristic' ? 'bg-[#71717A]' : 'bg-[#3B82F6]'
                  }`}
                />
                {providerLabel}
              </span>

              <button
                type="button"
                onClick={() => setDrawerOpen(true)}
                className="button-sm inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-[#313131] bg-[#272727] px-3 py-2 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-[#525252] hover:bg-[#313131] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98]"
              >
                <Code size={16} weight="regular" />
                <span>Inspect SQL</span>
                {(hasDataset || aiStepCount > 0) && (
                  <span className="caption-4 rounded bg-[#181818] px-2 py-0.5 font-mono text-[#D4D4D8]">
                    {aiStepCount > 0 ? aiStepCount : 'On'}
                  </span>
                )}
              </button>
            </div>
          </nav>
        </div>
      </header>
    </>
  );
}
