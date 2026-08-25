import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MIN_VERBATIM_WORDS,
  applyGates,
  longestVerbatimRun,
  quoteAppearsIn,
  settle,
  valuesAppearIn,
  type ClaimCheck,
  type Evidence,
} from '../src/verify.ts';

// O trecho real que a auditoria disse não conter a ressalva.
const ART_21 =
  '[1] LC 123/2006 (caracteres 135465–136294)\n' +
  'Art. 21. Os tributos devidos, apurados na forma dos arts. 18 a 20 desta Lei ' +
  'Complementar, deverão ser pagos: I - por meio de documento único de arrecadação, ' +
  'instituído pelo Comitê Gestor; II - (REVOGADO) III - enquanto não regulamentado ' +
  'pelo Comitê Gestor, até o último dia útil da primeira quinzena do mês subseqüente ' +
  'àquele a que se referir;';

// O que a BrasilAPI devolve de fato, reduzido aos campos que vão ao contexto.
const CNPJ_OUTPUT = JSON.stringify({
  ok: true,
  source: 'BrasilAPI',
  data: {
    cnpj: '00000000000191',
    razao_social: 'BANCO DO BRASIL SA',
    descricao_situacao_cadastral: 'ATIVA',
    opcao_pelo_simples: false,
    municipio: 'BRASILIA',
  },
});

function corpusOnly(context = ART_21): Evidence {
  return { context, toolOutputs: new Map() };
}

function withTool(name = 'consultar_cnpj', output = CNPJ_OUTPUT, ok = true): Evidence {
  return { context: ART_21, toolOutputs: new Map([[name, { output, ok }]]) };
}

function claim(overrides: Partial<ClaimCheck> = {}): ClaimCheck {
  return {
    claim: '',
    origin: 'corpus',
    tool: '',
    supported: true,
    quote: '',
    marker: 1,
    quoteIsEvidence: false,
    ...overrides,
  };
}

test('a verbatim run is measured in words, ignoring case and accents', () => {
  assert.equal(longestVerbatimRun('enquanto nao regulamentado pelo comite gestor', ART_21), 6);
  assert.equal(longestVerbatimRun('por meio de documento único de arrecadação', ART_21), 7);
  assert.equal(longestVerbatimRun('a alíquota é de quatro e meio por cento', ART_21), 1);
});

test('the false rejection that motivated the gates is overturned', () => {
  const [checked] = applyGates(
    [
      claim({
        claim:
          'o pagamento é até o último dia útil da primeira quinzena do mês subsequente, enquanto não regulamentado pelo Comitê Gestor',
        supported: false,
      }),
    ],
    corpusOnly(),
  );

  assert.equal(checked?.supported, true);
  assert.equal(checked?.override, 'rejection-overturned');
});

test('a rejection stands when the claim is not in the text', () => {
  const [checked] = applyGates(
    [claim({ claim: 'a alíquota aplicável é de 4,5% sobre a receita bruta', supported: false })],
    corpusOnly(),
  );

  assert.equal(checked?.supported, false);
  assert.equal(checked?.override, undefined);
});

test('an approval backed by a quote that is really there survives', () => {
  const [checked] = applyGates(
    [
      claim({
        claim: 'o recolhimento usa documento único',
        quote: 'por meio de documento único de arrecadação',
      }),
    ],
    corpusOnly(),
  );

  assert.equal(checked?.supported, true);
  assert.equal(checked?.override, undefined);
});

test('an approval whose quote was invented is dropped', () => {
  const [checked] = applyGates(
    [
      claim({
        claim: 'o prazo final é 31 de março de cada ano',
        quote: 'o prazo final de recolhimento é 31 de março',
      }),
    ],
    corpusOnly(),
  );

  assert.equal(checked?.supported, false);
  assert.equal(checked?.override, 'quote-rejected');
});

test('a claim that is itself verbatim survives a missing quote', () => {
  const [checked] = applyGates(
    [claim({ claim: 'os tributos deverão ser pagos por meio de documento único de arrecadação' })],
    corpusOnly(),
  );

  assert.equal(checked?.supported, true);
});

test('a quote too short to mean anything does not count as evidence', () => {
  assert.equal(quoteAppearsIn('Art. 21', ART_21), false);
  assert.equal(quoteAppearsIn('', ART_21), false);
  assert.equal(quoteAppearsIn('deverão ser pagos', ART_21), true);
});

test('the threshold is what separates quoting from coinciding', () => {
  const short = 'os tributos devidos apurados';
  assert.ok(longestVerbatimRun(short, ART_21) < MIN_VERBATIM_WORDS);

  const [checked] = applyGates([claim({ claim: short, supported: false })], corpusOnly());
  assert.equal(checked?.supported, false);
});

// --- evidência de ferramenta: o risco é transcrição, não paráfrase ---

