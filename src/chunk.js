/**
 * Splits a document into chunks that remember where they came from.
 *
 * Retrieval returns chunks and answers cite them, so a chunk that cannot point
 * back at its source is useless here: every chunk carries the character range
 * it occupies in the original text, which is what turns "the model said so"
 * into "here is the passage it read".
 *
 * Splitting follows the structure of the text — paragraphs first, sentences
 * only when a paragraph is too long, arbitrary cuts only as a last resort —
 * so a chunk rarely ends mid-thought.
 */

const DEFAULTS = { maxChars: 900, overlapChars: 150 };

export function chunkDocument(doc, options = {}) {
  const { maxChars, overlapChars } = { ...DEFAULTS, ...options };

  if (typeof doc?.text !== 'string') {
    throw new TypeError('doc.text must be a string');
  }
  if (maxChars <= 0) {
    throw new RangeError('maxChars must be greater than zero');
  }
  if (overlapChars < 0 || overlapChars >= maxChars) {
    throw new RangeError('overlapChars must be between zero and maxChars');
  }

  const units = splitIntoUnits(doc.text, maxChars);
  const chunks = [];
  let current = [];
  let currentChars = 0;

  const flush = () => {
    if (current.length === 0) return;
    const start = current[0].start;
    const end = current.at(-1).end;
    chunks.push({
      sourceId: doc.id ?? null,
      title: doc.title ?? null,
      index: chunks.length,
      start,
      end,
      text: doc.text.slice(start, end),
    });
  };

  for (const unit of units) {
    const unitChars = unit.end - unit.start;

    if (current.length > 0 && currentChars + unitChars > maxChars) {
      flush();
      // Carry over the tail of the previous chunk so a fact that straddles the
      // boundary is still retrievable in one piece.
      current = trailingUnits(current, Math.min(overlapChars, maxChars - unitChars));
      currentChars = totalChars(current);
    }

    current.push(unit);
    currentChars += unitChars;
  }

  flush();
  return chunks;
}

function totalChars(units) {
  return units.reduce((sum, unit) => sum + (unit.end - unit.start), 0);
}

function trailingUnits(units, budget) {
  const tail = [];
  if (budget <= 0) return tail;

  // Never carry over the whole chunk, otherwise the next one could repeat it.
  const limit = Math.max(0, units.length - 1);
  let chars = 0;

  for (let i = units.length - 1; i >= 0 && tail.length < limit; i--) {
    const size = units[i].end - units[i].start;
    if (chars + size > budget) break;
    tail.unshift(units[i]);
    chars += size;
  }

  return tail;
}

function splitIntoUnits(text, maxChars) {
  const units = [];

  for (const paragraph of paragraphSpans(text)) {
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

function paragraphSpans(text) {
  return splitSpans(text, { start: 0, end: text.length }, /\n[ \t]*\n\s*/g);
}

function sentenceSpans(text, span) {
  const spans = splitSpans(text, span, /(?<=[.!?])\s+/g);
  return spans.length > 0 ? spans : [span];
}

function splitSpans(text, span, separator) {
  const slice = text.slice(span.start, span.end);
  const spans = [];
  let cursor = 0;
  let match;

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

function trimSpan(text, start, end) {
  let from = start;
  let to = end;

  while (from < to && /\s/.test(text[from])) from += 1;
  while (to > from && /\s/.test(text[to - 1])) to -= 1;

  return to > from ? { start: from, end: to } : null;
}
