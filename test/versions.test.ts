import assert from 'node:assert/strict';
import test from 'node:test';

import type { Chunk } from '../src/chunk.ts';
import { articleLabel, countSuperseded, markSupersededVersions } from '../src/versions.ts';

function chunk(text: string, index = 0): Chunk {
  return { sourceId: 'lcp-123', title: 'LC 123', index, start: index * 100, end: index * 100 + text.length, text };
}

test('the article label is read from the opening of the chunk', () => {
  assert.equal(articleLabel('Art. 12. Fica instituído o Regime...'), 'Art. 12');
  assert.equal(articleLabel('Art. 3º Para os efeitos desta Lei...'), 'Art. 3');
  assert.equal(articleLabel('Art. 1o Esta Lei Complementar...'), 'Art. 1');
  assert.equal(articleLabel('Art. 21-A. A inscrição no CADIN...'), 'Art. 21-A');
  assert.equal(articleLabel('Art. 3o-B. Os dispositivos desta...'), 'Art. 3-B');
});

test('an article and its suffixed sibling are different articles', () => {
  // colapsar os dois foi o erro que inflou a primeira medição do corpus
  assert.notEqual(articleLabel('Art. 3º Para os efeitos...'), articleLabel('Art. 3o-A. Aplica-se...'));
});

test('continuation text and cross-references have no label', () => {
  assert.equal(articleLabel('§ 2º O Comitê Gestor disciplinará...'), null);
  assert.equal(articleLabel('nos termos do art. 966 do Código Civil'), null);
  assert.equal(articleLabel('II - no caso da empresa de pequeno porte...'), null);
});

test('the last version of an article wins and the earlier ones are flagged', () => {
  const versioned = markSupersededVersions([
    chunk('Art. 19. ... Anexos I a V desta Lei.', 0),
    chunk('Art. 19. ... Anexos I a VI desta Lei. (Redação dada pela LC nº 147, de 2014)', 1),
    chunk('Art. 19. ... Anexos I a V desta Lei. (Redação dada pela LC nº 155, de 2016)', 2),
  ]);

  assert.deepEqual(
    versioned.map((c) => c.superseded),
    [true, true, false],
  );
  assert.equal(countSuperseded(versioned), 2);
  assert.ok(versioned.every((c) => c.articleLabel === 'Art. 19'));
});

test('a single version of an article is never flagged', () => {
  const versioned = markSupersededVersions([
    chunk('Art. 12. Fica instituído o Regime Especial Unificado.', 0),
    chunk('Art. 13. O Simples Nacional implica recolhimento mensal.', 1),
  ]);

  assert.deepEqual(
    versioned.map((c) => c.superseded),
    [false, false],
  );
});

test('the continuation of a superseded version is superseded with it', () => {
  const versioned = markSupersededVersions([
    chunk('Art. 18. Redação antiga do caput.', 0),
    chunk('§ 1º Parágrafo que pertence à redação antiga.', 1),
    chunk('Art. 18. Redação nova do caput.', 2),
    chunk('§ 1º Parágrafo que pertence à redação nova.', 3),
  ]);

  assert.deepEqual(
    versioned.map((c) => c.superseded),
    [true, true, false, false],
  );
  assert.equal(versioned[1]?.articleLabel, 'Art. 18');
});

test('a preamble before the first article is never superseded', () => {
  const versioned = markSupersededVersions([
    chunk('LEI COMPLEMENTAR Nº 123, DE 14 DE DEZEMBRO DE 2006', 0),
    chunk('Mensagem de veto. Vigência.', 1),
    chunk('Art. 1o Esta Lei Complementar...', 2),
  ]);

  assert.deepEqual(
    versioned.map((c) => c.superseded),
    [false, false, false],
  );
  assert.equal(versioned[0]?.articleLabel, null);
});
