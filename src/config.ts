export interface Config {
  databaseUrl: string;
  openaiApiKey: string;
  embeddingModel: string;
  answerModel: string;
  verifierModel: string;
}

const DEFAULTS = {
  embeddingModel: 'text-embedding-3-small',
  answerModel: 'gpt-4o-mini',
  verifierModel: 'gpt-4o-mini',
} as const;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = required(env, 'DATABASE_URL');
  const openaiApiKey = required(env, 'OPENAI_API_KEY');

  return {
    databaseUrl,
    openaiApiKey,
    embeddingModel: env.EMBEDDING_MODEL || DEFAULTS.embeddingModel,
    answerModel: env.ANSWER_MODEL || DEFAULTS.answerModel,
    verifierModel: env.VERIFIER_MODEL || env.ANSWER_MODEL || DEFAULTS.verifierModel,
  };
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value) {
    throw new Error(`${key} is not set. Copy .env.example to .env and fill it in.`);
  }
  return value;
}
