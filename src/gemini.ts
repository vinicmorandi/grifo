import OpenAI from 'openai';

import type { Config } from './config.ts';
import type {
  ChatModel,
  ChatRequest,
  ChatTurn,
  ConversationMessage,
  ConverseRequest,
  Embedder,
  JsonRequest,
  ToolCallRequest,
} from './ports.ts';

/** Gemini's OpenAI-compatible endpoint, so this SDK and the ports stay as they are. */
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';

/**
 * gemini-embedding-001 returns 3072 dimensions by default, and `chunks.embedding`
 * is `vector(1536)` (db/init.sql). Changing this number means migrating the
 * column and the HNSW index, and reingesting every document.
 */
const EMBEDDING_DIMENSIONS = 1536;

export function createClient(config: Config): OpenAI {
  return new OpenAI({ apiKey: config.geminiApiKey, baseURL: GEMINI_BASE_URL });
}

export function createEmbedder(client: OpenAI, config: Config): Embedder {
  return {
    async embed(texts: string[]): Promise<number[][]> {
      if (texts.length === 0) return [];

      const response = await client.embeddings.create({
        model: config.embeddingModel,
        input: texts,
        dimensions: EMBEDDING_DIMENSIONS,
      });

      // The API preserves input order, but sorting by index costs nothing and
      // removes the assumption.
      return [...response.data]
        .sort((a, b) => a.index - b.index)
        .map((item) => item.embedding);
    },
  };
}

/**
 * Not every model accepts the same parameters. Measured against gpt-5.6-luna:
 * `temperature: 0` is rejected outright, and function tools are rejected unless
 * `reasoning_effort` is 'none' — while gpt-4o-mini accepts everything as is.
 * Gemini accepts both, so this path stays quiet there; it is kept because the
 * restriction is a property of the model, not of the provider.
 *
 * Rather than hardcoding model families, the adapter learns: it sends the
 * preferred parameters, and on the specific 400 that names the offending one it
 * drops it and retries once, remembering the restriction for the rest of the
 * process. One wasted call per restriction per process, and the code stays
 * ignorant of model names.
 */
interface ModelQuirks {
  noTemperature: boolean;
  toolsNeedNoReasoning: boolean;
}

type CompletionParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;

export function createChatModel(client: OpenAI, config: Config): ChatModel {
  const quirks: ModelQuirks = { noTemperature: false, toolsNeedNoReasoning: false };

  async function complete(params: CompletionParams): Promise<OpenAI.Chat.Completions.ChatCompletion> {
    const adjusted: CompletionParams = { ...params };

    if (quirks.noTemperature) delete adjusted.temperature;
    if (quirks.toolsNeedNoReasoning && adjusted.tools) {
      (adjusted as unknown as Record<string, unknown>).reasoning_effort = 'none';
    }

    try {
      return await client.chat.completions.create(adjusted);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';

      if (/'?temperature'? does not support/i.test(message) && adjusted.temperature !== undefined) {
        quirks.noTemperature = true;
        return complete(params);
      }

      if (/reasoning_effort/i.test(message) && adjusted.tools && !quirks.toolsNeedNoReasoning) {
        quirks.toolsNeedNoReasoning = true;
        return complete(params);
      }

      throw error;
    }
  }

  return {
    async answer({ system, user }: ChatRequest): Promise<string> {
      const completion = await complete({
        model: config.answerModel,
        temperature: 0,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      });

      return completion.choices[0]?.message?.content ?? '';
    },

    async json<T>({ system, user, schemaName, schema }: JsonRequest): Promise<T> {
      const completion = await complete({
        model: config.verifierModel,
        temperature: 0,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: { name: schemaName, schema, strict: true },
        },
      });

      const content = completion.choices[0]?.message?.content;
      if (!content) {
        throw new Error(schemaName + ': model returned an empty response');
      }

      return JSON.parse(content) as T;
    },

    async converse({ system, messages, tools }: ConverseRequest): Promise<ChatTurn> {
      const completion = await complete({
        model: config.answerModel,
        temperature: 0,
        messages: [{ role: 'system', content: system }, ...messages.map(toOpenAiMessage)],
        tools: tools.map((tool) => ({
          type: 'function' as const,
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          },
        })),
      });

      const message = completion.choices[0]?.message;

      return {
        text: message?.content ?? '',
        toolCalls: (message?.tool_calls ?? []).flatMap(toToolCall),
      };
    },
  };
}

function toOpenAiMessage(
  message: ConversationMessage,
): OpenAI.Chat.Completions.ChatCompletionMessageParam {
  if (message.role === 'user') {
    return { role: 'user', content: message.content };
  }

  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.callId, content: message.content };
  }

  return {
    role: 'assistant',
    content: message.content || null,
    tool_calls: message.toolCalls.map((call) => ({
      id: call.id,
      type: 'function' as const,
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    })),
  };
}

function toToolCall(
  call: OpenAI.Chat.Completions.ChatCompletionMessageToolCall,
): ToolCallRequest[] {
  if (call.type !== 'function') return [];

  return [
    {
      id: call.id,
      name: call.function.name,
      // Malformed arguments become an empty object, and the tool's own
      // validation then reports what was wrong with the call.
      args: parseArguments(call.function.arguments),
    },
  ];
}

function parseArguments(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
