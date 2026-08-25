import assert from 'node:assert/strict';
import test from 'node:test';

import type OpenAI from 'openai';

import type { Config } from '../src/config.ts';
import { createChatModel } from '../src/openai.ts';

const config: Config = {
  databaseUrl: 'postgres://x',
  openaiApiKey: 'test',
  embeddingModel: 'text-embedding-3-small',
  answerModel: 'gpt-luna-fake',
  verifierModel: 'gpt-luna-fake',
};

/**
 * A fake OpenAI client that behaves like the reasoning family measured against
 * the real API: temperature is rejected, and tools demand reasoning_effort
 * 'none'. Records every params object so the retry behaviour can be asserted.
 */
function fakeReasoningClient() {
  const seen: Array<Record<string, unknown>> = [];

  const create = async (params: Record<string, unknown>) => {
    seen.push(params);

    if (params.temperature !== undefined) {
      throw new Error(
        "400 Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported.",
      );
    }
    if (params.tools && params.reasoning_effort !== 'none') {
      throw new Error(
        '400 Function tools with reasoning_effort are not supported for this model in /v1/chat/completions.',
      );
    }

    return { choices: [{ message: { content: 'ok', tool_calls: [] } }] };
  };

  const client = { chat: { completions: { create } } } as unknown as OpenAI;
  return { client, seen };
}

test('a model that rejects temperature gets a retry without it, once', async () => {
  const { client, seen } = fakeReasoningClient();
  const chat = createChatModel(client, config);

  assert.equal(await chat.answer({ system: 's', user: 'u' }), 'ok');
  assert.equal(seen.length, 2, 'primeira falha, retry sem temperature');
  assert.equal(seen[1]?.temperature, undefined);

  // a restrição fica aprendida: a próxima chamada nem tenta
  await chat.answer({ system: 's', user: 'u' });
  assert.equal(seen.length, 3);
  assert.equal(seen[2]?.temperature, undefined);
});

test('tools trigger reasoning_effort none on the family that demands it', async () => {
  const { client, seen } = fakeReasoningClient();
  const chat = createChatModel(client, config);

  const turn = await chat.converse({
    system: 's',
    messages: [{ role: 'user', content: 'u' }],
    tools: [{ name: 'ping', description: 'ping', parameters: { type: 'object' } }],
  });

  assert.equal(turn.text, 'ok');
  const last = seen.at(-1);
  assert.equal(last?.reasoning_effort, 'none');
  assert.equal(last?.temperature, undefined);
});

test('a model that accepts everything never pays a retry', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const client = {
    chat: {
      completions: {
        create: async (params: Record<string, unknown>) => {
          seen.push(params);
          return { choices: [{ message: { content: 'ok' } }] };
        },
      },
    },
  } as unknown as OpenAI;

  const chat = createChatModel(client, config);
  await chat.answer({ system: 's', user: 'u' });

  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.temperature, 0, 'o parâmetro preferido continua sendo enviado');
  assert.equal(seen[0]?.reasoning_effort, undefined, 'nada de workaround sem necessidade');
});

test('an unrelated 400 is not swallowed by the retry logic', async () => {
  const client = {
    chat: {
      completions: {
        create: async () => {
          throw new Error('400 context length exceeded');
        },
      },
    },
  } as unknown as OpenAI;

  const chat = createChatModel(client, config);

  await assert.rejects(() => chat.answer({ system: 's', user: 'u' }), /context length/);
});
