import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SIMPLES_LIMITS,
  calcularEnquadramento,
  consultarCep,
  consultarCnpj,
  findTool,
  isValidCnpj,
  onlyDigits,
} from '../src/tools.ts';

const BANCO_DO_BRASIL = '00.000.000/0001-91';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Records every URL asked for, so a fallback can be proven to have happened. */
function fakeFetch(handlers: Array<(url: string) => Response | null>) {
  const calls: string[] = [];

  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);

    for (const handler of handlers) {
      const response = handler(url);
      if (response) return response;
    }

    throw new Error('sem handler para ' + url);
  }) as unknown as typeof fetch;

  return { impl, calls };
}

test('digits are extracted from punctuation', () => {
  assert.equal(onlyDigits(BANCO_DO_BRASIL), '00000000000191');
  assert.equal(onlyDigits('95700-000'), '95700000');
  assert.equal(onlyDigits(null), '');
});

test('check digits separate a real CNPJ from a plausible one', () => {
  assert.ok(isValidCnpj(BANCO_DO_BRASIL));
  assert.ok(isValidCnpj('00000000000191'));

  assert.equal(isValidCnpj('00000000000192'), false, 'dígito verificador errado');
  assert.equal(isValidCnpj('11111111111111'), false, 'todos iguais');
  assert.equal(isValidCnpj('123'), false, 'curto demais');
  assert.equal(isValidCnpj(undefined), false);
});

test('an invalid CNPJ never becomes an HTTP request', async () => {
  const { impl, calls } = fakeFetch([]);
  const result = await consultarCnpj.run({ cnpj: '00000000000192' }, impl);

  assert.equal(result.ok, false);
  assert.equal(result.source, 'validação local');
  assert.match(result.error ?? '', /CNPJ inválido/);
  assert.deepEqual(calls, [], 'não deveria ter chamado a rede');
});

test('a company lookup keeps only the fields worth carrying', async () => {
  const { impl } = fakeFetch([
    (url) =>
      url.includes('brasilapi')
        ? jsonResponse({
            cnpj: '00000000000191',
            razao_social: 'BANCO DO BRASIL SA',
            descricao_situacao_cadastral: 'ATIVA',
            opcao_pelo_simples: false,
            cnae_fiscal_descricao: 'Bancos múltiplos, com carteira comercial',
            // um dos 35 campos que não interessam ao contexto do modelo
            qsa: [{ nome_socio: 'IRRELEVANTE' }],
          })
        : null,
  ]);

  const result = await consultarCnpj.run({ cnpj: BANCO_DO_BRASIL }, impl);

  assert.equal(result.ok, true);
  assert.equal(result.source, 'BrasilAPI');
  assert.equal(result.data?.razao_social, 'BANCO DO BRASIL SA');
  assert.equal(result.data?.opcao_pelo_simples, false);
  assert.ok(!('qsa' in (result.data ?? {})), 'o payload cru não deveria vazar para o contexto');
});

test('the second provider is tried when the first one fails', async () => {
  const { impl, calls } = fakeFetch([
    (url) => (url.includes('brasilapi') ? jsonResponse({ message: 'forbidden' }, 403) : null),
    (url) =>
      url.includes('minhareceita')
        ? jsonResponse({ razao_social: 'BANCO DO BRASIL SA', descricao_situacao_cadastral: 'ATIVA' })
        : null,
  ]);

  const result = await consultarCnpj.run({ cnpj: BANCO_DO_BRASIL }, impl);

  assert.equal(result.ok, true);
  assert.equal(result.source, 'minhareceita.org');
  assert.equal(calls.length, 2);
});

test('a company that does not exist is reported without trying the fallback', async () => {
  const { impl, calls } = fakeFetch([
    (url) => (url.includes('brasilapi') ? jsonResponse({ message: 'não encontrado' }, 404) : null),
  ]);

  const result = await consultarCnpj.run({ cnpj: BANCO_DO_BRASIL }, impl);

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /não encontrado/);
  assert.equal(calls.length, 1, '404 é resposta, não falha de provedor');
});

