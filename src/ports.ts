/**
 * What this project needs from a model provider, and nothing else.
 *
 * Keeping these interfaces narrow is what lets the answer pipeline and the agent
 * loop be tested end to end with fakes — no API key, no network, no database.
 */

export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
}

export interface ChatRequest {
  system: string;
  user: string;
}

export interface JsonRequest extends ChatRequest {
  schemaName: string;
  schema: Record<string, unknown>;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCallRequest {
  id: string;
  name: string;
  /** Already parsed; a provider that sends malformed JSON yields an empty object. */
  args: Record<string, unknown>;
}

export type ConversationMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls: ToolCallRequest[] }
  | { role: 'tool'; callId: string; name: string; content: string };

export interface ChatTurn {
  text: string;
  toolCalls: ToolCallRequest[];
}

export interface ConverseRequest {
  system: string;
  messages: ConversationMessage[];
  tools: ToolSchema[];
}

export interface ChatModel {
  /** Free-form completion, used to write an answer with no tools involved. */
  answer(input: ChatRequest): Promise<string>;

  /** Completion constrained to a JSON schema, used by the verifier. */
  json<T>(input: JsonRequest): Promise<T>;

  /** One turn of the agent loop: either text, or tools the model wants called. */
  converse(input: ConverseRequest): Promise<ChatTurn>;
}

export interface RetrievedChunk {
  documentId: string;
  title: string;
  chunkIndex: number;
  charStart: number;
  charEnd: number;
  content: string;
  similarity: number;
}

export interface ChunkSearch {
  (embedding: number[], limit: number): Promise<RetrievedChunk[]>;
}
