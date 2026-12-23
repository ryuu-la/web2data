export type ColumnType = 'TEXT' | 'NUMBER' | 'CURRENCY' | 'DATE' | 'URL' | 'IMAGE';

export type ColumnRole = 'default' | 'image' | 'label';

export interface ColumnConfig {
  id: string;
  sourceName: string;
  outputName: string;
  duckdbType: string;
  targetType: ColumnType;
  included: boolean;
  role: ColumnRole;
}

export type NullHandlingMode = 'keep' | 'drop_required' | 'fill_default';

export interface PipelineToggles {
  keepImages: boolean;
  imageLabelMode: boolean;
  autoClean: boolean;
  nullHandling: NullHandlingMode;
  nullFillValue: string;
}

export interface TransformStep {
  id: string;
  prompt: string;
  description: string;
  mode: 'filter' | 'query';
  sql: string;
  enabled: boolean;
  repaired?: boolean;
}

export type PrivacyMode = 'schema-only' | 'masked-sample';

export interface PrivacyAudit {
  mode: PrivacyMode | 'html-skeleton' | 'none';
  rowsSent: number;
  bytesSent: number;
  piiRedactedCount: number;
  lastPayloadPreview: string;
}

export interface SelectorBlueprintColumn {
  name: string;
  selector: string;
  attr: string;
  type: ColumnType;
}

export type ExtractionMode = 'auto' | 'list' | 'detail';

export interface SelectorBlueprint {
  mode?: 'list' | 'detail';
  rowSelector: string;
  source: 'ai' | 'json-ld' | 'heuristic' | 'detail';
  columns: SelectorBlueprintColumn[];
}

export type VariableImportance = 'high' | 'medium' | 'low';

export interface ScannedVariable {
  name: string;
  section: string;
  sampleValue: string;
  keep: boolean;
  importance: VariableImportance;
  reason: string;
}

export interface ScannedDatasetSection {
  id: string;
  title: string;
  kind: 'attributes' | 'content' | 'catalog' | 'reviews' | 'tables' | 'links' | 'images';
  rowCount: number;
  rows: Record<string, string>[];
  variables: ScannedVariable[];
}

export type ScrapeEngineMode = 'ai' | 'no-ai';

export type RenderMode = 'auto' | 'browser' | 'fast';

export interface EngineStats {
  parseMs: number;
  htmlBytes: number;
  sectionsFound: number;
  totalRowsExtracted: number;
  wordCount: number;
  imageCount: number;
  linkCount: number;
  tableCount: number;
  pagesScraped?: number;
  renderedWithBrowser?: boolean;
  hydrationExtracted?: boolean;
}

export interface DocumentImage {
  url: string;
  caption: string;
}

export interface DocumentSection {
  index: number;
  heading: string;
  sourceTitle?: string;
  level: number;
  paragraphs: string[];
  text: string;
  wordCount: number;
  images: DocumentImage[];
}

export interface FullDocumentExtract {
  title: string;
  url: string;
  wordCount: number;
  sectionCount: number;
  imageCount: number;
  sections: DocumentSection[];
}

export type PreviewViewMode = 'table' | 'raw' | 'qa';

export type QuoteWrapperMode = 'none' | 'double' | 'triple';

export interface QaFormatOptions {
  pairSeparator: string;
  recordDelimiter: string;
  quoteWrapper: QuoteWrapperMode;
  questionPrefix: string;
  answerPrefix: string;
  includeImages: boolean;
  minAnswerWords: number;
  maxChunkChars: number;
  keywordFilter: string;
}

export interface QaPair {
  section: string;
  question: string;
  answer: string;
  images: DocumentImage[];
}

export interface RegexBlueprint {
  pattern: string;
  groupNames: string[];
  source: 'ai' | 'heuristic';
}

export interface SkeletonStats {
  originalBytes: number;
  skeletonBytes: number;
  collapsedGroups: number;
}

export interface DatasetMetrics {
  rawRowCount: number;
  outputRowCount: number;
  executionMs: number;
  cleanPct: number;
  sourceType: 'file' | 'text' | 'url' | 'images' | 'benchmark' | null;
  sourceLabel: string;
}

export interface LocalImageEntry {
  id: string;
  filename: string;
  label: string;
  folder: string;
  sizeKb: number;
  objectUrl?: string;
  remoteUrl?: string;
  altText?: string;
  file?: File;
}

export type AIProviderName = 'gemini' | 'groq' | 'heuristic';

export type InputTab = 'url' | 'file' | 'images';

export interface CompiledPipeline {
  fullSql: string;
  previewSql: string;
  countSql: string;
  activeColumns: ColumnConfig[];
  skippedSteps: Array<{ id: string; reason: string }>;
}

export interface GatekeptSchemaPayload {
  columns: Array<{ name: string; duckdbType: string; targetType: ColumnType }>;
  sampleRows: Record<string, unknown>[];
  audit: PrivacyAudit;
}
