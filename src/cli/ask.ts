import * as logfire from '@pydantic/logfire-node';

import { ask } from '../answer.ts';
import { loadConfig } from '../config.ts';
import { createPool, searchChunks } from '../db.ts';
import { createChatModel, createClient, createEmbedder } from '../gemini.ts';
import { TOOLS } from '../tools.ts';

async function main(): Promise<void> {
  const question = process.argv.slice(2).join(' ').trim();
  if (!question) {
    console.error('uso: npm run ask -- "sua pergunta"');
    process.exit(1);
  }

  const config = loadConfig();
  const client = createClient(config);
  const pool = createPool(config.databaseUrl);

  try {
    const result = await ask(question, {
      embedder: createEmbedder(client, config),
      chat: createChatModel(client, config),
      search: (embedding, limit) => searchChunks(pool, embedding, limit),
      tools: TOOLS,
    });

    // As chamadas aparecem sempre: uma consulta que o usuario nao ve e uma
    // caixa preta com sotaque de transparencia.
    for (const run of result.toolRuns) {
      const args = JSON.stringify(run.args);
      const outcome = run.result.ok ? 'ok via ' + run.result.source : 'falhou: ' + run.result.error;
      console.log('ferramenta ' + run.name + ' ' + args + ' -> ' + outcome);
    }

    if (result.status === 'refused') {
      console.log(`\n${result.text}\n`);
      console.log(`recusado: ${result.reason}`);

      for (const claim of result.verification?.unsupportedClaims ?? []) {
        console.log(`  sem base: ${claim}`);
      }

      // O rascunho reprovado é o que explica a recusa: sem ele, a auditoria é
      // uma caixa preta que diz "não" e some com a evidência.
      if (result.draft) {
        const indented = result.draft.split('\n').join('\n  ');
        console.log(`\nrascunho reprovado pela auditoria:\n  ${indented}`);
      }
      return;
    }

    console.log(`\n${result.text}\n`);
    console.log('Fontes:');
    for (const source of result.sources) {
      const where = `caracteres ${source.charStart}–${source.charEnd}`;
      const score = source.similarity.toFixed(3);
      console.log(`  [${source.marker}] ${source.title} · ${where} · similaridade ${score}`);
    }
  } finally {
    await pool.end();
  }
}

// exitCode instead of exit(): exiting on the spot would drop the spans still
// queued for export, and a failed run is the one whose trace matters most.
main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => logfire.shutdown({ timeoutMillis: 5000 }));
