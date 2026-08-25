import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { EvalSummary } from '../src/eval.ts';

interface ResultFile {
  ranAt: string;
  models: { answer: string; verifier: string; embedding: string };
  summary: EvalSummary;
}

/**
 * The history table is derived from the result files, never edited by hand, so
 * a run that was not saved cannot show up as a run that passed.
 */
export async function writeHistory(dir: string): Promise<string> {
  const files = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort();

  const rows = await Promise.all(
    files.map(async (name) => {
      const result = JSON.parse(await readFile(join(dir, name), 'utf8')) as ResultFile;
      const { summary } = result;
      const rate = summary.total > 0 ? Math.round((summary.passed / summary.total) * 100) : 0;

      return `| ${result.ranAt} | \`${result.models.answer}\` | ${summary.passed}/${summary.total} | ${summary.answers.passed}/${summary.answers.total} | ${summary.refusals.passed}/${summary.refusals.total} | ${rate}% | [json](${name}) |`;
    }),
  );

  const table = [
    '# Histórico do eval',
    '',
    'Gerado por `npm run eval` a partir dos arquivos de resultado deste diretório.',
    '',
    '| rodada | modelo | total | respostas | recusas | acerto | resultado |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');

  const path = join(dir, 'history.md');
  await writeFile(path, table, 'utf8');
  return path;
}
