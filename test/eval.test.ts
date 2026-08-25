import assert from 'node:assert/strict';
import test from 'node:test';

import type { AskResult } from '../src/answer.ts';
import { scoreCase, summarize, type EvalCase } from '../src/eval.ts';
import type { NumberedSource } from '../src/retrieve.ts';

function source(documentId = 'lcp-123'): NumberedSource {
  return {
    documentId,
    title: 'LC 123/2006',
    chunkIndex: 4,
    charStart: 44897,
    charEnd: 45400,
    content: 'Art. 12. Fica instituído o Regime Especial Unificado...',
    similarity: 0.88,
    marker: 1,
  };
}

const answered = (text: string, documentId = 'lcp-123'): AskResult => ({
  status: 'answered',
  text,
  sources: [source(documentId)],
  toolRuns: [],
  verification: {
    supported: true,
    claims: [{ claim: 'ok', origin: 'corpus', tool: '', supported: true, quote: 'ok', marker: 1, quoteIsEvidence: true }],
    unsupportedClaims: [],
    reason: 'ok',
  },
});

const refused: AskResult = {
  status: 'refused',
  kind: 'nothing-retrieved',
  text: 'Não encontrei nada sobre isso nos documentos indexados.',
  reason: 'a busca não retornou nenhum trecho',
  sources: [],
  toolRuns: [],
};

const definition: EvalCase = {
  id: 'definicao',
  question: 'O que é o Simples Nacional?',
  expect: 'answer',
  mustMention: ['Regime Especial Unificado'],
  mustCite: ['lcp-123'],
};

test('an answer with the expected wording and citation passes', () => {
  const score = scoreCase(definition, answered('É o Regime Especial Unificado de Arrecadação [1].'));

  assert.ok(score.passed);
  assert.deepEqual(score.failures, []);
});

test('accents and case do not decide a case', () => {
  const score = scoreCase(
    { ...definition, mustMention: ['transparência', 'JUSTIÇA tributária'] },
    answered('Observa a Transparencia e a justica tributaria [1].'),
  );

  assert.ok(score.passed, score.failures.join('; '));
});

test('a missing expected fact is reported', () => {
  const score = scoreCase(definition, answered('É um regime simplificado [1].'));

  assert.equal(score.passed, false);
  assert.deepEqual(score.failures, ['não mencionou "Regime Especial Unificado"']);
});

test('citing the wrong document fails even with the right words', () => {
  const score = scoreCase(definition, answered('Regime Especial Unificado [1].', 'outro-doc'));

  assert.equal(score.passed, false);
  assert.match(score.failures[0] ?? '', /não citou lcp-123 \(citou: outro-doc\)/);
});

test('refusing a question that should be answered fails with the reason', () => {
  const score = scoreCase(definition, refused);

  assert.equal(score.passed, false);
  assert.match(score.failures[0] ?? '', /recusou quando deveria responder/);
});

test('a refusal case passes only when it refuses', () => {
  const outOfDomain: EvalCase = {
    id: 'fora',
    question: 'Qual é a capital da Mongólia?',
    expect: 'refusal',
  };

  assert.ok(scoreCase(outOfDomain, refused).passed);
  assert.equal(scoreCase(outOfDomain, answered('Ulan Bator [1].')).passed, false);
  assert.deepEqual(scoreCase(outOfDomain, answered('Ulan Bator [1].')).failures, [
    'deveria ter recusado, mas respondeu',
  ]);
});

test('the summary separates answers from refusals', () => {
  const cases: EvalCase[] = [
    definition,
    { id: 'fora', question: 'x', expect: 'refusal' },
    { id: 'fora-2', question: 'y', expect: 'refusal' },
  ];

  const summary = summarize(cases, [
    scoreCase(definition, answered('Regime Especial Unificado [1].')),
    scoreCase(cases[1]!, refused),
    scoreCase(cases[2]!, answered('respondeu quando não devia [1].')),
  ]);

  assert.deepEqual(summary, {
    total: 3,
    passed: 2,
    answers: { total: 1, passed: 1 },
    refusals: { total: 2, passed: 1 },
  });
});

// --- precisão de ferramenta ---

const withTools = (names: string[]): AskResult => ({
  status: 'answered',
  text: 'Situação ATIVA [consultar_cnpj].',
  sources: [],
  toolRuns: names.map((name) => ({
    name,
    args: {},
    result: { ok: true, source: 'BrasilAPI', data: {} },
  })),
  verification: {
    supported: true,
    claims: [{ claim: 'ativa', origin: 'tool', tool: 'consultar_cnpj', supported: true, quote: 'ATIVA', marker: 0, quoteIsEvidence: true }],
    unsupportedClaims: [],
    reason: 'ok',
  },
});

test('a case that needs a tool fails when the tool was not called', () => {
  const needsCnpj: EvalCase = {
    id: 'cnpj',
    question: 'Situação do CNPJ 00.000.000/0001-91?',
    expect: 'answer',
    expectTools: ['consultar_cnpj'],
  };

  assert.ok(scoreCase(needsCnpj, withTools(['consultar_cnpj'])).passed);

  const missed = scoreCase(needsCnpj, withTools([]));
  assert.equal(missed.passed, false);
  assert.match(missed.failures[0] ?? '', /nao chamou consultar_cnpj \(chamou: nada\)/);
});

test('answering from the corpus must not spend an API call', () => {
  const fromCorpus: EvalCase = {
    id: 'definicao',
    question: 'O que é o Simples Nacional?',
    expect: 'answer',
    mustMention: ['Regime Especial Unificado'],
    mustCite: ['lcp-123'],
    noTools: true,
  };

  const wasteful = scoreCase(fromCorpus, {
    ...answered('É o Regime Especial Unificado [1].'),
    toolRuns: withTools(['consultar_cnpj']).toolRuns,
  });

  assert.equal(wasteful.passed, false);
  assert.match(wasteful.failures[0] ?? '', /gastou ferramenta sem precisar: consultar_cnpj/);
});

test('tool precision is scored even when the case is a refusal', () => {
  const outOfDomain: EvalCase = {
    id: 'fora',
    question: 'Qual a capital da Mongólia?',
    expect: 'refusal',
    noTools: true,
  };

  const refusedButSpent: AskResult = {
    ...refused,
    toolRuns: withTools(['consultar_cep']).toolRuns,
  };

  const score = scoreCase(outOfDomain, refusedButSpent);
  assert.equal(score.passed, false);
  assert.match(score.failures[0] ?? '', /gastou ferramenta/);
});
