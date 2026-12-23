'use client';

import { create } from 'zustand';
import type {
  AIProviderName,
  ColumnConfig,
  ColumnType,
  DatasetMetrics,
  EngineStats,
  FullDocumentExtract,
  InputTab,
  LocalImageEntry,
  PipelineToggles,
  PreviewViewMode,
  PrivacyAudit,
  PrivacyMode,
  QaFormatOptions,
  RegexBlueprint,
  ScannedDatasetSection,
  ScannedVariable,
  ScrapeEngineMode,
  SelectorBlueprint,
  SkeletonStats,
  TransformStep,
  VariableImportance,
} from '@/types/dataset';
import { sanitizeIdentifier } from '@/lib/utils';
import { DEFAULT_QA_OPTIONS } from '@/lib/text/rawFormatter';

interface DatasetState {
  // Active tab & UI chrome
  activeTab: InputTab;
  drawerOpen: boolean;
  aiProvider: AIProviderName;
  visionEnabled: boolean;
  isBusy: boolean;
  busyMessage: string;
  error: string | null;
  notice: string | null;

  // Raw text handoff (e.g., from Jina fallback)
  rawTextDraft: string;

  // Core schema & pipeline
  columns: ColumnConfig[];
  toggles: PipelineToggles;
  aiSteps: TransformStep[];
  compiledSql: string;
  previewRows: Record<string, unknown>[];
  previewFieldNames: string[];
  previewFieldTypes: Record<string, string>;
  skippedSteps: Array<{ id: string; reason: string }>;

  // Two-stage webpage scan & variable curation
  scannedSections: ScannedDatasetSection[];
  activeSectionId: string | null;
  scannedVariables: ScannedVariable[];

  // Full document prose & Q&A view options
  fullDocument: FullDocumentExtract | null;
  previewMode: PreviewViewMode;
  qaOptions: QaFormatOptions;

  // Advanced DOM engine mode & framing metadata
  scrapeEngineMode: ScrapeEngineMode;
  engineStats: EngineStats | null;
  framingSummary: string | null;
  recommendedRegexPresets: string[];

  // Privacy & transparency metadata
  privacyMode: PrivacyMode;
  privacyAudit: PrivacyAudit;
  selectorBlueprint: SelectorBlueprint | null;
  skeletonStats: SkeletonStats | null;
  skeletonPreview: string;
  regexBlueprint: RegexBlueprint | null;

  // Metrics & images
  metrics: DatasetMetrics;
  localImages: LocalImageEntry[];
  pipelineVersion: number;

  // Actions
  setActiveTab: (tab: InputTab) => void;
  setDrawerOpen: (open: boolean) => void;
  setAIStatus: (provider: AIProviderName, visionEnabled: boolean) => void;
  setBusy: (isBusy: boolean, message?: string) => void;
  setError: (error: string | null) => void;
  setNotice: (notice: string | null) => void;
  setRawTextDraft: (text: string) => void;

  setDatasetLoaded: (params: {
    columns: ColumnConfig[];
    rawRowCount: number;
    loadMs: number;
    sourceType: DatasetMetrics['sourceType'];
    sourceLabel: string;
    keepImages?: boolean;
    imageLabelMode?: boolean;
  }) => void;
  setExecutionResult: (params: {
    rows: Record<string, unknown>[];
    fieldNames: string[];
    fieldTypes: Record<string, string>;
    outputRowCount: number;
    executionMs: number;
    cleanPct: number;
    compiledSql: string;
    skippedSteps: Array<{ id: string; reason: string }>;
  }) => void;

  updateColumn: (id: string, patch: Partial<ColumnConfig>) => void;
  removeColumn: (id: string) => void;
  moveColumn: (id: string, dir: 'up' | 'down') => void;
  applySuggestedColumns: (
    suggestions: Array<{
      sourceName: string;
      outputName: string;
      targetType: ColumnType;
      role: 'default' | 'image' | 'label';
      included: boolean;
    }>
  ) => void;

  updateToggles: (patch: Partial<PipelineToggles>) => void;
  addTransformStep: (step: TransformStep) => void;
  toggleTransformStep: (id: string) => void;
  removeTransformStep: (id: string) => void;

  setScannedPage: (sections: ScannedDatasetSection[], activeSectionId: string) => void;
  clearScannedPage: () => void;
  toggleScannedVariable: (name: string) => void;
  setAllScannedVariables: (mode: 'all' | 'high' | 'none') => void;
  applyCuratedVariables: (
    decisions: Array<{
      name: string;
      keep: boolean;
      importance: VariableImportance;
      reason: string;
    }>
  ) => void;

