import { runAgent, toolOutputs, type ToolRun } from './agent.ts';
import type { ChatModel, ChunkSearch, Embedder } from './ports.ts';
import { ANSWER_SYSTEM, buildAnswerPrompt } from './prompts.ts';
import {
  citedMarkers,
  citedTools,
  formatContext,
  numberSources,
  type NumberedSource,
} from './retrieve.ts';
import type { ToolDefinition } from './tools.ts';
import { verifyAnswer, type Verification } from './verify.ts';

export interface AskDeps {
  embedder: Embedder;
  chat: ChatModel;
  search: ChunkSearch;
  tools?: ToolDefinition[];
  fetchImpl?: typeof fetch;
}

/**
 * What the pipeline is doing right now. The UI streams these instead of the
 * draft: six seconds of silence reads as broken, and showing prose before the
 * audit has passed would mean retracting text the reader already believed.
 */
export type TraceEvent =
  | { type: 'step'; label: string }
  | { type: 'tool'; name: string; args: Record<string, unknown>; ok: boolean; source: string; error?: string };

export interface AskOptions {
  topK?: number;
  maxIterations?: number;
  /** Earlier turns, for resolving what the question refers to. Never evidence. */
  history?: string;
  onTrace?: (event: TraceEvent) => void;
}

/**
 * Why the pipeline declined. Worth distinguishing, because "I found nothing" and
 * "I found evidence and could not stand behind what I wrote from it" are
 * different statements, and telling the user the first when the second happened
 * is a lie the audit itself would not pass.
 */
export type RefusalKind =
  | 'nothing-retrieved'
  | 'answer-not-cited'
  | 'audit-rejected'
  | 'loop-exhausted';

export function refusalMessage(kind: RefusalKind, reason?: string): string {
  switch (kind) {
    case 'nothing-retrieved':
      return 'Não encontrei nada sobre isso nos documentos indexados.';
    case 'answer-not-cited':
      return 'Encontrei evidências relacionadas, mas a resposta não apontou nenhuma delas, então não posso garantir de onde ela vem.';
    case 'audit-rejected':
      return reason
        ? 'Encontrei evidências relacionadas, mas não consigo sustentar a resposta nelas: ' + reason
        : 'Encontrei evidências relacionadas, mas não consigo sustentar a resposta nelas.';
    case 'loop-exhausted':
      return 'Consultei as ferramentas várias vezes e ainda não cheguei a uma resposta, então prefiro não responder.';
  }
}

export type AskResult =
  | {
      status: 'answered';
      text: string;
      sources: NumberedSource[];
      toolRuns: ToolRun[];
      verification: Verification;
    }
  | {
      status: 'refused';
      kind: RefusalKind;
      text: string;
      reason: string;
      sources: NumberedSource[];
      toolRuns: ToolRun[];
      /**
       * The answer the audit threw out. Kept because a refusal you cannot
       * inspect is a refusal you cannot learn from.
       */
      draft?: string;
      verification?: Verification;
    };

/**
 * Retrieve, let the model answer with the tools available, then check the answer
 * against everything it was given.
 *
 * Every exit that is not a grounded answer is a refusal — including an answer
 * that attributes nothing. Failing closed is the point: an ungrounded answer is
 * worse than no answer.
 */
export async function ask(
  question: string,
  deps: AskDeps,
  options: AskOptions = {},
): Promise<AskResult> {
  const topK = options.topK ?? 6;
  const tools = deps.tools ?? [];
  const trace = options.onTrace ?? ((): void => {});

  trace({ type: 'step', label: 'buscando trechos no corpus' });

  const [embedding] = await deps.embedder.embed([question]);
  if (!embedding) {
    throw new Error('embedder returned no vector for the question');
  }

  const chunks = await deps.search(embedding, topK);
  if (chunks.length === 0) {
    return {
      status: 'refused',
      kind: 'nothing-retrieved',
      text: refusalMessage('nothing-retrieved'),
      reason: 'a busca não retornou nenhum trecho',
      sources: [],
      toolRuns: [],
    };
  }

  const sources = numberSources(chunks);
  const context = formatContext(sources);

  trace({ type: 'step', label: chunks.length + ' trechos recuperados, redigindo' });

  const outcome = await runAgent(
    { system: ANSWER_SYSTEM, user: buildAnswerPrompt(question, context, options.history) },
    { chat: deps.chat, tools, fetchImpl: deps.fetchImpl, onToolRun: (run) => trace({
      type: 'tool',
      name: run.name,
      args: run.args,
      ok: run.result.ok,
      source: run.result.source,
      ...(run.result.error ? { error: run.result.error } : {}),
    }) },
    { maxIterations: options.maxIterations },
  );

  if (outcome.stoppedAtLimit) {
    return {
      status: 'refused',
      kind: 'loop-exhausted',
      text: refusalMessage('loop-exhausted'),
      reason: 'o agente atingiu o limite de ' + outcome.iterations + ' iterações',
      sources: [],
      toolRuns: outcome.toolRuns,
    };
  }

  const draft = outcome.text;
  const markers = citedMarkers(
    draft,
    sources.map((source) => source.marker),
  );
  const toolsCited = citedTools(
    draft,
    tools.map((tool) => tool.name),
  );

  // A tool that ran is attribution by construction: the call is recorded and
  // shown to the user. Asking the model to also name it in brackets was a rule
  // it followed only sometimes, and losing a correct answer to missing ceremony
  // is a worse failure than the ceremony was worth.
  const attributed = markers.length > 0 || toolsCited.length > 0 || outcome.toolRuns.length > 0;

  if (!attributed) {
    return {
      status: 'refused',
      kind: 'answer-not-cited',
      text: refusalMessage('answer-not-cited'),
      reason: 'a resposta não citou trecho nem ferramenta',
      sources: [],
      toolRuns: outcome.toolRuns,
      draft: draft.trim(),
    };
  }

  const evidence = { context, toolOutputs: toolOutputs(outcome.toolRuns) };

  trace({ type: 'step', label: 'auditando a resposta contra as evidências' });

  const verification = await verifyAnswer(deps.chat, { question, answer: draft, evidence });
  const citedSources = sources.filter((source) => markers.includes(source.marker));

  if (!verification.supported) {
    const reason = verification.reason || 'a auditoria não confirmou a resposta';

    return {
      status: 'refused',
      kind: 'audit-rejected',
      text: refusalMessage('audit-rejected', reason),
      reason,
      sources: citedSources,
      toolRuns: outcome.toolRuns,
      draft: draft.trim(),
      verification,
    };
  }

  return {
    status: 'answered',
    text: draft.trim(),
    sources: citedSources,
    toolRuns: outcome.toolRuns,
    verification,
  };
}
