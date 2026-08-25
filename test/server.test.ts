import assert from 'node:assert/strict';
import test from 'node:test';
import type { AddressInfo } from 'node:net';

import type { AskOptions, AskResult } from '../src/answer.ts';
import { ConversationStore, formatHistory } from '../src/conversations.ts';
import { createGrifoServer, serializeResult, type AskFn } from '../src/server.ts';

const answered: AskResult = {
  status: 'answered',
  text: 'O Simples Nacional unifica tributos [1].',
  sources: [
    {
      documentId: 'lcp-123',
      title: 'LC 123/2006',
      chunkIndex: 4,
      charStart: 44897,
      charEnd: 45580,
      content: 'Art. 12. Fica instituído o Regime Especial Unificado...',
      similarity: 0.6578,
      marker: 1,
    },
  ],
  toolRuns: [],
  verification: {
    supported: true,
    claims: [
      {
        claim: 'unifica tributos',
        origin: 'corpus',
        tool: '',
        supported: true,
        quote: 'Regime Especial Unificado',
        marker: 1, quoteIsEvidence: true,
      },
    ],
    unsupportedClaims: [],
    reason: 'ok',
  },
};

/** Starts the server on an ephemeral port and returns its base URL. */
async function start(ask: AskFn, store?: ConversationStore) {
  const server = createGrifoServer({ ask, store, page: async () => '<!doctype html><h1>grifo</h1>' });

  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  return {
    base: 'http://127.0.0.1:' + port,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Reads an SSE body into the list of events it carried. */
async function readEvents(response: Response): Promise<Array<Record<string, unknown>>> {
  const body = await response.text();

  return body
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as Record<string, unknown>);
}

test('the page is served at the root', async () => {
  const server = await start(async () => answered);

  try {
    const response = await fetch(server.base + '/');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await response.text(), /grifo/);
  } finally {
    await server.stop();
  }
});

test('an unknown route says which route was asked for', async () => {
  const server = await start(async () => answered);

  try {
    const response = await fetch(server.base + '/nao-existe');
    assert.equal(response.status, 404);
    assert.match(JSON.stringify(await response.json()), /GET \/nao-existe/);
  } finally {
    await server.stop();
  }
});

test('asking streams the trace and then the result', async () => {
  const ask: AskFn = async (question, options: AskOptions) => {
    options.onTrace?.({ type: 'step', label: 'buscando trechos no corpus' });
    options.onTrace?.({
      type: 'tool',
      name: 'consultar_cnpj',
      args: { cnpj: '00000000000191' },
      ok: true,
      source: 'BrasilAPI',
    });
    options.onTrace?.({ type: 'step', label: 'auditando' });
    return answered;
  };

  const server = await start(ask);

  try {
    const response = await fetch(server.base + '/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'O que é o Simples Nacional?' }),
    });

    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);

    const events = await readEvents(response);
    assert.deepEqual(
      events.map((event) => event.type),
      ['conversation', 'step', 'tool', 'step', 'result'],
    );

    const result = events.at(-1)?.result as Record<string, unknown>;
    assert.equal(result.status, 'answered');
    assert.equal(result.text, answered.text);
  } finally {
    await server.stop();
  }
});

test('an empty question is refused before the pipeline runs', async () => {
  let called = 0;
  const server = await start(async () => {
    called += 1;
    return answered;
  });

  try {
    for (const body of ['{"question":"   "}', '{}', '{"question":123}']) {
      const response = await fetch(server.base + '/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });

      assert.equal(response.status, 400, body);
    }

    assert.equal(called, 0);
  } finally {
    await server.stop();
  }
});

test('history from earlier turns reaches the pipeline, and never as evidence', async () => {
  const seen: string[] = [];

  const ask: AskFn = async (question, options) => {
    seen.push(options.history ?? '');
    return { ...answered, text: 'Resposta para: ' + question };
  };

  const server = await start(ask);

  try {
    const first = await fetch(server.base + '/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'Situação do CNPJ 00.000.000/0001-91?' }),
    });

    const conversationId = (await readEvents(first))[0]?.id as string;
    assert.ok(conversationId);

    const second = await fetch(server.base + '/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'E ela é optante?', conversationId }),
    });

    await readEvents(second);

    assert.equal(seen[0], '', 'o primeiro turno não tem histórico');
    assert.match(seen[1] ?? '', /Situação do CNPJ/);
    assert.match(seen[1] ?? '', /Resposta para/);
  } finally {
    await server.stop();
  }
});

