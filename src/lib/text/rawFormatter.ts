import type {
  DocumentImage,
  FullDocumentExtract,
  QaFormatOptions,
  QaPair,
  QuoteWrapperMode,
} from '@/types/dataset';

export const DEFAULT_QA_OPTIONS: QaFormatOptions = {
  pairSeparator: '\\n',
  recordDelimiter: '\\n---\\n',
  quoteWrapper: 'double',
  questionPrefix: 'Q: ',
  answerPrefix: 'A: ',
  includeImages: true,
  minAnswerWords: 4,
  maxChunkChars: 0,
  keywordFilter: '',
};

export function unescapeControlChars(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t');
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function wrapWithQuotes(text: string, mode: QuoteWrapperMode): string {
  if (mode === 'double') {
    return `"${text.replace(/"/g, '\\"')}"`;
  }
  if (mode === 'triple') {
    return `"""${text}"""`;
  }
  return text;
}

export function chunkTextByLimit(text: string, maxChars: number): string[] {
  const cleaned = text.trim();
  if (!cleaned) return [];
  if (!Number.isFinite(maxChars) || maxChars <= 0 || cleaned.length <= maxChars) {
    return [cleaned];
  }

  const chunks: string[] = [];
  const paragraphs = cleaned.split(/\n{2,}/);
  let current = '';

  const flush = () => {
    if (current.trim()) {
      chunks.push(current.trim());
      current = '';
    }
  };

  for (const para of paragraphs) {
    if (para.length <= maxChars) {
      if ((current ? current.length + 2 : 0) + para.length <= maxChars) {
        current = current ? `${current}\n\n${para}` : para;
      } else {
        flush();
        current = para;
      }
      continue;
    }

    // Split oversized paragraph on sentence boundaries
    const sentences = para.split(/(?<=[.!?])\s+/);
    for (const sentence of sentences) {
      if (sentence.length <= maxChars) {
        if ((current ? current.length + 1 : 0) + sentence.length <= maxChars) {
          current = current ? `${current} ${sentence}` : sentence;
        } else {
          flush();
          current = sentence;
        }
      } else {
        // Hard word-safe split for exceptionally long run-on strings
        let remaining = sentence;
        while (remaining.length > maxChars) {
          let cut = remaining.lastIndexOf(' ', maxChars);
          if (cut < Math.floor(maxChars * 0.5)) cut = maxChars;
          chunks.push(remaining.slice(0, cut).trim());
          remaining = remaining.slice(cut).trim();
        }
        current = remaining;
      }
    }
  }
  flush();
  return chunks;
}

function formatImageLines(images: DocumentImage[]): string {
  return images
    .map((img) => `[Image: ${img.caption || 'image'} | ${img.url}]`)
    .join('\n');
}

export function buildFullRawText(
  doc: FullDocumentExtract | null,
  fallbackRows: Record<string, unknown>[],
  fallbackRawText: string,
  includeImages: boolean,
  keywordFilter = ''
): string {
  const kw = keywordFilter.trim().toLowerCase();

  if (doc && doc.sections.length > 0) {
    const blocks: string[] = [`# ${doc.title}`];
    if (doc.url) blocks.push(`Source: ${doc.url}`);
    blocks.push(
      `Stats: ${doc.sectionCount} sections, ${doc.wordCount.toLocaleString()} words, ${doc.imageCount} images`
    );

    for (const sec of doc.sections) {
      const displayHeading = sec.sourceTitle
        ? `[${sec.sourceTitle}] ${sec.heading}`
        : sec.heading;
      const hay = `${displayHeading}\n${sec.text}`.toLowerCase();
      if (kw && !hay.includes(kw)) continue;

      const prefix = '#'.repeat(Math.min(Math.max(sec.level, 2), 4));
      blocks.push('');
      blocks.push(`${prefix} ${displayHeading}`);
      if (sec.paragraphs.length > 0) {
        blocks.push(sec.paragraphs.join('\n\n'));
      } else if (sec.text) {
        blocks.push(sec.text);
      }
      if (includeImages && sec.images.length > 0) {
        blocks.push(formatImageLines(sec.images));
      }
    }

    return blocks.join('\n').trim();
  }

  if (fallbackRawText.trim()) {
    if (!kw) return fallbackRawText.trim();
    return fallbackRawText
      .split(/\r?\n/)
      .filter((line) => line.toLowerCase().includes(kw))
      .join('\n');
  }

  if (fallbackRows.length > 0) {
    return fallbackRows
      .map((row, idx) => {
        const lines = Object.entries(row)
          .filter(([k, v]) => {
            if (v === null || v === undefined || String(v).trim() === '') return false;
            if (!includeImages && /(image|img|thumb)/i.test(k)) return false;
            return true;
          })
          .map(([k, v]) => `${k}: ${String(v)}`);
        const block = lines.join('\n');
        if (kw && !block.toLowerCase().includes(kw)) return null;
        return `[Record ${idx + 1}]\n${block}`;
      })
      .filter((b): b is string => b !== null)
      .join('\n\n');
  }

  return '';
}

export function buildQaPairsFromDocument(
  doc: FullDocumentExtract,
  options: QaFormatOptions
): QaPair[] {
  const pairs: QaPair[] = [];
  const kw = options.keywordFilter.trim().toLowerCase();
  const minWords = Math.max(0, Number(options.minAnswerWords) || 0);
  const maxChars = Math.max(0, Number(options.maxChunkChars) || 0);

  for (const sec of doc.sections) {
    const body = sec.paragraphs.length > 0 ? sec.paragraphs.join('\n\n') : sec.text;
    if (!body.trim()) continue;

    if (kw && !`${sec.heading}\n${body}`.toLowerCase().includes(kw)) {
      continue;
    }

    const topicTitle = sec.sourceTitle?.trim() || doc.title;
    const isLead =
      /^(overview|introduction|lead|summary)$/i.test(sec.heading.trim()) ||
      (!sec.sourceTitle && sec.index === 0) ||
      sec.heading.trim().toLowerCase() === topicTitle.trim().toLowerCase();

    const baseQuestion = isLead
      ? `What is ${topicTitle}?`
      : `Explain ${sec.heading} in ${topicTitle}.`;

    const chunks = chunkTextByLimit(body, maxChars);
    for (let i = 0; i < chunks.length; i += 1) {
      let answer = chunks[i];
      if (countWords(answer) < minWords) continue;

      if (options.includeImages && i === 0 && sec.images.length > 0) {
        answer = `${answer}\n${formatImageLines(sec.images)}`;
      }

      pairs.push({
        section: sec.heading,
        question: chunks.length > 1 ? `${baseQuestion} (Part ${i + 1})` : baseQuestion,
        answer,
        images: i === 0 ? sec.images : [],
      });
    }
  }

  return pairs;
}

export function buildQaPairsFromRows(
  rows: Record<string, unknown>[],
  fieldNames: string[],
  options: QaFormatOptions,
  sourceLabel = 'this dataset'
): QaPair[] {
  const pairs: QaPair[] = [];
  const kw = options.keywordFilter.trim().toLowerCase();
  const minWords = Math.max(0, Number(options.minAnswerWords) || 0);
  const maxChars = Math.max(0, Number(options.maxChunkChars) || 0);
  const lowerFields = fieldNames.map((f) => f.toLowerCase());

  const hasVarVal = lowerFields.includes('variable') && lowerFields.includes('value');
  const hasHeadingContent = lowerFields.includes('heading') && lowerFields.includes('content');

  for (const row of rows) {
    let section = sourceLabel;
    let question = '';
    let answer = '';
    const images: DocumentImage[] = [];

    if (hasVarVal) {
      const varKey = fieldNames[lowerFields.indexOf('variable')];
      const valKey = fieldNames[lowerFields.indexOf('value')];
      const secKey = fieldNames[lowerFields.indexOf('section')];
      const imgKey = fieldNames[lowerFields.indexOf('image_url')];
      const vName = String(row[varKey] ?? '').trim();
      const vVal = String(row[valKey] ?? '').trim();
      section = secKey ? String(row[secKey] ?? 'Attributes') : 'Attributes';
      question = `What is ${vName.replace(/_/g, ' ')}?`;
      answer = vVal;
      if (imgKey && row[imgKey]) {
        images.push({ url: String(row[imgKey]), caption: vName });
      }
    } else if (hasHeadingContent) {
      const hKey = fieldNames[lowerFields.indexOf('heading')];
      const cKey = fieldNames[lowerFields.indexOf('content')];
      const imgKey = fieldNames[lowerFields.indexOf('image_url')];
      const hVal = String(row[hKey] ?? '').trim();
      const cVal = String(row[cKey] ?? '').trim();
      section = hVal;
      question = `Explain ${hVal}.`;
      answer = cVal;
      if (imgKey && row[imgKey]) {
        images.push({ url: String(row[imgKey]), caption: hVal });
      }
    } else {
      const primaryKey = fieldNames[0];
      const subject = primaryKey ? String(row[primaryKey] ?? '').trim() : '';
      question = subject ? `Describe ${subject}.` : `Describe this item from ${sourceLabel}.`;
      const parts: string[] = [];
      for (const f of fieldNames.slice(1)) {
        const val = row[f];
        if (val === null || val === undefined || String(val).trim() === '') continue;
        if (/(image|img|thumb)/i.test(f)) {
          images.push({ url: String(val), caption: subject || f });
          continue;
        }
        parts.push(`${f}: ${String(val)}`);
      }
      answer = parts.join('; ');
    }

    if (!answer.trim()) continue;
    if (kw && !`${section}\n${question}\n${answer}`.toLowerCase().includes(kw)) continue;

    const chunks = chunkTextByLimit(answer, maxChars);
    for (let i = 0; i < chunks.length; i += 1) {
      let chunkAns = chunks[i];
      if (countWords(chunkAns) < minWords) continue;
      if (options.includeImages && i === 0 && images.length > 0) {
        chunkAns = `${chunkAns}\n${formatImageLines(images)}`;
      }
      pairs.push({
        section,
        question: chunks.length > 1 ? `${question} (Part ${i + 1})` : question,
        answer: chunkAns,
        images: i === 0 ? images : [],
      });
    }
  }

  return pairs;
}

export function formatQaAsText(pairs: QaPair[], options: QaFormatOptions): string {
  const pairSep = unescapeControlChars(options.pairSeparator);
  const recordDelim = unescapeControlChars(options.recordDelimiter);
  const qPrefix = unescapeControlChars(options.questionPrefix);
  const aPrefix = unescapeControlChars(options.answerPrefix);

  return pairs
    .map((p) => {
      const q = `${qPrefix}${wrapWithQuotes(p.question, options.quoteWrapper)}`;
      const a = `${aPrefix}${wrapWithQuotes(p.answer, options.quoteWrapper)}`;
      return `${q}${pairSep}${a}`;
    })
    .join(recordDelim);
}

export function formatQaAsJsonl(pairs: QaPair[]): string {
  return pairs
    .map((p) =>
      JSON.stringify({
        section: p.section,
        question: p.question,
        answer: p.answer,
        images: p.images,
      })
    )
    .join('\n');
}

export function downloadTextFile(content: string, filename: string, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
