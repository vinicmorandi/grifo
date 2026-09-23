import * as logfire from '@pydantic/logfire-node';

import { chunkDocument } from '../chunk.ts';
import { loadConfig } from '../config.ts';
import { createPool, replaceChunks, upsertDocument, type EmbeddedChunk } from '../db.ts';
import { loadFromFile, loadFromUrl } from '../loaders.ts';
import { createClient, createEmbedder } from '../gemini.ts';
import { countSuperseded, markSupersededVersions } from '../versions.ts';

const EMBEDDING_BATCH = 64;

async function main(): Promise<void> {
  const [target, ...rest] = process.argv.slice(2);
  if (!target) {
    console.error('uso: npm run ingest -- <url|arquivo> [--id <slug>] [--title "<título>"]');
    process.exit(1);
  }

  const overrides = parseFlags(rest);
  const config = loadConfig();

  const loaded = /^https?:\/\//i.test(target)
    ? await loadFromUrl(target)
    : await loadFromFile(target);

  const doc = { ...loaded, ...overrides };
  const chunks = markSupersededVersions(chunkDocument(doc));

  if (chunks.length === 0) {
    console.error(`${doc.id}: documento sem texto aproveitável`);
    process.exit(1);
  }

  const stale = countSuperseded(chunks);
  console.log(`${doc.title} (${doc.id}): ${doc.text.length} caracteres em ${chunks.length} trechos`);
  if (stale > 0) {
    console.log(`  ${stale} trecho(s) de redação superada: indexados, fora da busca`);
  }

  const embedder = createEmbedder(createClient(config), config);
  const embedded: EmbeddedChunk[] = [];

  for (let i = 0; i < chunks.length; i += EMBEDDING_BATCH) {
    const batch = chunks.slice(i, i + EMBEDDING_BATCH);
    const vectors = await embedder.embed(batch.map((chunk) => chunk.text));

    batch.forEach((chunk, j) => {
      const embedding = vectors[j];
      if (!embedding) {
        throw new Error(`sem embedding para o trecho ${chunk.index}`);
      }
      embedded.push({ ...chunk, embedding });
    });

    console.log(`  embeddings: ${embedded.length}/${chunks.length}`);
  }

  const pool = createPool(config.databaseUrl);
  try {
    await upsertDocument(pool, doc);
    await replaceChunks(pool, doc.id, embedded);
  } finally {
    await pool.end();
  }

  console.log(`indexado: ${doc.id}`);
}

function parseFlags(args: string[]): { id?: string; title?: string } {
  const overrides: { id?: string; title?: string } = {};

  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!value) continue;

    if (flag === '--id') overrides.id = value;
    if (flag === '--title') overrides.title = value;
  }

  return overrides;
}

// exitCode instead of exit(), as in ask.ts: queued spans get flushed first.
main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => logfire.shutdown({ timeoutMillis: 5000 }));