  setFullDocument: (doc: FullDocumentExtract | null) => void;
  setPreviewMode: (mode: PreviewViewMode) => void;
  updateQaOptions: (patch: Partial<QaFormatOptions>) => void;
  setScrapeEngineMode: (mode: ScrapeEngineMode) => void;
  setEngineMeta: (
    stats: EngineStats | null,
    framingSummary: string | null,
    recommendedRegexPresets: string[]
  ) => void;

  setPrivacyMode: (mode: PrivacyMode) => void;
  setPrivacyAudit: (audit: PrivacyAudit) => void;
  setSelectorBlueprint: (
    bp: SelectorBlueprint | null,
    stats?: SkeletonStats | null,
    preview?: string
  ) => void;
  setRegexBlueprint: (bp: RegexBlueprint | null) => void;

  setLocalImages: (entries: LocalImageEntry[]) => void;
  updateImageLabel: (id: string, label: string) => void;
  bumpPipelineVersion: () => void;
  applyImportedRecipe: (recipe: {
    columns: Array<{
      sourceName: string;
      outputName: string;
      targetType: ColumnType;
      included: boolean;
      role: 'default' | 'image' | 'label';
    }>;
    toggles: PipelineToggles;
    aiSteps: TransformStep[];
    selectorBlueprint?: SelectorBlueprint | null;
    regexBlueprint?: RegexBlueprint | null;
    qaOptions?: Partial<QaFormatOptions>;
  }) => { matchedColumns: number; appliedSteps: number };
}

const DEFAULT_TOGGLES: PipelineToggles = {
  keepImages: true,
  imageLabelMode: false,
  autoClean: false,
  nullHandling: 'keep',
  nullFillValue: 'N/A',
};

const EMPTY_AUDIT: PrivacyAudit = {
  mode: 'none',
  rowsSent: 0,
  bytesSent: 0,
  piiRedactedCount: 0,
  lastPayloadPreview: 'No AI call made yet. Processing stayed local inside your browser.',
};

const EMPTY_METRICS: DatasetMetrics = {
  rawRowCount: 0,
  outputRowCount: 0,
  executionMs: 0,
  cleanPct: 100,
  sourceType: null,
  sourceLabel: '',
};

function syncTabularColumnsWithVariables(
  columns: ColumnConfig[],
  sections: ScannedDatasetSection[],
  activeSectionId: string | null,
  variables: ScannedVariable[]
): ColumnConfig[] {
  const activeSec = sections.find((s) => s.id === activeSectionId);
  if (!activeSec || activeSec.kind === 'attributes') {
    return columns;
  }
  const keepMap = new Map(variables.map((v) => [v.name.toLowerCase(), v.keep]));
  return columns.map((col) => {
    const k = keepMap.get(col.outputName.toLowerCase()) ?? keepMap.get(col.sourceName.toLowerCase());
    if (k === undefined) return col;
    return { ...col, included: k };
  });
}