test('every provider failing is reported with what each one said', async () => {
  const { impl } = fakeFetch([
    (url) => (url.includes('brasilapi') ? jsonResponse({}, 403) : null),
    (url) => (url.includes('minhareceita') ? jsonResponse({}, 500) : null),
  ]);

  const result = await consultarCnpj.run({ cnpj: BANCO_DO_BRASIL }, impl);

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /BrasilAPI: HTTP 403/);
  assert.match(result.error ?? '', /minhareceita.org: HTTP 500/);
});

test('the CEP tool falls back to ViaCEP when BrasilAPI is down', async () => {
  const { impl, calls } = fakeFetch([
    (url) =>
      url.includes('brasilapi')
        ? jsonResponse({ message: 'Todos os serviços de CEP retornaram erro.' }, 404)
        : null,
    (url) =>
      url.includes('viacep')
        ? jsonResponse({
            logradouro: 'Rua Marechal Floriano',
            bairro: 'Centro',
            localidade: 'Bento Gonçalves',
            uf: 'RS',
          })
        : null,
  ]);

  const result = await consultarCep.run({ cep: '95700-000' }, impl);

  assert.equal(result.ok, true);
  assert.equal(result.source, 'ViaCEP');
  assert.equal(result.data?.cidade, 'Bento Gonçalves');
  assert.equal(calls.length, 2);
});

test('a CEP nobody knows comes back as a failure, not as empty data', async () => {
  const { impl } = fakeFetch([
    (url) => (url.includes('brasilapi') ? jsonResponse({ message: 'erro' }, 404) : null),
    (url) => (url.includes('viacep') ? jsonResponse({ erro: 'true' }) : null),
  ]);

  const result = await consultarCep.run({ cep: '99999999' }, impl);

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /CEP não encontrado/);
});

test('the calculator classifies by the ceilings in the corpus', async () => {
  const cases: Array<[number, string, boolean]> = [
    [50_000, 'microempresa', true],
    [SIMPLES_LIMITS.mei, 'microempresa', true],
    [SIMPLES_LIMITS.mei + 1, 'microempresa', false],
    [SIMPLES_LIMITS.microempresa, 'microempresa', false],
    [SIMPLES_LIMITS.microempresa + 1, 'empresa de pequeno porte', false],
    [SIMPLES_LIMITS.empresaPequenoPorte, 'empresa de pequeno porte', false],
    [SIMPLES_LIMITS.empresaPequenoPorte + 1, 'acima do limite do Simples Nacional', false],
  ];

  for (const [receita, esperado, cabeNoMei] of cases) {
    const result = await calcularEnquadramento.run({ receita_bruta_anual: receita });

    assert.equal(result.ok, true);
    assert.equal(result.data?.enquadramento_por_receita, esperado, 'receita ' + receita);
    assert.equal(result.data?.cabe_no_limite_do_mei, cabeNoMei, 'MEI para ' + receita);
  }
});

test('the calculator says out loud that revenue alone does not make a MEI', async () => {
  const result = await calcularEnquadramento.run({ receita_bruta_anual: 70_000 });

  assert.match(String(result.data?.observacao), /requisitos não financeiros/);
  assert.match(String(result.data?.base_legal), /art\. 18-A/);
  assert.equal(result.source, 'cálculo local');
});

test('the calculator rejects nonsense instead of guessing', async () => {
  for (const value of [-1, Number.NaN, 'muito dinheiro']) {
    const result = await calcularEnquadramento.run({ receita_bruta_anual: value });
    assert.equal(result.ok, false, String(value));
    assert.match(result.error ?? '', /inválida/);
  }
});

test('tools are addressable by the name the model uses', () => {
  assert.equal(findTool('consultar_cnpj')?.name, 'consultar_cnpj');
  assert.equal(findTool('calcular_enquadramento')?.name, 'calcular_enquadramento');
  assert.equal(findTool('formatar_planilha'), undefined);
});