test('a conversation that expired is reported instead of silently starting over', async () => {
  let clock = 1_000;
  const store = new ConversationStore({ ttlMs: 100, now: () => clock });
  const server = await start(async () => answered, store);

  try {
    const created = await fetch(server.base + '/conversations', { method: 'POST' });
    const { id } = (await created.json()) as { id: string };

    clock += 5_000;

    const response = await fetch(server.base + '/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'e agora?', conversationId: id }),
    });

    assert.equal(response.status, 409);
    assert.equal(((await response.json()) as { expired: boolean }).expired, true);
  } finally {
    await server.stop();
  }
});

test('a pipeline failure becomes an error event, not a dead stream', async () => {
  const server = await start(async () => {
    throw new Error('o banco caiu');
  });

  try {
    const response = await fetch(server.base + '/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'pergunta' }),
    });

    const events = await readEvents(response);
    assert.equal(events.at(-1)?.type, 'error');
    assert.match(String(events.at(-1)?.message), /o banco caiu/);
  } finally {
    await server.stop();
  }
});

test('the serialized result carries the evidence the page needs', () => {
  const payload = serializeResult(answered);

  assert.equal(payload.status, 'answered');
  assert.deepEqual((payload.sources as Array<Record<string, unknown>>)[0]?.marker, 1);
  assert.match(String((payload.sources as Array<Record<string, unknown>>)[0]?.content), /Art\. 12/);
  assert.equal((payload.audit as Record<string, unknown>).supported, true);
});

test('a refusal carries its kind and the draft that was thrown out', () => {
  const payload = serializeResult({
    status: 'refused',
    kind: 'audit-rejected',
    text: 'não sustentei',
    reason: 'o trecho não menciona alíquota',
    sources: [],
    toolRuns: [],
    draft: 'A alíquota é de 4,5% [1].',
  });

  assert.equal(payload.kind, 'audit-rejected');
  assert.equal(payload.draft, 'A alíquota é de 4,5% [1].');
});

// --- store ---

test('a conversation keeps only the most recent turns', () => {
  const store = new ConversationStore({ maxTurns: 2 });
  const { id } = store.create();

  for (const n of [1, 2, 3]) {
    store.append(id, { question: 'pergunta ' + n, answer: 'resposta ' + n });
  }

  const turns = store.get(id)?.turns ?? [];
  assert.deepEqual(
    turns.map((turn) => turn.question),
    ['pergunta 2', 'pergunta 3'],
  );
});

test('an idle conversation is forgotten, an active one is not', () => {
  let clock = 0;
  const store = new ConversationStore({ ttlMs: 1_000, now: () => clock });

  const idle = store.create().id;
  const active = store.create().id;

  clock = 900;
  store.get(active);

  clock = 1_500;
  assert.equal(store.get(idle), null, 'passou o TTL sem uso');
  assert.ok(store.get(active), 'foi usada dentro da janela');
});

test('history is rendered with answers trimmed', () => {
  const store = new ConversationStore();
  const { id } = store.create();
  store.append(id, { question: 'pergunta', answer: 'x'.repeat(500) });

  const history = formatHistory(store.get(id)?.turns ?? [], 100);

  assert.match(history, /^Pergunta: pergunta/);
  assert.ok(history.includes('…'), 'resposta longa é cortada');
  assert.ok(history.length < 200);
});

test('no history renders as nothing at all', () => {
  assert.equal(formatHistory([]), '');
});

test('the page is told whether a quote is really evidence', () => {
  const payload = serializeResult({
    ...answered,
    verification: {
      supported: true,
      claims: [
        {
          claim: 'a situação é ATIVA',
          origin: 'tool',
          tool: 'consultar_cnpj',
          supported: true,
          // o que o auditor faz de fato em afirmação de ferramenta: repete a resposta
          quote: 'A situação cadastral do CNPJ é ATIVA.',
          marker: 0,
          quoteIsEvidence: false,
        },
      ],
      unsupportedClaims: [],
      reason: 'ok',
    },
  });

  const claims = (payload.audit as { claims: Array<Record<string, unknown>> }).claims;
  assert.equal(claims[0]?.quoteIsEvidence, false);
});
