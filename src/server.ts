import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AskOptions, AskResult, TraceEvent } from './answer.ts';
import { ConversationStore, formatHistory } from './conversations.ts';

/**
 * The HTTP layer, on node:http and nothing else.
 *
 * The interesting decision is what gets streamed. The audit runs after the draft,
 * so streaming tokens would mean showing text that might be retracted a second
 * later. Instead the trace is streamed — retrieval, each tool call, the audit —
 * and the answer arrives once, already checked.
 */

export type AskFn = (question: string, options: AskOptions) => Promise<AskResult>;

export interface ServerDeps {
  ask: AskFn;
  store?: ConversationStore;
  /** Overridable so tests do not depend on the file on disk. */
  page?: () => Promise<string>;
}

const here = dirname(fileURLToPath(import.meta.url));

const MAX_QUESTION_CHARS = 500;
const MAX_BODY_BYTES = 8 * 1024;

export function createGrifoServer(deps: ServerDeps): Server {
  const store = deps.store ?? new ConversationStore();
  const page = deps.page ?? (() => readFile(join(here, '..', 'public', 'index.html'), 'utf8'));

  return createServer((request, response) => {
    handle(request, response, { ask: deps.ask, store, page }).catch((error: unknown) => {
      send(response, 500, { error: error instanceof Error ? error.message : 'erro interno' });
    });
  });
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  deps: { ask: AskFn; store: ConversationStore; page: () => Promise<string> },
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const route = request.method + ' ' + url.pathname;

  if (route === 'GET /' || route === 'GET /index.html') {
    const html = await deps.page();
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
    return;
  }

  if (route === 'GET /health') {
    send(response, 200, { ok: true, conversations: deps.store.size() });
    return;
  }

  if (route === 'POST /conversations') {
    send(response, 201, { id: deps.store.create().id });
    return;
  }

  if (route === 'POST /ask') {
    await handleAsk(request, response, deps);
    return;
  }

  send(response, 404, { error: 'rota inexistente: ' + route });
}

async function handleAsk(
  request: IncomingMessage,
  response: ServerResponse,
  deps: { ask: AskFn; store: ConversationStore },
): Promise<void> {
  let payload: { question?: unknown; conversationId?: unknown };

  try {
    payload = JSON.parse(await readBody(request)) as typeof payload;
  } catch (error) {
    send(response, 400, { error: (error as Error).message });
    return;
  }

  const question = typeof payload.question === 'string' ? payload.question.trim() : '';
  if (!question) {
    send(response, 400, { error: 'pergunta vazia' });
    return;
  }
  if (question.length > MAX_QUESTION_CHARS) {
    send(response, 400, { error: 'pergunta longa demais (máximo ' + MAX_QUESTION_CHARS + ')' });
    return;
  }

  const requestedId = typeof payload.conversationId === 'string' ? payload.conversationId : '';
  const conversation = requestedId ? deps.store.get(requestedId) : deps.store.create();

  if (!conversation) {
    // An expired conversation is not an error worth failing on: say so and let
    // the page start a new one.
    send(response, 409, { error: 'conversa expirada', expired: true });
    return;
  }

  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });

  writeEvent(response, { type: 'conversation', id: conversation.id });

  try {
    const result = await deps.ask(question, {
      history: formatHistory(conversation.turns),
      onTrace: (event: TraceEvent) => writeEvent(response, event),
    });

    deps.store.append(conversation.id, {
      question,
      answer: result.status === 'answered' ? result.text : result.text,
    });

    writeEvent(response, { type: 'result', result: serializeResult(result) });
  } catch (error) {
    writeEvent(response, {
      type: 'error',
      message: error instanceof Error ? error.message : 'erro ao responder',
    });
  } finally {
    response.end();
  }
}

/** Shapes the result for the page: everything it needs to show the evidence. */
export function serializeResult(result: AskResult): Record<string, unknown> {
  const common = {
    status: result.status,
    text: result.text,
    sources: result.sources.map((source) => ({
      marker: source.marker,
      title: source.title,
      documentId: source.documentId,
      charStart: source.charStart,
      charEnd: source.charEnd,
      similarity: Number(source.similarity.toFixed(4)),
      content: source.content,
    })),
    toolRuns: result.toolRuns.map((run) => ({
      name: run.name,
      args: run.args,
      ok: run.result.ok,
      source: run.result.source,
      error: run.result.error ?? null,
      data: run.result.data ?? null,
    })),
    audit: result.verification
      ? {
          supported: result.verification.supported,
          reason: result.verification.reason,
          claims: result.verification.claims.map((claim) => ({
            claim: claim.claim,
            origin: claim.origin,
            tool: claim.tool,
            supported: claim.supported,
            quote: claim.quote,
            quoteIsEvidence: claim.quoteIsEvidence,
            marker: claim.marker,
            override: claim.override ?? null,
          })),
        }
      : null,
  };

  if (result.status === 'refused') {
    return { ...common, kind: result.kind, reason: result.reason, draft: result.draft ?? null };
  }

  return common;
}

function writeEvent(response: ServerResponse, payload: unknown): void {
  response.write('data: ' + JSON.stringify(payload) + '\n\n');
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;

    if (size > MAX_BODY_BYTES) throw new Error('corpo da requisição grande demais');
    chunks.push(buffer);
  }

  return Buffer.concat(chunks).toString('utf8') || '{}';
}
