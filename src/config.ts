export interface Config {
  databaseUrl: string;
  geminiApiKey: string;
  embeddingModel: string;
  answerModel: string;
  verifierModel: string;
}

const DEFAULTS = {
  embeddingModel: 'gemini-embedding-001',
  answerModel: 'gemini-3.6-flash',
  verifierModel: 'gemini-3.6-flash',
} as const;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = required(env, 'DATABASE_URL');
  const geminiApiKey = required(env, 'GEMINI_API_KEY');

  return {
    databaseUrl,
    geminiApiKey,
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
