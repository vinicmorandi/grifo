import * as logfire from '@pydantic/logfire-node';

import { ask } from '../answer.ts';
import { loadConfig } from '../config.ts';
import { createPool, searchChunks } from '../db.ts';
import { createChatModel, createClient, createEmbedder } from '../gemini.ts';
import { createGrifoServer } from '../server.ts';
import { TOOLS } from '../tools.ts';

const PORT = Number(process.env.PORT ?? 3000);

async function main(): Promise<void> {
  const config = loadConfig();
  const client = createClient(config);
  const pool = createPool(config.databaseUrl);

  const server = createGrifoServer({
    ask: (question, options) =>
      ask(
        question,
        {
          embedder: createEmbedder(client, config),
          chat: createChatModel(client, config),
          search: (embedding, limit) => searchChunks(pool, embedding, limit),
          tools: TOOLS,
        },
        options,
      ),
  });

  server.listen(PORT, () => {
    console.log('grifo em http://localhost:' + PORT);
    console.log('modelos: ' + config.answerModel + ' (resposta e auditoria)');
  });

  const shutdown = (): void => {
    server.close(() => {
      void Promise.all([pool.end(), logfire.shutdown({ timeoutMillis: 5000 })]).then(() =>
        process.exit(0),
      );
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
