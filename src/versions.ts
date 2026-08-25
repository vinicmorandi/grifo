import type { Chunk } from './chunk.ts';

/**
 * The Planalto page keeps superseded wording beside the wording in force, so
 * the corpus contradicts itself: Art. 19 appears three times, differing only in
 * whether it points at "Anexos I a V" or "I a VI". All three are real passages,
 * so all three pass an audit that only checks grounding.
 *
 * The annotations do not settle it either — two of those three carry "Redação
 * dada pela Lei Complementar", because the marker attaches to the text an
 * amendment introduced, not to the text currently in force. Filtering by marker
 * would delete 136 of 463 chunks, current wording included.
 *
 * What does hold on this page is order: amendments are listed chronologically,
 * so the last version of an article is the one in force. Art. 19's last copy is
 * the post-LC 155/2016 text, which is correct. That is a heuristic, not a rule,
 * which is why superseded chunks are flagged and kept rather than dropped: the
 * decision stays visible and reversible.
 */

const ARTICLE_LABEL = /^Art\.\s*(\d+)\s*(?:º|o|°)?\s*(?:-([A-Z]))?/;

export interface VersionedChunk extends Chunk {
  /** Which article this chunk belongs to, continuation chunks included. */
  articleLabel: string | null;
  /** True when a later copy of the same article exists in the document. */
  superseded: boolean;
}

/**
 * Reads the article a chunk opens with. Returns null for continuation chunks and
 * for lowercase cross-references, and keeps "Art. 3" apart from "Art. 3-A" —
 * folding those together is an easy mistake, since the ordinal marker sits
 * between the number and the suffix.
 */
export function articleLabel(text: string): string | null {
  const match = ARTICLE_LABEL.exec(text);
  if (!match?.[1]) return null;

  return `Art. ${match[1]}${match[2] ? `-${match[2]}` : ''}`;
}

export function markSupersededVersions(chunks: Chunk[]): VersionedChunk[] {
  interface Group {
    label: string | null;
    members: number[];
  }

  // A chunk that opens an article starts a group; the ones after it are the
  // continuation of that same version and share its fate.
  const groups: Group[] = [];

  chunks.forEach((chunk, i) => {
    const label = articleLabel(chunk.text);
    const current = groups.at(-1);

    if (label !== null || !current) {
      groups.push({ label, members: [i] });
      return;
    }

    current.members.push(i);
  });

  const lastGroupOf = new Map<string, number>();
  groups.forEach((group, index) => {
    if (group.label) lastGroupOf.set(group.label, index);
  });

  const labelOf = new Map<number, string | null>();
  const superseded = new Set<number>();

  groups.forEach((group, index) => {
    const isSuperseded = group.label !== null && lastGroupOf.get(group.label) !== index;

    for (const member of group.members) {
      labelOf.set(member, group.label);
      if (isSuperseded) superseded.add(member);
    }
  });

  return chunks.map((chunk, i) => ({
    ...chunk,
    articleLabel: labelOf.get(i) ?? null,
    superseded: superseded.has(i),
  }));
}

export function countSuperseded(chunks: VersionedChunk[]): number {
  return chunks.filter((chunk) => chunk.superseded).length;
}