export const useDatasetStore = create<DatasetState>((set) => ({
  activeTab: 'file',
  drawerOpen: false,
  aiProvider: 'heuristic',
  visionEnabled: false,
  isBusy: false,
  busyMessage: '',
  error: null,
  notice: null,

  rawTextDraft: '',

  columns: [],
  toggles: DEFAULT_TOGGLES,
  aiSteps: [],
  compiledSql: '',
  previewRows: [],
  previewFieldNames: [],
  previewFieldTypes: {},
  skippedSteps: [],

  scannedSections: [],
  activeSectionId: null,
  scannedVariables: [],

  fullDocument: null,
  previewMode: 'table',
  qaOptions: DEFAULT_QA_OPTIONS,

  scrapeEngineMode: 'ai',
  engineStats: null,
  framingSummary: null,
  recommendedRegexPresets: [],

  privacyMode: 'schema-only',
  privacyAudit: EMPTY_AUDIT,
  selectorBlueprint: null,
  skeletonStats: null,
  skeletonPreview: '',
  regexBlueprint: null,

  metrics: EMPTY_METRICS,
  localImages: [],
  pipelineVersion: 0,

  setActiveTab: (activeTab) => set({ activeTab }),
  setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
  setAIStatus: (aiProvider, visionEnabled) => set({ aiProvider, visionEnabled }),
  setBusy: (isBusy, busyMessage = '') => set({ isBusy, busyMessage }),
  setError: (error) => set({ error }),
  setNotice: (notice) => set({ notice }),
  setRawTextDraft: (rawTextDraft) => set({ rawTextDraft }),

  setDatasetLoaded: ({
    columns,
    rawRowCount,
    loadMs,
    sourceType,
    sourceLabel,
    keepImages,
    imageLabelMode,
  }) =>
    set((state) => {
      const nextCols =
        sourceType === 'url'
          ? syncTabularColumnsWithVariables(
              columns,
              state.scannedSections,
              state.activeSectionId,
              state.scannedVariables
            )
          : columns;

      return {
        columns: nextCols,
        aiSteps: [],
        error: null,
        toggles: {
          ...state.toggles,
          keepImages: keepImages ?? state.toggles.keepImages,
          imageLabelMode: imageLabelMode ?? false,
        },
        metrics: {
          rawRowCount,
          outputRowCount: rawRowCount,
          executionMs: loadMs,
          cleanPct: 100,
          sourceType,
          sourceLabel,
        },
      };
    }),

  setExecutionResult: ({
    rows,
    fieldNames,
    fieldTypes,
    outputRowCount,
    executionMs,
    cleanPct,
    compiledSql,
    skippedSteps,
  }) =>
    set((state) => ({
      previewRows: rows,
      previewFieldNames: fieldNames,
      previewFieldTypes: fieldTypes,
      compiledSql,
      skippedSteps,
      metrics: {
        ...state.metrics,
        outputRowCount,
        executionMs,
        cleanPct,
      },
    })),

  updateColumn: (id, patch) =>
    set((state) => ({
      columns: state.columns.map((col) => {
        if (col.id !== id) return col;
        const nextOutput =
          patch.outputName !== undefined
            ? sanitizeIdentifier(patch.outputName, col.outputName)
            : col.outputName;
        return { ...col, ...patch, outputName: nextOutput };
      }),
    })),

  removeColumn: (id) =>
    set((state) => ({
      columns: state.columns.filter((col) => col.id !== id),
    })),

  moveColumn: (id, dir) =>
    set((state) => {
      const idx = state.columns.findIndex((c) => c.id === id);
      if (idx === -1) return state;
      const targetIdx = dir === 'up' ? idx - 1 : idx + 1;
      if (targetIdx < 0 || targetIdx >= state.columns.length) return state;
      const copy = [...state.columns];
      const [moved] = copy.splice(idx, 1);
      copy.splice(targetIdx, 0, moved);
      return { columns: copy };
    }),

  applySuggestedColumns: (suggestions) =>
    set((state) => {
      const map = new Map(suggestions.map((s) => [s.sourceName.toLowerCase(), s]));
      return {
        columns: state.columns.map((col) => {
          const hit =
            map.get(col.outputName.toLowerCase()) ?? map.get(col.sourceName.toLowerCase());
          if (!hit) return col;
          return {
            ...col,
            outputName: sanitizeIdentifier(hit.outputName, col.outputName),
            targetType: hit.targetType,
            role: hit.role,
            included: hit.included,
          };
        }),
      };
    }),

  updateToggles: (patch) =>
    set((state) => ({
      toggles: { ...state.toggles, ...patch },
    })),

  addTransformStep: (step) =>
    set((state) => ({
      aiSteps: [...state.aiSteps, step],
    })),

  toggleTransformStep: (id) =>
    set((state) => ({
      aiSteps: state.aiSteps.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s)),
    })),

  removeTransformStep: (id) =>
    set((state) => ({
      aiSteps: state.aiSteps.filter((s) => s.id !== id),
    })),

  setScannedPage: (sections, activeSectionId) =>
    set(() => {
      const active = sections.find((s) => s.id === activeSectionId) ?? sections[0];
      return {
        scannedSections: sections,
        activeSectionId: active?.id ?? null,
        scannedVariables: active?.variables ?? [],
      };
    }),

  clearScannedPage: () =>
    set({
      scannedSections: [],
      activeSectionId: null,
      scannedVariables: [],
      fullDocument: null,
      engineStats: null,
      framingSummary: null,
      recommendedRegexPresets: [],
    }),

  setFullDocument: (fullDocument) => set({ fullDocument }),
  setPreviewMode: (previewMode) => set({ previewMode }),
  updateQaOptions: (patch) =>
    set((state) => ({
      qaOptions: { ...state.qaOptions, ...patch },
    })),
  setScrapeEngineMode: (scrapeEngineMode) => set({ scrapeEngineMode }),
  setEngineMeta: (engineStats, framingSummary, recommendedRegexPresets) =>
    set({ engineStats, framingSummary, recommendedRegexPresets }),

  toggleScannedVariable: (name) =>
    set((state) => {
      const nextVars = state.scannedVariables.map((v) =>
        v.name === name ? { ...v, keep: !v.keep } : v
      );
      const nextSections = state.scannedSections.map((sec) =>
        sec.id === state.activeSectionId ? { ...sec, variables: nextVars } : sec
      );
      const nextColumns = syncTabularColumnsWithVariables(
        state.columns,
        nextSections,
        state.activeSectionId,
        nextVars
      );
      return {
        scannedVariables: nextVars,
        scannedSections: nextSections,
        columns: nextColumns,
      };
    }),

  setAllScannedVariables: (mode) =>
    set((state) => {
      const nextVars = state.scannedVariables.map((v) => ({
        ...v,
        keep:
          mode === 'all'
            ? true
            : mode === 'none'
              ? false
              : v.importance === 'high',
      }));
      const nextSections = state.scannedSections.map((sec) =>
        sec.id === state.activeSectionId ? { ...sec, variables: nextVars } : sec
      );
      const nextColumns = syncTabularColumnsWithVariables(
        state.columns,
        nextSections,
        state.activeSectionId,
        nextVars
      );
      return {
        scannedVariables: nextVars,
        scannedSections: nextSections,
        columns: nextColumns,
      };
    }),

  applyCuratedVariables: (decisions) =>
    set((state) => {
      const map = new Map(decisions.map((d) => [d.name.toLowerCase(), d]));
      const nextVars = state.scannedVariables.map((v) => {
        const hit = map.get(v.name.toLowerCase());
        if (!hit) return v;
        return {
          ...v,
          keep: hit.keep,
          importance: hit.importance,
          reason: hit.reason,
        };
      });
      const nextSections = state.scannedSections.map((sec) =>
        sec.id === state.activeSectionId ? { ...sec, variables: nextVars } : sec
      );
      const nextColumns = syncTabularColumnsWithVariables(
        state.columns,
        nextSections,
        state.activeSectionId,
        nextVars
      );
      return {
        scannedVariables: nextVars,
        scannedSections: nextSections,
        columns: nextColumns,
      };
    }),

  setPrivacyMode: (privacyMode) => set({ privacyMode }),
  setPrivacyAudit: (privacyAudit) => set({ privacyAudit }),
  setSelectorBlueprint: (selectorBlueprint, stats, preview) =>
    set((state) => ({
      selectorBlueprint,
      skeletonStats: stats !== undefined ? stats : state.skeletonStats,
      skeletonPreview: preview !== undefined ? preview : state.skeletonPreview,
    })),
  setRegexBlueprint: (regexBlueprint) => set({ regexBlueprint }),

  setLocalImages: (localImages) => set({ localImages }),
  updateImageLabel: (id, label) =>
    set((state) => ({
      localImages: state.localImages.map((img) =>
        img.id === id ? { ...img, label } : img
      ),
    })),
  bumpPipelineVersion: () =>
    set((state) => ({
      pipelineVersion: state.pipelineVersion + 1,
    })),
  applyImportedRecipe: (recipe) => {
    let matchedColumns = 0;
    const appliedSteps = recipe.aiSteps.length;
    set((state) => {
      const bySource = new Map(
        recipe.columns.map((c) => [c.sourceName.toLowerCase(), c])
      );
      const byOutput = new Map(
        recipe.columns.map((c) => [c.outputName.toLowerCase(), c])
      );
      const nextColumns = state.columns.map((col) => {
        const hit =
          bySource.get(col.sourceName.toLowerCase()) ??
          byOutput.get(col.outputName.toLowerCase());
        if (!hit) return col;
        matchedColumns += 1;
        return {
          ...col,
          outputName: sanitizeIdentifier(hit.outputName, col.outputName),
          targetType: hit.targetType,
          included: hit.included,
          role: hit.role,
        };
      });

      return {
        columns: nextColumns,
        toggles: { ...state.toggles, ...recipe.toggles },
        aiSteps: recipe.aiSteps,
        selectorBlueprint:
          recipe.selectorBlueprint !== undefined
            ? recipe.selectorBlueprint
            : state.selectorBlueprint,
        regexBlueprint:
          recipe.regexBlueprint !== undefined
            ? recipe.regexBlueprint
            : state.regexBlueprint,
        qaOptions: recipe.qaOptions
          ? { ...state.qaOptions, ...recipe.qaOptions }
          : state.qaOptions,
        pipelineVersion: state.pipelineVersion + 1,
      };
    });
    return { matchedColumns, appliedSteps };
  },
}));
