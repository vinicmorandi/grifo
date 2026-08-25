import { Pool } from 'pg';

import type { SourceDocument } from './chunk.ts';
import type { RetrievedChunk } from './ports.ts';
import type { VersionedChunk } from './versions.ts';

export interface EmbeddedChunk extends VersionedChunk {
  embedding: number[];
}

export function createPool(databaseUrl: string): Pool {
  return new Pool({ connectionString: databaseUrl });
}

export async function upsertDocument(pool: Pool, doc: SourceDocument): Promise<void> {
  await pool.query(
    `INSERT INTO documents (id, title, url)
     VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, url = EXCLUDED.url`,
    [doc.id, doc.title, doc.url ?? null],
  );
}

/**
 * Re-ingesting a document replaces its chunks instead of adding to them, so the
 * corpus cannot silently accumulate two versions of the same source.
 */
export async function replaceChunks(
  pool: Pool,
  documentId: string,
  chunks: EmbeddedChunk[],
): Promise<void> {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM chunks WHERE document_id = $1', [documentId]);

    for (const chunk of chunks) {
      await client.query(
        `INSERT INTO chunks
           (document_id, chunk_index, char_start, char_end, content, embedding, article_label, superseded)
         VALUES ($1, $2, $3, $4, $5, $6::vector, $7, $8)`,
        [
          documentId,
          chunk.index,
          chunk.start,
          chunk.end,
          chunk.text,
          toVectorLiteral(chunk.embedding),
          chunk.articleLabel,
          chunk.superseded,
        ],
      );
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function searchChunks(
  pool: Pool,
  embedding: number[],
  limit: number,
): Promise<RetrievedChunk[]> {
  const { rows } = await pool.query<{
    document_id: string;
    title: string;
    chunk_index: number;
    char_start: number;
    char_end: number;
    content: string;
    similarity: string;
  }>(
    `SELECT c.document_id, d.title, c.chunk_index, c.char_start, c.char_end, c.content,
            1 - (c.embedding <=> $1::vector) AS similarity
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
      WHERE c.embedding IS NOT NULL
        AND NOT c.superseded
      ORDER BY c.embedding <=> $1::vector
      LIMIT $2`,
    [toVectorLiteral(embedding), limit],
  );

  return rows.map((row) => ({
    documentId: row.document_id,
    title: row.title,
    chunkIndex: row.chunk_index,
    charStart: row.char_start,
    charEnd: row.char_end,
    content: row.content,
    similarity: Number(row.similarity),
  }));
}

export function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(',')}]`;
}
