import test from 'node:test';
import assert from 'node:assert/strict';

import { chunkDocument } from '../src/chunk.js';

const paragraph = (n) => `Paragraph ${n}. ` + 'Lorem ipsum dolor sit amet. '.repeat(6);

const longDoc = {
  id: 'guia-simples-nacional',
  title: 'Guia do Simples Nacional',
  text: Array.from({ length: 8 }, (_, i) => paragraph(i + 1)).join('\n\n'),
};

const denseDoc = {
  id: 'faq-receita',
  title: 'FAQ',
  text: Array.from({ length: 12 }, (_, i) => `Sentence number ${i + 1} is here.`).join(' '),
};

test('a document with no content produces no chunks', () => {
  assert.deepEqual(chunkDocument({ id: 'empty', title: 'Empty', text: '   \n\n  ' }), []);
});

test('a short document produces a single chunk carrying its source', () => {
  const doc = { id: 'cnpj', title: 'CNPJ', text: '  Uma empresa tem situação cadastral.  ' };
  const [chunk] = chunkDocument(doc);

  assert.equal(chunkDocument(doc).length, 1);
  assert.equal(chunk.sourceId, 'cnpj');
  assert.equal(chunk.title, 'CNPJ');
  assert.equal(chunk.index, 0);
  assert.equal(chunk.text, 'Uma empresa tem situação cadastral.');
});

test('every chunk resolves back to the exact span of the original text', () => {
  for (const chunk of chunkDocument(longDoc, { maxChars: 400, overlapChars: 80 })) {
    assert.equal(chunk.text, longDoc.text.slice(chunk.start, chunk.end));
  }
});

test('chunks stay within the size limit', () => {
  for (const chunk of chunkDocument(longDoc, { maxChars: 400, overlapChars: 80 })) {
    assert.ok(chunk.text.length <= 400, `chunk ${chunk.index} has ${chunk.text.length} chars`);
  }
});

test('nothing but whitespace is dropped between consecutive chunks', () => {
  const chunks = chunkDocument(longDoc, { maxChars: 400, overlapChars: 80 });
  assert.ok(chunks.length > 1);

  for (let i = 1; i < chunks.length; i++) {
    const between = longDoc.text.slice(chunks[i - 1].end, chunks[i].start);
    assert.equal(between.trim(), '', `content lost between chunks ${i - 1} and ${i}`);
  }
});

test('a long paragraph is cut on sentence boundaries, with overlap', () => {
  const chunks = chunkDocument(denseDoc, { maxChars: 100, overlapChars: 50 });
  assert.ok(chunks.length > 1);

  for (const chunk of chunks) {
    assert.match(chunk.text, /^Sentence/);
    assert.match(chunk.text, /\.$/);
  }

  assert.ok(chunks[1].start < chunks[0].end, 'consecutive chunks should overlap');
});

test('chunks are indexed in reading order', () => {
  const chunks = chunkDocument(longDoc, { maxChars: 400, overlapChars: 80 });

  chunks.forEach((chunk, i) => assert.equal(chunk.index, i));
  for (let i = 1; i < chunks.length; i++) {
    assert.ok(chunks[i].start > chunks[i - 1].start);
  }
});

test('a document without text is rejected', () => {
  assert.throws(() => chunkDocument({ id: 'x', title: 'x' }), TypeError);
});

test('an overlap as large as the chunk is rejected', () => {
  assert.throws(() => chunkDocument(longDoc, { maxChars: 100, overlapChars: 100 }), RangeError);
});
