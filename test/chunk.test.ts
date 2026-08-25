import assert from 'node:assert/strict';
import test from 'node:test';

import { chunkDocument, countArticles, type SourceDocument } from '../src/chunk.ts';

const paragraph = (n: number): string =>
  `Paragraph ${n}. ` + 'Lorem ipsum dolor sit amet. '.repeat(6);

const longDoc: SourceDocument = {
  id: 'guia-simples-nacional',
  title: 'Guia do Simples Nacional',
  text: Array.from({ length: 8 }, (_, i) => paragraph(i + 1)).join('\n\n'),
};

const denseDoc: SourceDocument = {
  id: 'faq-receita',
  title: 'FAQ',
  text: Array.from({ length: 12 }, (_, i) => `Sentence number ${i + 1} is here.`).join(' '),
};

test('a document with no content produces no chunks', () => {
  assert.deepEqual(chunkDocument({ id: 'empty', title: 'Empty', text: '   \n\n  ' }), []);
});

test('a short document produces a single chunk carrying its source', () => {
  const doc: SourceDocument = {
    id: 'cnpj',
    title: 'CNPJ',
    text: '  Uma empresa tem situação cadastral.  ',
  };
  const chunks = chunkDocument(doc);

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.sourceId, 'cnpj');
  assert.equal(chunks[0]?.title, 'CNPJ');
  assert.equal(chunks[0]?.index, 0);
  assert.equal(chunks[0]?.text, 'Uma empresa tem situação cadastral.');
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
    const between = longDoc.text.slice(chunks[i - 1]!.end, chunks[i]!.start);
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

  assert.ok(chunks[1]!.start < chunks[0]!.end, 'consecutive chunks should overlap');
});

test('chunks are indexed in reading order', () => {
  const chunks = chunkDocument(longDoc, { maxChars: 400, overlapChars: 80 });

  chunks.forEach((chunk, i) => assert.equal(chunk.index, i));
  for (let i = 1; i < chunks.length; i++) {
    assert.ok(chunks[i]!.start > chunks[i - 1]!.start);
  }
});

test('a document without text is rejected', () => {
  assert.throws(
    () => chunkDocument({ id: 'x', title: 'x' } as unknown as SourceDocument),
    TypeError,
  );
});

test('an overlap as large as the chunk is rejected', () => {
  assert.throws(() => chunkDocument(longDoc, { maxChars: 100, overlapChars: 100 }), RangeError);
});

// --- quebra por artigo ---

const lawText = [
  'LEI COMPLEMENTAR Nº 123, DE 14 DE DEZEMBRO DE 2006',
  '',
  'Art. 1o Esta Lei Complementar estabelece normas gerais, nos termos do art. 146 da Constituição.',
  '',
  'Art. 2o O tratamento será gerido por um Comitê Gestor.',
  '',
  'Art. 3o-A. Aplica-se ao produtor rural o disposto no art. 3o desta Lei.',
  '',
  'Art. 12. Fica instituído o Regime Especial Unificado de Arrecadação de Tributos e Contribuições - Simples Nacional.',
  '',
  'Art. 13. O Simples Nacional implica o recolhimento mensal, mediante documento único de arrecadação.',
  '',
  'Art. 21-A. A inscrição no CADIN somente ocorrerá mediante notificação prévia com prazo para contestação.',
].join('\n');

const law: SourceDocument = { id: 'lei', title: 'Lei', text: lawText };

test('a law is split one chunk per article', () => {
  const chunks = chunkDocument(law);

  // seis artigos mais o preâmbulo
  assert.equal(chunks.length, 7);
  assert.match(chunks[0]?.text ?? '', /^LEI COMPLEMENTAR/);
  assert.match(chunks[1]?.text ?? '', /^Art\. 1o/);
  assert.match(chunks[4]?.text ?? '', /^Art\. 12\. Fica instituído/);
  assert.match(chunks[6]?.text ?? '', /^Art\. 21-A\./);
});

test('the article that answers a question is a chunk of its own, not a tail', () => {
  const definition = chunkDocument(law).find((chunk) => chunk.text.includes('Regime Especial Unificado'));

  assert.ok(definition);
  assert.match(definition.text, /^Art\. 12\./);
  // o que motivou a mudança: a definição não divide trecho com outro artigo
  assert.doesNotMatch(definition.text, /Art\. 13\./);
});

test('no chunk crosses an article boundary', () => {
  for (const chunk of chunkDocument(law)) {
    const markers = chunk.text.match(/^Art\.\s*\d+/gm) ?? [];
    assert.ok(markers.length <= 1, `chunk ${chunk.index} contém ${markers.length} artigos`);
  }
});

test('lowercase cross-references do not split anything', () => {
  const chunks = chunkDocument(law);
  const first = chunks.find((chunk) => chunk.text.startsWith('Art. 1o'));

  // "art. 146 da Constituição" está no meio do artigo 1o e não abre trecho novo
  assert.match(first?.text ?? '', /art\. 146 da Constituição/);
  assert.equal(countArticles(lawText), 6);
});

test('offsets still resolve to the original text in article mode', () => {
  for (const chunk of chunkDocument(law)) {
    assert.equal(chunk.text, lawText.slice(chunk.start, chunk.end));
  }
});

test('an article longer than the limit is split inside itself only', () => {
  const long = `Art. 18-A. ${'Parágrafo com texto de enchimento. '.repeat(40)}`;
  const doc: SourceDocument = { id: 'lei', title: 'Lei', text: `${lawText}\n\n${long}` };

  const chunks = chunkDocument(doc, { maxChars: 300, overlapChars: 60 });
  const fromLongArticle = chunks.filter((chunk) => chunk.start >= lawText.length);

  assert.ok(fromLongArticle.length > 1, 'o artigo longo deveria virar vários trechos');
  for (const chunk of fromLongArticle) {
    assert.ok(chunk.text.length <= 300);
    assert.doesNotMatch(chunk.text, /Art\. 21-A/);
  }
});

test('prose without articles is unaffected', () => {
  assert.equal(countArticles(longDoc.text), 0);

  const asAuto = chunkDocument(longDoc, { maxChars: 400, overlapChars: 80 });
  const asProse = chunkDocument(longDoc, { maxChars: 400, overlapChars: 80, strategy: 'prose' });

  assert.deepEqual(asAuto, asProse);
});

test('a text with too few article markers falls back to prose', () => {
  const mostlyProse: SourceDocument = {
    id: 'artigo-de-blog',
    title: 'Post',
    text: 'Um texto comum.\n\nArt. 1o citado de passagem aqui.\n\nSegue o texto normalmente.',
  };

  // 1 marcador < 5, então não usa modo artigo
  assert.deepEqual(
    chunkDocument(mostlyProse),
    chunkDocument(mostlyProse, { strategy: 'prose' }),
  );
});
