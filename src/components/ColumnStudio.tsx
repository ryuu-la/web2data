'use client';

import {
  ArrowDown,
  ArrowUp,
  Image as ImageIcon,
  Lock,
  Sparkle,
  Trash,
} from '@phosphor-icons/react';
import { useDatasetStore } from '@/store/useDatasetStore';
import { buildGatekeptPayload } from '@/lib/privacy/gatekeeper';
import { getSampleRows } from '@/lib/duckdb/client';
import type { ColumnType, NullHandlingMode } from '@/types/dataset';

const COLUMN_TYPES: ColumnType[] = ['TEXT', 'NUMBER', 'CURRENCY', 'DATE', 'URL', 'IMAGE'];

function Switch({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  hint: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="flex w-full items-center justify-between gap-3 rounded-lg border border-[#272727] bg-[#1F1F1F] px-3 py-2 text-left transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-[#313131] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98]"
    >
      <div className="min-w-0">
        <div className="body-5 text-white">{label}</div>
        <div className="caption-5 truncate text-[#A1A1AA]">{hint}</div>
      </div>
      <span
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
          checked ? 'bg-white' : 'bg-[#313131]'
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 transform rounded-full transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
            checked ? 'translate-x-5 bg-[#181818]' : 'translate-x-1 bg-[#D4D4D8]'
          }`}
        />
      </span>
    </button>
  );
}

export function ColumnStudio() {
  const columns = useDatasetStore((s) => s.columns);
  const toggles = useDatasetStore((s) => s.toggles);
  const privacyMode = useDatasetStore((s) => s.privacyMode);
  const isBusy = useDatasetStore((s) => s.isBusy);

  const updateColumn = useDatasetStore((s) => s.updateColumn);
  const removeColumn = useDatasetStore((s) => s.removeColumn);
  const moveColumn = useDatasetStore((s) => s.moveColumn);
  const updateToggles = useDatasetStore((s) => s.updateToggles);
  const setPrivacyMode = useDatasetStore((s) => s.setPrivacyMode);
  const setPrivacyAudit = useDatasetStore((s) => s.setPrivacyAudit);
  const applySuggestedColumns = useDatasetStore((s) => s.applySuggestedColumns);
  const setBusy = useDatasetStore((s) => s.setBusy);
  const setError = useDatasetStore((s) => s.setError);
  const setNotice = useDatasetStore((s) => s.setNotice);

  const handleAutoSuggest = async () => {
    if (columns.length === 0) return;
    setBusy(true, 'Analyzing schema sample.');
    setError(null);
    try {
      const sampleRows = privacyMode === 'masked-sample' ? await getSampleRows(5) : [];
      const gatekept = buildGatekeptPayload({
        columns,
        sampleRows,
        mode: privacyMode,
      });
      setPrivacyAudit(gatekept.audit);

      const resp = await fetch('/api/compile-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'suggest-columns',
          columns: gatekept.columns,
          sampleRows: gatekept.sampleRows,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Could not suggest column types.');

      applySuggestedColumns(data.suggestions ?? []);
      setNotice(
        `Updated column suggestions using ${gatekept.audit.rowsSent} sample rows.`
      );
    } catch (err) {
      setError(err instanceof Error ? `Suggestion failed. ${err.message}` : 'Suggestion failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside
      aria-label="Columns and filters"
      className="flex h-full flex-col gap-4 rounded-2xl border border-[#272727] bg-[#181818] p-4"
    >
      {/* Privacy mode */}
      <div className="space-y-2">
        <div className="title-5 flex items-center gap-2 text-[#D4D4D8]">
          <Lock size={14} weight="regular" className="text-[#A1A1AA]" />
          <span>Privacy mode</span>
        </div>
        <div className="grid grid-cols-2 gap-1 rounded-xl border border-[#272727] bg-[#1F1F1F] p-1">
          <button
            type="button"
            onClick={() => setPrivacyMode('schema-only')}
            className={`button-xsm rounded-lg px-2 py-2 transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] ${
              privacyMode === 'schema-only'
                ? 'bg-white text-[#181818]'
                : 'text-[#D4D4D8] hover:text-white'
            }`}
          >
            Schema only (0)
          </button>
          <button
            type="button"
            onClick={() => setPrivacyMode('masked-sample')}
            className={`button-xsm rounded-lg px-2 py-2 transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] ${
              privacyMode === 'masked-sample'
                ? 'bg-white text-[#181818]'
                : 'text-[#D4D4D8] hover:text-white'
            }`}
          >
            Masked (up to 5)
          </button>
        </div>
      </div>

      <div className="h-px bg-[#272727]" />

      {/* Switches */}
      <div className="space-y-2">
        <div className="title-5 text-[#A1A1AA]">Filter rules</div>
        <Switch
          checked={toggles.keepImages}
          onChange={(keepImages) => updateToggles({ keepImages })}
          label="Keep images"
          hint="Show thumbnails and URLs"
        />
        <Switch
          checked={toggles.imageLabelMode}
          onChange={(imageLabelMode) =>
            updateToggles({
              imageLabelMode,
              keepImages: imageLabelMode ? true : toggles.keepImages,
            })
          }
          label="Image and label mode"
          hint="Order columns for vision training"
        />
        <Switch
          checked={toggles.autoClean}
          onChange={(autoClean) => updateToggles({ autoClean })}
          label="Auto clean"
          hint="Remove duplicates and blank rows"
        />

        <div className="space-y-2 rounded-lg border border-[#272727] bg-[#1F1F1F] p-3">
          <label htmlFor="null-handling" className="body-5 block text-white">
            Missing values
          </label>
          <select
            id="null-handling"
            value={toggles.nullHandling}
            onChange={(e) => updateToggles({ nullHandling: e.target.value as NullHandlingMode })}
            className="caption-4 w-full rounded-lg border border-[#313131] bg-[#181818] px-3 py-2 text-white outline-none focus-visible:outline-2 focus-visible:outline-[#3B82F6]"
          >
            <option value="keep">Keep as NULL</option>
            <option value="drop_required">Drop rows missing required fields</option>
            <option value="fill_default">Fill with default value</option>
          </select>
          {toggles.nullHandling === 'fill_default' && (
            <input
              type="text"
              value={toggles.nullFillValue}
              onChange={(e) => updateToggles({ nullFillValue: e.target.value })}
              placeholder="Default value"
              className="caption-4 w-full rounded-lg border border-[#313131] bg-[#181818] px-3 py-2 text-white outline-none focus-visible:outline-2 focus-visible:outline-[#3B82F6]"
            />
          )}
        </div>
      </div>

      <div className="h-px bg-[#272727]" />

      {/* Columns list */}
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="title-5 text-[#A1A1AA]">
            Columns ({columns.filter((c) => c.included).length} of {columns.length})
          </span>
          <button
            type="button"
            disabled={columns.length === 0 || isBusy}
            onClick={handleAutoSuggest}
            className="button-xsm inline-flex items-center gap-1 rounded-lg border border-[#313131] bg-[#1F1F1F] px-2 py-1 text-white transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#272727] focus-visible:outline-2 focus-visible:outline-[#3B82F6] disabled:opacity-40"
          >
            <Sparkle size={12} weight="regular" />
            <span>Auto suggest</span>
          </button>
        </div>

        {columns.length === 0 ? (
          <div className="rounded-lg border border-[#272727] bg-[#1F1F1F] p-4">
            <p className="caption-5 text-[#A1A1AA]">
              Columns appear here after you load a file, extract a page, or index images.
            </p>
          </div>
        ) : (
          <div className="max-h-[420px] space-y-2 overflow-y-auto pr-1">
            {columns.map((col, idx) => (
              <div
                key={col.id}
                className={`rounded-lg border p-2 transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  col.included
                    ? 'border-[#272727] bg-[#1F1F1F]'
                    : 'border-[#272727] bg-[#181818] opacity-55'
                }`}
              >
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    aria-label={`Include ${col.outputName}`}
                    checked={col.included}
                    onChange={(e) => updateColumn(col.id, { included: e.target.checked })}
                    className="h-4 w-4 shrink-0 rounded border-[#313131] accent-[#3B82F6]"
                  />
                  <input
                    type="text"
                    aria-label={`Rename ${col.outputName}`}
                    value={col.outputName}
                    onChange={(e) => updateColumn(col.id, { outputName: e.target.value })}
                    className="caption-4 min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 font-mono text-white outline-none focus:border-[#313131] focus:bg-[#181818]"
                    title={`Source: ${col.sourceName} (${col.duckdbType})`}
                  />
                  {col.targetType === 'IMAGE' && (
                    <ImageIcon size={14} weight="regular" className="shrink-0 text-[#A1A1AA]" />
                  )}
                </div>

                <div className="mt-2 flex items-center justify-between gap-2 pl-6">
                  <select
                    aria-label={`Type for ${col.outputName}`}
                    value={col.targetType}
                    onChange={(e) => {
                      const nextType = e.target.value as ColumnType;
                      updateColumn(col.id, {
                        targetType: nextType,
                        role:
                          nextType === 'IMAGE'
                            ? 'image'
                            : col.role === 'image'
                              ? 'default'
                              : col.role,
                      });
                    }}
                    className="caption-5 rounded border border-[#313131] bg-[#181818] px-2 py-1 font-mono text-[#E4E4E7] outline-none focus-visible:outline-2 focus-visible:outline-[#3B82F6]"
                  >
                    {COLUMN_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => moveColumn(col.id, 'up')}
                      className="rounded p-1 text-[#A1A1AA] transition duration-300 hover:bg-[#272727] hover:text-white disabled:opacity-30"
                      aria-label={`Move ${col.outputName} up`}
                    >
                      <ArrowUp size={14} weight="regular" />
                    </button>
                    <button
                      type="button"
                      disabled={idx === columns.length - 1}
                      onClick={() => moveColumn(col.id, 'down')}
                      className="rounded p-1 text-[#A1A1AA] transition duration-300 hover:bg-[#272727] hover:text-white disabled:opacity-30"
                      aria-label={`Move ${col.outputName} down`}
                    >
                      <ArrowDown size={14} weight="regular" />
                    </button>
                    <button
                      type="button"
                      onClick={() => removeColumn(col.id)}
                      className="rounded p-1 text-[#A1A1AA] transition duration-300 hover:bg-[#272727] hover:text-[#F87171]"
                      aria-label={`Delete ${col.outputName}`}
                    >
                      <Trash size={14} weight="regular" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