test('a tool claim whose values are in the output survives', () => {
  const [checked] = applyGates(
    [
      claim({
        claim: 'a razão social é BANCO DO BRASIL SA e a situação cadastral é ATIVA',
        origin: 'tool',
        tool: 'consultar_cnpj',
      }),
    ],
    withTool(),
  );

  assert.equal(checked?.supported, true);
  assert.equal(checked?.override, undefined);
});

test('a tool claim with a number the API never returned is dropped', () => {
  const [checked] = applyGates(
    [
      claim({
        claim: 'a empresa está ativa desde 2005',
        origin: 'tool',
        tool: 'consultar_cnpj',
      }),
    ],
    withTool(),
  );

  assert.equal(checked?.supported, false);
  assert.equal(checked?.override, 'tool-value-missing');
});

test('a tool claim invented out of nothing is dropped when no tool ran', () => {
  const [checked] = applyGates(
    [claim({ claim: 'a empresa é optante do Simples', origin: 'tool', tool: 'consultar_cnpj' })],
    corpusOnly(),
  );

  assert.equal(checked?.supported, false);
  assert.equal(checked?.override, 'tool-value-missing');
});

test('a tool claim is checked against the tool that produced it', () => {
  const evidence: Evidence = {
    context: ART_21,
    toolOutputs: new Map([
      ['consultar_cnpj', { output: CNPJ_OUTPUT, ok: true }],
      [
        'calcular_enquadramento',
        { output: JSON.stringify({ ok: true, data: { limites: { mei: 81000 } } }), ok: true },
      ],
    ]),
  };

  const [company, limit] = applyGates(
    [
      claim({ claim: 'razão social BANCO DO BRASIL SA', origin: 'tool', tool: 'consultar_cnpj' }),
      claim({ claim: 'o limite do MEI é 81000', origin: 'tool', tool: 'calcular_enquadramento' }),
    ],
    evidence,
  );

  assert.equal(company?.supported, true);
  assert.equal(limit?.supported, true);
});

test('values are matched digit by digit, not by formatting', () => {
  const output = JSON.stringify({ data: { limites: { mei: 81000, microempresa: 360000 } } });

  assert.ok(valuesAppearIn('o limite do MEI é 81000 reais', output));
  assert.equal(valuesAppearIn('o limite do MEI é 82000 reais', output), false);
  // sem número, basta uma palavra real da afirmação aparecer
  assert.ok(valuesAppearIn('há um limite para microempresa', output));
});

test('one unsupported claim sinks the verdict and names itself', () => {
  const verification = settle(
    [
      claim({ claim: 'usa documento único' }),
      claim({ claim: 'a alíquota é de 4,5%', supported: false }),
    ],
    '',
  );

  assert.equal(verification.supported, false);
  assert.deepEqual(verification.unsupportedClaims, ['a alíquota é de 4,5%']);
  assert.match(verification.reason, /a alíquota é de 4,5%/);
});

test('an audit that listed nothing is not permission to answer', () => {
  const verification = settle([], 'tudo certo');

  assert.equal(verification.supported, false);
  assert.match(verification.reason, /não listou nenhuma afirmação/);
});

test('prose around a number does not have to match the JSON key', () => {
  const output = JSON.stringify({ data: { limites: { mei: 81000 } } });

  // "limite" no singular não existe no JSON, e a afirmação continua correta
  assert.ok(valuesAppearIn('o limite do MEI é 81000 reais', output));
});

test('a claim with no numbers still needs a word from the output', () => {
  assert.ok(valuesAppearIn('a situação cadastral está ATIVA', CNPJ_OUTPUT));
  assert.equal(valuesAppearIn('a empresa está BAIXADA por omissão', CNPJ_OUTPUT), false);
});

test('a formatted CNPJ in prose matches the unformatted one in JSON', () => {
  // O bug que reprovava resposta correta: 00.000.000/0001-91 virava 00, 000, 0001, 91
  assert.ok(valuesAppearIn('o CNPJ 00.000.000/0001-91 não é optante do Simples', CNPJ_OUTPUT));
  assert.equal(valuesAppearIn('o CNPJ 11.222.333/0001-44 está ativo', CNPJ_OUTPUT), false);
});

test('a value written in reais matches the plain number in the output', () => {
  const output = JSON.stringify({
    data: { receita_bruta_anual: 500000, limites: { microempresa: 360000 } },
  });

  assert.ok(valuesAppearIn('receita de R$ 500.000,00 acima do limite de R$ 360.000,00', output));
  assert.equal(valuesAppearIn('receita de R$ 700.000,00', output), false);
});

test('a date packed in JSON matches the same date written out in words', () => {
  const output = JSON.stringify({ data: { data_situacao_cadastral: '2005-11-03' } });

  assert.ok(valuesAppearIn('a data da situação cadastral é 03 de novembro de 2005', output));
  assert.equal(valuesAppearIn('a data da situação cadastral é 03 de novembro de 2011', output), false);
});

