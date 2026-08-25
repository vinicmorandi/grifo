import assert from 'node:assert/strict';
import test from 'node:test';

import type { RetrievedChunk } from '../src/ports.ts';
import { citedMarkers, formatContext, numberSources } from '../src/retrieve.ts';

function chunk(overrides: Partial<RetrievedChunk> = {}): RetrievedChunk {
  return {
    documentId: 'guia',
    title: 'Guia do Simples Nacional',
    chunkIndex: 0,
    charStart: 0,
    charEnd: 42,
    content: 'O Simples Nacional unifica tributos.',
    similarity: 0.81,
    ...overrides,
  };
}

test('sources are numbered from one', () => {
  const sources = numberSources([chunk(), chunk({ chunkIndex: 1 })]);
  assert.deepEqual(
    sources.map((source) => source.marker),
    [1, 2],
  );
});

test('the context shows the marker, the title and the character range', () => {
  const context = formatContext(numberSources([chunk({ charStart: 120, charEnd: 540 })]));

  assert.match(context, /^\[1\] Guia do Simples Nacional \(caracteres 120–540\)/);
  assert.match(context, /O Simples Nacional unifica tributos\./);
});

test('citations are read back from the answer', () => {
  assert.deepEqual(citedMarkers('Unifica tributos [1]. O prazo é mensal [2].'), [1, 2]);
  assert.deepEqual(citedMarkers('Vale para ME e EPP [1, 3].'), [1, 3]);
  assert.deepEqual(citedMarkers('Dois seguidos [2][1].'), [1, 2]);
});

test('an answer without citations reports none', () => {
  assert.deepEqual(citedMarkers('O Simples Nacional unifica tributos.'), []);
});

test('markers that were never offered are ignored', () => {
  assert.deepEqual(citedMarkers('Inventou uma fonte [7].', [1, 2]), []);
  assert.deepEqual(citedMarkers('Uma boa [2] e uma inventada [9].', [1, 2]), [2]);
});
