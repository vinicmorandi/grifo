import assert from 'node:assert/strict';
import test from 'node:test';

import { ask } from '../src/answer.ts';
import type { ChatModel, ChatTurn, Embedder, RetrievedChunk } from '../src/ports.ts';
import { calcularEnquadramento, type ToolDefinition } from '../src/tools.ts';
import type { ClaimCheck, Verification } from '../src/verify.ts';

const embedder: Embedder = {
  embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3]),
};

function chunk(overrides: Partial<RetrievedChunk> = {}): RetrievedChunk {
  return {
    documentId: 'lcp-123',
    title: 'LC 123/2006',
    chunkIndex: 0,
    charStart: 0,
    charEnd: 70,
    content: 'O Simples Nacional unifica tributos federais, estaduais e municipais.',
    similarity: 0.83,
    ...overrides,
  };
}

function claim(overrides: Partial<ClaimCheck> = {}): ClaimCheck {
  return {
    claim: 'O Simples Nacional unifica tributos',
    origin: 'corpus',
    tool: '',
    supported: true,
    quote: 'O Simples Nacional unifica tributos federais',
    marker: 1,
    quoteIsEvidence: true,
    ...overrides,
  };
}

function verification(overrides: Partial<Verification> = {}): Verification {
  return { supported: true, claims: [claim()], unsupportedClaims: [], reason: 'ok', ...overrides };
}

/**
 * A fake model driven by a script of turns, so a whole tool-calling round trip
 * can be exercised without the network.
 */
function fakeChat(turns: ChatTurn[], audit: Verification = verification()) {
  const calls = { converse: 0, json: 0 };

  const chat: ChatModel = {
    answer: async () => {
      throw new Error('ask() deveria passar pelo loop de agente');
    },
    json: async <T>() => {
      calls.json += 1;
      return audit as T;
    },
    converse: async () => {
      const turn = turns[Math.min(calls.converse, turns.length - 1)];
      calls.converse += 1;
      return turn ?? { text: '', toolCalls: [] };
    },
  };

  return { chat, calls };
}

const says = (text: string): ChatTurn => ({ text, toolCalls: [] });

test('a cited answer confirmed by the audit is returned', async () => {
  const { chat, calls } = fakeChat([says('O Simples unifica tributos [1].')]);

  const result = await ask('O que é o Simples Nacional?', {
    embedder,
    chat,
    search: async () => [chunk()],
  });

  assert.equal(result.status, 'answered');
  assert.equal(result.text, 'O Simples unifica tributos [1].');
  assert.deepEqual(
    result.sources.map((source) => source.marker),
    [1],
  );
  assert.equal(calls.json, 1, 'a auditoria roda antes de responder');
  assert.deepEqual(result.toolRuns, []);
});

test('an answer the audit rejects becomes a refusal that says so', async () => {
  const { chat } = fakeChat(
    [says('A alíquota é de 4,5% [1].')],
    verification({
      supported: false,
      claims: [claim({ claim: 'A alíquota é de 4,5%', supported: false, quote: '' })],
      unsupportedClaims: ['A alíquota é de 4,5%'],
      reason: 'o trecho não menciona alíquota',
    }),
  );

  const result = await ask('Qual a alíquota?', { embedder, chat, search: async () => [chunk()] });

  assert.equal(result.status, 'refused');
  assert.equal(result.status === 'refused' && result.kind, 'audit-rejected');
  assert.match(result.text, /Encontrei evidências relacionadas/);
  assert.match(result.text, /o trecho não menciona alíquota/);
  assert.equal(result.status === 'refused' && result.draft, 'A alíquota é de 4,5% [1].');
});

test('an answer that attributes nothing is refused without paying for the audit', async () => {
  const { chat, calls } = fakeChat([says('O Simples Nacional unifica tributos.')]);

  const result = await ask('O que é o Simples Nacional?', {
    embedder,
    chat,
    search: async () => [chunk()],
  });

  assert.equal(result.status, 'refused');
  assert.equal(result.status === 'refused' && result.kind, 'answer-not-cited');
  assert.equal(calls.json, 0, 'sem atribuição, não vale gastar a auditoria');
});

test('a question with no matching chunk never reaches the model', async () => {
  const { chat, calls } = fakeChat([says('irrelevante')]);

  const result = await ask('Qual a capital da Mongólia?', {
    embedder,
    chat,
    search: async () => [],
  });

  assert.equal(result.status, 'refused');
  assert.equal(result.status === 'refused' && result.kind, 'nothing-retrieved');
  assert.equal(calls.converse, 0);
});

// --- ferramentas ---

