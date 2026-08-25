import type { ChatModel, ConversationMessage, ToolCallRequest } from './ports.ts';
import type { ToolDefinition, ToolResult } from './tools.ts';
import type { ToolEvidence } from './verify.ts';

/**
 * The loop, by hand: ask, run whatever tools the model asked for, hand the
 * results back, repeat until it answers in prose.
 *
 * The iteration cap is the whole safety story here. A model that keeps asking
 * for tools burns money and latency in a way that is invisible until the bill
 * arrives, so the loop stops and says it stopped, rather than trusting the model
 * to converge.
 */

export interface ToolRun {
  name: string;
  args: Record<string, unknown>;
  result: ToolResult;
}

export interface AgentOutcome {
  text: string;
  toolRuns: ToolRun[];
  iterations: number;
  /** True when the loop was cut off before the model produced prose. */
  stoppedAtLimit: boolean;
}

export interface AgentDeps {
  chat: ChatModel;
  tools: ToolDefinition[];
  fetchImpl?: typeof fetch;
  /** Called as each tool finishes, so a caller can report progress live. */
  onToolRun?: (run: ToolRun) => void;
}

export const MAX_ITERATIONS = 5;

export async function runAgent(
  input: { system: string; user: string },
  deps: AgentDeps,
  options: { maxIterations?: number } = {},
): Promise<AgentOutcome> {
  const maxIterations = options.maxIterations ?? MAX_ITERATIONS;
  const schemas = deps.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));

  const messages: ConversationMessage[] = [{ role: 'user', content: input.user }];
  const toolRuns: ToolRun[] = [];

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    const turn = await deps.chat.converse({ system: input.system, messages, tools: schemas });

    if (turn.toolCalls.length === 0) {
      return { text: turn.text, toolRuns, iterations: iteration, stoppedAtLimit: false };
    }

    messages.push({ role: 'assistant', content: turn.text, toolCalls: turn.toolCalls });

    for (const call of turn.toolCalls) {
      const result = await execute(call, deps);
      const run: ToolRun = { name: call.name, args: call.args, result };

      toolRuns.push(run);
      deps.onToolRun?.(run);

      messages.push({
        role: 'tool',
        callId: call.id,
        name: call.name,
        content: JSON.stringify(run.result),
      });
    }
  }

  return { text: '', toolRuns, iterations: maxIterations, stoppedAtLimit: true };
}

async function execute(call: ToolCallRequest, deps: AgentDeps): Promise<ToolResult> {
  const tool = deps.tools.find((candidate) => candidate.name === call.name);

  if (!tool) {
    return { ok: false, source: 'agente', error: 'ferramenta desconhecida: ' + call.name };
  }

  try {
    return await tool.run(call.args, deps.fetchImpl);
  } catch (error) {
    // A tool that throws is a tool that failed; the loop keeps going so the
    // model can say so instead of the whole answer dying.
    return { ok: false, source: tool.name, error: (error as Error).message };
  }
}

/**
 * What the model saw, keyed by tool name, for the audit to check claims against.
 * The arguments go in too: a failed lookup often echoes nothing back, and
 * without the input there is no way to tell which CEP the failure was about.
 */
export function toolOutputs(runs: ToolRun[]): Map<string, ToolEvidence> {
  const outputs = new Map<string, ToolEvidence>();

  for (const run of runs) {
    const serialized = JSON.stringify({ args: run.args, ...run.result });
    const previous = outputs.get(run.name);

    outputs.set(run.name, {
      output: previous ? previous.output + '\n' + serialized : serialized,
      ok: (previous?.ok ?? false) || run.result.ok,
    });
  }

  return outputs;
}