test('reporting that a tool failed is not checked by value', () => {
  const failure = JSON.stringify({
    args: { cep: '95700000' },
    ok: false,
    source: 'nenhum provedor',
    error: 'BrasilAPI: HTTP 404; ViaCEP: CEP não encontrado',
  });

  const [checked] = applyGates(
    [
      claim({
        claim: 'a consulta ao CEP 95700-000 falhou nos dois provedores',
        origin: 'tool',
        tool: 'consultar_cep',
      }),
    ],
    { context: ART_21, toolOutputs: new Map([['consultar_cep', { output: failure, ok: false }]]) },
  );

  assert.equal(checked?.supported, true, 'relatar a falha é o comportamento correto');
  assert.equal(checked?.override, undefined);
});

test('the claim the judge split down to "Não." keeps the judge verdict', () => {
  // O caso real: luna quebrou "Não. O CNPJ ... não é optante [consultar_cnpj]"
  // em dois claims, e "Não." não tem número nem palavra verificável.
  const [checked] = applyGates(
    [
      claim({
        claim: 'Não.',
        origin: 'tool',
        tool: 'consultar_cnpj',
        quote: '"opcao_pelo_simples":false',
      }),
    ],
    withTool(),
  );

  assert.equal(checked?.supported, true, 'nada para conferir não é conferência falhada');
  assert.equal(checked?.override, undefined);
});

test('wrong numbers sink a tool claim even when the quote is real', () => {
  const [checked] = applyGates(
    [
      claim({
        claim: 'a empresa está ativa desde 2019',
        origin: 'tool',
        tool: 'consultar_cnpj',
        // citação existe de verdade na saída, mas o ano não
        quote: '"descricao_situacao_cadastral":"ATIVA"',
      }),
    ],
    withTool(),
  );

  assert.equal(checked?.supported, false);
  assert.equal(checked?.override, 'tool-value-missing');
});

test('a paraphrase with no word overlap survives on a verified quote', () => {
  const [checked] = applyGates(
    [
      claim({
        claim: 'segue operando normalmente',
        origin: 'tool',
        tool: 'consultar_cnpj',
        quote: '"descricao_situacao_cadastral":"ATIVA"',
      }),
    ],
    withTool(),
  );

  assert.equal(checked?.supported, true, 'a citação verificada é o que sustenta a paráfrase');
});

test('a quote that skips inline annotations still counts as evidence', () => {
  // O caso real: o juiz citou o Art. 13 pulando "(Vide Lei Complementar...)".
  const chunkWithVide =
    'IV - Contribuição para o Financiamento da Seguridade Social - COFINS, observado o ' +
    'disposto no inciso XII do § 1o deste artigo; (Vide Lei Complementar nº 214, de 2025) ' +
    'Produção de efeitos V - Contribuição para o PIS/Pasep, observado o disposto no ' +
    'inciso XII do § 1o deste artigo;';

  const stitched =
    'IV - Contribuição para o Financiamento da Seguridade Social - COFINS, observado o ' +
    'disposto no inciso XII do § 1o deste artigo; V - Contribuição para o PIS/Pasep';

  assert.ok(quoteAppearsIn(stitched, chunkWithVide));
});

test('a fragmented quote with an invented stretch stays rejected', () => {
  const chunkWithVide =
    'IV - COFINS, observado o disposto no § 1o deste artigo; (Vide LC 214) ' +
    'V - Contribuição para o PIS/Pasep;';

  const tampered =
    'IV - COFINS, observado o disposto no § 1o deste artigo; com alíquota de sete por cento ' +
    'V - Contribuição para o PIS/Pasep;';

  assert.equal(quoteAppearsIn(tampered, chunkWithVide), false);
});

test('a single-word claim with a sub-floor quote keeps the judge verdict', () => {
  // O caso real: o juiz do luna listou "transparência" como claim próprio, com
  // a citação "da transparência" — real no trecho, mas curta demais para medir.
  const context = 'O Simples Nacional deve observar os princípios da simplicidade, da transparência e da justiça tributária.';

  const [checked] = applyGates(
    [claim({ claim: 'transparência', quote: 'da transparência' })],
    corpusOnly(context),
  );

  assert.equal(checked?.supported, true, 'incheckável não é reprovado');
  assert.equal(checked?.override, undefined);
});

test('a checkable claim with a missing quote is still demoted', () => {
  const [checked] = applyGates(
    [
      claim({
        claim: 'o prazo de entrega da declaração anual é o último dia de maio',
        quote: 'entrega até maio',
      }),
    ],
    corpusOnly(),
  );

  assert.equal(checked?.supported, false);
  assert.equal(checked?.override, 'quote-rejected');
});