test('a tool the model asks for runs, and its result comes back with the answer', async () => {
  const { chat, calls } = fakeChat(
    [
      {
        text: '',
        toolCalls: [
          { id: 'call_1', name: 'calcular_enquadramento', args: { receita_bruta_anual: 500_000 } },
        ],
      },
      says('Pela receita informada, é empresa de pequeno porte [calcular_enquadramento].'),
    ],
    verification({
      claims: [
        claim({
          claim: 'é empresa de pequeno porte',
          origin: 'tool',
          tool: 'calcular_enquadramento',
          quote: 'empresa de pequeno porte',
        }),
      ],
    }),
  );

  const result = await ask('Uma empresa com receita de 500 mil se enquadra como o quê?', {
    embedder,
    chat,
    search: async () => [chunk()],
    tools: [calcularEnquadramento],
  });

  assert.equal(result.status, 'answered');
  assert.equal(calls.converse, 2, 'uma volta para a ferramenta, outra para a resposta');
  assert.equal(result.toolRuns.length, 1);
  assert.equal(result.toolRuns[0]?.name, 'calcular_enquadramento');
  assert.equal(
    result.toolRuns[0]?.result.data?.enquadramento_por_receita,
    'empresa de pequeno porte',
  );
});

test('naming the tool in brackets counts as attribution', async () => {
  const { chat } = fakeChat(
    [
      {
        text: '',
        toolCalls: [
          { id: 'call_1', name: 'calcular_enquadramento', args: { receita_bruta_anual: 90_000 } },
        ],
      },
      // nenhuma citação [n] de trecho, só a ferramenta
      says('Cabe como microempresa [calcular_enquadramento].'),
    ],
    verification({
      claims: [
        claim({
          claim: 'cabe como microempresa',
          origin: 'tool',
          tool: 'calcular_enquadramento',
          quote: 'microempresa',
        }),
      ],
    }),
  );

  const result = await ask('E com 90 mil?', {
    embedder,
    chat,
    search: async () => [chunk()],
    tools: [calcularEnquadramento],
  });

  assert.equal(result.status, 'answered');
  assert.deepEqual(result.sources, [], 'nenhum trecho citado, e isso é aceitável');
});

test('a tool that fails does not kill the answer, it becomes something to report', async () => {
  const brokenTool: ToolDefinition = {
    name: 'consultar_cnpj',
    description: 'consulta CNPJ',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      throw new Error('ECONNRESET');
    },
  };

  const { chat } = fakeChat(
    [
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'consultar_cnpj', args: { cnpj: '00000000000191' } }],
      },
      says('A consulta ao CNPJ falhou (ECONNRESET), então não sei a situação [consultar_cnpj].'),
    ],
    verification({
      claims: [
        claim({
          claim: 'a consulta falhou com ECONNRESET',
          origin: 'tool',
          tool: 'consultar_cnpj',
          quote: 'ECONNRESET',
        }),
      ],
    }),
  );

  const result = await ask('Situação do CNPJ 00.000.000/0001-91?', {
    embedder,
    chat,
    search: async () => [chunk()],
    tools: [brokenTool],
  });

  assert.equal(result.status, 'answered');
  assert.equal(result.toolRuns[0]?.result.ok, false);
  assert.match(String(result.toolRuns[0]?.result.error), /ECONNRESET/);
});

test('a model that only ever asks for tools is cut off by the iteration limit', async () => {
  const forever: ChatTurn = {
    text: '',
    toolCalls: [{ id: 'c', name: 'calcular_enquadramento', args: { receita_bruta_anual: 1 } }],
  };
  const { chat, calls } = fakeChat([forever]);

  const result = await ask(
    'pergunta',
    { embedder, chat, search: async () => [chunk()], tools: [calcularEnquadramento] },
    { maxIterations: 3 },
  );

  assert.equal(result.status, 'refused');
  assert.equal(result.status === 'refused' && result.kind, 'loop-exhausted');
  assert.equal(calls.converse, 3);
  assert.equal(result.toolRuns.length, 3, 'as chamadas feitas ficam registradas');
});

test('the search receives the requested number of chunks', async () => {
  const { chat } = fakeChat([says('Resposta [1].')]);
  let requested = 0;

  await ask(
    'pergunta',
    {
      embedder,
      chat,
      search: async (_embedding, limit) => {
        requested = limit;
        return [chunk()];
      },
    },
    { topK: 3 },
  );

  assert.equal(requested, 3);
});

test('a tool that ran is attribution even when the model forgets the brackets', async () => {
  const { chat } = fakeChat(
    [
      {
        text: '',
        toolCalls: [
          { id: 'c1', name: 'calcular_enquadramento', args: { receita_bruta_anual: 500_000 } },
        ],
      },
      // sem [calcular_enquadramento] no texto, como o modelo real fez
      says('A empresa se enquadra como empresa de pequeno porte.'),
    ],
    verification({
      claims: [
        claim({
          claim: 'se enquadra como empresa de pequeno porte',
          origin: 'tool',
          tool: 'calcular_enquadramento',
          quote: 'empresa de pequeno porte',
        }),
      ],
    }),
  );

  const result = await ask('Com 500 mil de receita?', {
    embedder,
    chat,
    search: async () => [chunk()],
    tools: [calcularEnquadramento],
  });

  assert.equal(result.status, 'answered', 'a chamada registrada já é a atribuição');
});

test('no attribution and no tool call is still a refusal', async () => {
  const { chat } = fakeChat([says('O Simples Nacional unifica tributos.')]);

  const result = await ask('O que é?', {
    embedder,
    chat,
    search: async () => [chunk()],
    tools: [calcularEnquadramento],
  });

  assert.equal(result.status, 'refused');
  assert.equal(result.status === 'refused' && result.kind, 'answer-not-cited');
});
