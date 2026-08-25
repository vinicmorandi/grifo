import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ask } from '../src/answer.ts';
import { loadConfig } from '../src/config.ts';
import { createPool, searchChunks } from '../src/db.ts';
import { scoreCase, summarize, type CaseScore, type EvalCase } from '../src/eval.ts';
import { writeHistory } from './history.ts';
import { createChatModel, createClient, createEmbedder } from '../src/openai.ts';
import { TOOLS } from '../src/tools.ts';

const here = dirname(fileURLToPath(import.meta.url));

interface QuestionFile {
  corpus: Array<{ id: string; url?: string; note?: string }>;
  cases: EvalCase[];
}

async function main(): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = JSON.parse(await readFile(join(here, 'questions.json'), 'utf8')) as QuestionFile;

  const config = loadConfig();
  const client = createClient(config);
  const pool = createPool(config.databaseUrl);

  const deps = {
    embedder: createEmbedder(client, config),
    chat: createChatModel(client, config),
    search: (embedding: number[], limit: number) => searchChunks(pool, embedding, limit),
    tools: TOOLS,
  };

  const scores: CaseScore[] = [];
  const details: Array<Record<string, unknown>> = [];

  try {
    for (const testCase of file.cases) {
      const result = await ask(testCase.question, deps);
      const score = scoreCase(testCase, result);
      scores.push(score);

      details.push({
        id: testCase.id,
        question: testCase.question,
        expect: testCase.expect,
        status: result.status,
        passed: score.passed,
        failures: score.failures,
        answer: result.text,
        refusalKind: result.status === 'refused' ? result.kind : null,
        reason: result.status === 'refused' ? result.reason : null,
        rejectedDraft: result.status === 'refused' ? (result.draft ?? null) : null,
        toolCalls: result.toolRuns.map((run) => ({
          name: run.name,
          args: run.args,
          ok: run.result.ok,
          source: run.result.source,
          error: run.result.error ?? null,
        })),
        audit: result.verification
          ? {
              supported: result.verification.supported,
              reason: result.verification.reason,
              claims: result.verification.claims.map((claim) => ({
                claim: claim.claim,
                supported: claim.supported,
                override: claim.override ?? null,
                quoteIsEvidence: claim.quoteIsEvidence,
                quote: claim.quote,
              })),
            }
          : null,
        citations: result.sources.map((source) => ({
          documentId: source.documentId,
          marker: source.marker,
          charStart: source.charStart,
          charEnd: source.charEnd,
          similarity: Number(source.similarity.toFixed(4)),
        })),
      });

      const mark = score.passed ? 'ok  ' : 'FALHA';
      console.log(`${mark} ${testCase.id} (${result.status})`);
      for (const failure of score.failures) {
        console.log(`      ${failure}`);
      }
    }
  } finally {
    await pool.end();
  }

  const summary = summarize(file.cases, scores);
  console.log(
    `\n${summary.passed}/${summary.total} casos · respostas ${summary.answers.passed}/${summary.answers.total} · recusas ${summary.refusals.passed}/${summary.refusals.total}`,
  );

  const results = {
    ranAt: stamp,
    models: {
      answer: config.answerModel,
      verifier: config.verifierModel,
      embedding: config.embeddingModel,
    },
    summary,
    cases: details,
  };

  const outDir = join(here, 'results');
  await mkdir(outDir, { recursive: true });
  const outFile = join(outDir, `${stamp}-${config.answerModel}.json`);
  await writeFile(outFile, `${JSON.stringify(results, null, 2)}\n`, 'utf8');
  console.log(`resultado salvo em ${outFile}`);
  console.log(`histórico atualizado em ${await writeHistory(outDir)}`);

  if (summary.passed < summary.total) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
