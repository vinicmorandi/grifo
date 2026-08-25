/**
 * Splits a document into chunks that remember where they came from.
 *
 * Retrieval returns chunks and answers cite them, so a chunk that cannot point
 * back at its source is useless here: every chunk carries the character range
 * it occupies in the original text, which is what turns "the model said so"
 * into "here is the passage it read".
 *
 * Legislation gets split on article boundaries, everything else on paragraphs.
 * The reason is measured, not aesthetic: with fixed-size chunks over LC 123,
 * the sentence defining the Simples Nacional landed in the last 170 characters
 * of an 870-character chunk about something else, and the chunk embedding —
 * an average of everything in it — ranked 122nd out of 399 for the question it
 * answers. A chunk should hold one idea, and in a law the idea is the article.
 */

export interface SourceDocument {
  id: string;
  title: string;
  text: string;
  url?: string;
}

export interface Chunk {
  sourceId: string;
  title: string;
  index: number;
  start: number;
  end: number;
  text: string;
}

export type SplitStrategy = 'auto' | 'articles' | 'prose';

export interface ChunkOptions {
  maxChars?: number;
  overlapChars?: number;
  strategy?: SplitStrategy;
}

interface Span {
  start: number;
  end: number;
}

const DEFAULTS = { maxChars: 900, overlapChars: 150, strategy: 'auto' as SplitStrategy };

/** Below this many articles, a stray "Art. 1" is a coincidence, not a structure. */
const ARTICLES_REQUIRED_FOR_AUTO = 5;

/**
 * Only a capital "Art." at the start of a line opens an article. Lowercase
 * "art. 966 do Código Civil" is a cross-reference and appears 221 times in
 * LC 123 — splitting on those would shred the text.
 */
const ARTICLE_START = /^Art\.\s*\d+/gm;

export function chunkDocument(doc: SourceDocument, options: ChunkOptions = {}): Chunk[] {
  const { maxChars, overlapChars, strategy } = { ...DEFAULTS, ...options };

  if (typeof doc?.text !== 'string') {
    throw new TypeError('doc.text must be a string');
  }
  if (maxChars <= 0) {
    throw new RangeError('maxChars must be greater than zero');
  }
  if (overlapChars < 0 || overlapChars >= maxChars) {
    throw new RangeError('overlapChars must be between zero and maxChars');
  }

  const sections = sectionsFor(doc.text, strategy);
  const chunks: Chunk[] = [];

  for (const section of sections) {
    const units = unitSpans(doc.text, section, maxChars);

    for (const span of packUnits(units, maxChars, overlapChars)) {
      chunks.push({
        sourceId: doc.id,
        title: doc.title,
        index: chunks.length,
        start: span.start,
        end: span.end,
        text: doc.text.slice(span.start, span.end),
      });
    }
  }

  return chunks;
}

export function countArticles(text: string): number {
  return [...text.matchAll(ARTICLE_START)].length;
}

/**
 * One span per article, plus whatever preamble comes before the first one.
 * Chunks never cross these boundaries, so an article is never diluted by its
 * neighbour.
 */
export function articleSpans(text: string): Span[] {
  const starts = [...text.matchAll(ARTICLE_START)].map((match) => match.index);
  if (starts.length === 0) return [];

  const spans: Span[] = [];
  const preamble = trimSpan(text, 0, starts[0] ?? 0);
  if (preamble) spans.push(preamble);

  starts.forEach((start, i) => {
    const end = starts[i + 1] ?? text.length;
    const span = trimSpan(text, start, end);
    if (span) spans.push(span);
  });

  return spans;
}

function sectionsFor(text: string, strategy: SplitStrategy): Span[] {
  const wantsArticles =
    strategy === 'articles' ||
    (strategy === 'auto' && countArticles(text) >= ARTICLES_REQUIRED_FOR_AUTO);

  if (wantsArticles) {
    const spans = articleSpans(text);
    if (spans.length > 0) return spans;
  }

  const whole = trimSpan(text, 0, text.length);
  return whole ? [whole] : [];
}

/**
 * Packs units into chunk spans, carrying over the tail of the previous chunk so
 * a fact that straddles the boundary is still retrievable in one piece.
 */
function packUnits(units: Span[], maxChars: number, overlapChars: number): Span[] {
  const spans: Span[] = [];
  let current: Span[] = [];
  let currentChars = 0;

  const flush = (): void => {
    const first = current[0];
    const last = current.at(-1);
    if (first && last) spans.push({ start: first.start, end: last.end });
  };

  for (const unit of units) {
    const unitChars = unit.end - unit.start;

    if (current.length > 0 && currentChars + unitChars > maxChars) {
      flush();
      current = trailingUnits(current, Math.min(overlapChars, maxChars - unitChars));
      currentChars = totalChars(current);
    }

    current.push(unit);
    currentChars += unitChars;
  }

  flush();
  return spans;
}

function totalChars(units: Span[]): number {
  return units.reduce((sum, unit) => sum + (unit.end - unit.start), 0);
}

function trailingUnits(units: Span[], budget: number): Span[] {
  const tail: Span[] = [];
  if (budget <= 0) return tail;

  // Never carry over the whole chunk, otherwise the next one could repeat it.
  const limit = Math.max(0, units.length - 1);
  let chars = 0;

  for (let i = units.length - 1; i >= 0 && tail.length < limit; i--) {
    const unit = units[i];
    if (!unit) break;

    const size = unit.end - unit.start;
    if (chars + size > budget) break;

    tail.unshift(unit);
    chars += size;
  }

  return tail;
}

/**
 * Inside a section: paragraphs first, sentences when a paragraph is too long,
 * arbitrary cuts only as a last resort, so a chunk rarely ends mid-thought.
 */
function unitSpans(text: string, section: Span, maxChars: number): Span[] {
  const units: Span[] = [];

  for (const paragraph of splitSpans(text, section, /\n[ \t]*\n\s*/g)) {
    if (paragraph.end - paragraph.start <= maxChars) {
      units.push(paragraph);
      continue;
    }

    for (const sentence of sentenceSpans(text, paragraph)) {
      if (sentence.end - sentence.start <= maxChars) {
        units.push(sentence);
        continue;
      }

      for (let start = sentence.start; start < sentence.end; start += maxChars) {
        units.push({ start, end: Math.min(start + maxChars, sentence.end) });
      }
    }
  }

  return units;
}

function sentenceSpans(text: string, span: Span): Span[] {
  const spans = splitSpans(text, span, /(?<=[.!?])\s+/g);
  return spans.length > 0 ? spans : [span];
}

function splitSpans(text: string, span: Span, separator: RegExp): Span[] {
  const slice = text.slice(span.start, span.end);
  const spans: Span[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  separator.lastIndex = 0;
  while ((match = separator.exec(slice)) !== null) {
    const piece = trimSpan(text, span.start + cursor, span.start + match.index);
    if (piece) spans.push(piece);
    cursor = match.index + match[0].length;
    if (match[0].length === 0) separator.lastIndex += 1;
  }

  const last = trimSpan(text, span.start + cursor, span.end);
  if (last) spans.push(last);

  return spans;
}

function trimSpan(text: string, start: number, end: number): Span | null {
  let from = start;
  let to = end;

  while (from < to && /\s/.test(text[from] ?? '')) from += 1;
  while (to > from && /\s/.test(text[to - 1] ?? '')) to -= 1;

  return to > from ? { start: from, end: to } : null;
}
