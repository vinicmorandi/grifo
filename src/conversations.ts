/**
 * Conversation history, in memory, so a follow-up can say "e ela é optante?"
 * without repeating the CNPJ.
 *
 * The rule that makes this safe: history is context for understanding the
 * question, never evidence for answering it. Each turn retrieves and calls tools
 * again, and the audit only ever sees this turn's evidence. So a value from two
 * turns ago cannot be quoted as current — if the model wants to state it again,
 * it has to fetch it again.
 */

export interface Turn {
  question: string;
  answer: string;
  at: number;
}

export interface Conversation {
  id: string;
  turns: Turn[];
  lastSeen: number;
}

export interface StoreOptions {
  /** Idle time after which a conversation is forgotten. */
  ttlMs?: number;
  /** How many turns to keep; older ones fall off the front. */
  maxTurns?: number;
  /** How many conversations to keep at once. */
  maxConversations?: number;
  now?: () => number;
}

const DEFAULTS = {
  ttlMs: 30 * 60 * 1000,
  maxTurns: 8,
  maxConversations: 200,
};

export class ConversationStore {
  private readonly conversations = new Map<string, Conversation>();
  private readonly ttlMs: number;
  private readonly maxTurns: number;
  private readonly maxConversations: number;
  private readonly now: () => number;
  private counter = 0;

  constructor(options: StoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULTS.ttlMs;
    this.maxTurns = options.maxTurns ?? DEFAULTS.maxTurns;
    this.maxConversations = options.maxConversations ?? DEFAULTS.maxConversations;
    this.now = options.now ?? Date.now;
  }

  create(): Conversation {
    this.prune();

    // Oldest first, so a burst of abandoned conversations cannot push out the
    // one someone is using.
    if (this.conversations.size >= this.maxConversations) {
      const oldest = [...this.conversations.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0];
      if (oldest) this.conversations.delete(oldest.id);
    }

    this.counter += 1;
    const id = this.now().toString(36) + '-' + this.counter.toString(36);
    const conversation: Conversation = { id, turns: [], lastSeen: this.now() };

    this.conversations.set(id, conversation);
    return conversation;
  }

  get(id: string): Conversation | null {
    this.prune();

    const conversation = this.conversations.get(id);
    if (!conversation) return null;

    conversation.lastSeen = this.now();
    return conversation;
  }

  append(id: string, turn: { question: string; answer: string }): Conversation | null {
    const conversation = this.get(id);
    if (!conversation) return null;

    conversation.turns.push({ ...turn, at: this.now() });
    if (conversation.turns.length > this.maxTurns) {
      conversation.turns = conversation.turns.slice(-this.maxTurns);
    }

    return conversation;
  }

  size(): number {
    this.prune();
    return this.conversations.size;
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;

    for (const [id, conversation] of this.conversations) {
      if (conversation.lastSeen < cutoff) this.conversations.delete(id);
    }
  }
}

/**
 * History as a prompt block. Answers are truncated because what a follow-up
 * needs from them is the subject, not the full text.
 */
export function formatHistory(turns: Turn[], maxAnswerChars = 400): string {
  if (turns.length === 0) return '';

  return turns
    .map((turn) => {
      const answer =
        turn.answer.length > maxAnswerChars
          ? turn.answer.slice(0, maxAnswerChars) + '…'
          : turn.answer;

      return 'Pergunta: ' + turn.question + '\nResposta: ' + answer;
    })
    .join('\n\n');
}
