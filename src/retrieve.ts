import type { RetrievedChunk } from './ports.ts';

export interface NumberedSource extends RetrievedChunk {
  marker: number;
}

/** Markers start at 1 because that is how the answer is asked to cite them. */
export function numberSources(chunks: RetrievedChunk[]): NumberedSource[] {
  return chunks.map((chunk, i) => ({ ...chunk, marker: i + 1 }));
}

export function formatContext(sources: NumberedSource[]): string {
  return sources
    .map((source) => {
      const where = `${source.title} (caracteres ${source.charStart}–${source.charEnd})`;
      return `[${source.marker}] ${where}\n${source.content}`;
    })
    .join('\n\n');
}

/**
 * Reads the [n] markers back out of an answer. Handles `[1]`, `[1, 2]` and
 * `[1][2]`, and ignores markers that were never offered.
 */
export function citedMarkers(answer: string, available?: number[]): number[] {
  const found = new Set<number>();

  for (const match of answer.matchAll(/\[([\d\s,;]+)\]/g)) {
    for (const piece of (match[1] ?? '').split(/[^\d]+/)) {
      if (!piece) continue;
      const marker = Number.parseInt(piece, 10);
      if (Number.isNaN(marker)) continue;
      if (available && !available.includes(marker)) continue;
      found.add(marker);
    }
  }

  return [...found].sort((a, b) => a - b);
}

/**
 * Tool data has no passage to point at, so the answer attributes it by naming
 * the tool in brackets: [consultar_cnpj]. Only names actually offered count,
 * which keeps an invented tool from passing as attribution.
 */
export function citedTools(answer: string, available: string[]): string[] {
  const found = new Set<string>();

  for (const match of answer.matchAll(/\[([a-z_]{3,})\]/gi)) {
    const name = (match[1] ?? '').toLowerCase();
    if (available.includes(name)) found.add(name);
  }

  return [...found].sort();
}
